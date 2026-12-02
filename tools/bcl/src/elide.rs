//! Phase 2: stale tool-output elision.
//!
//! In a request whose estimated size is over the soft limit, the content of large tool results older than the last
//! few exchanges is replaced by a short stub: its first lines and a note naming its fold id, which `bcl_recall`
//! (recall.rs) turns back into the original, kept in the fold store (store.rs).
//!
//! **Sticky.** Once a tool result (conversation key + tool call id + content hash) is elided, every later request of
//! that conversation gets the identical stub, so the prefix stays byte-stable and the provider's prompt cache keeps
//! hitting. New elisions come in batches, only when the old, not yet elided output has grown past a threshold, so the
//! cache is rebuilt rarely, and then only from the first newly elided result on.
//!
//! **Never touched:** the system prompt, tool definitions, the last `keep_turns` exchanges, thinking blocks and their
//! signatures, images and documents, `cache_control` markers, tool calls and their ids, any block of a result that isn't
//! text, and any result whose call isn't found exactly once before it (an unfinished or odd pair). Only the `text`
//! values of a result's content change; every block keeps its place and every other field (`cache_control` included).
//!
//! **No dangling ids.** Before an elided request goes, every fold id in its stubs is checked against the store and
//! *held* there ([`Store::hold`]): no other request's batch may prune it for the grace window (15 minutes, far longer
//! than any request), so it is still there when the model recalls it. If one isn't there (pruned, past its window, to
//! keep the store under its cap), the original request goes instead and the conversation's stubs are reloaded from the
//! store on the next request. A batch that could only fit by pruning held folds is refused: the original goes.
//!
//! **A store that can't keep its cap is not used.** If the store can't be brought under its cap when it opens, or a
//! failed batch can't be cleaned up, elision is off for the rest of the process (logged once): every request goes as
//! it came ([`reason::STORE_UNAVAILABLE`]).

use crate::adapters::{Conversation, Format, PartKind};
use crate::session::canonical;
use crate::store::{NewFold, Stickies, Sticky, Store};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

#[derive(Debug, Clone)]
pub struct ElideCfg {
    /// Elide only when the request (after the elisions it already has) is estimated above this.
    pub soft_limit_tokens: u64,
    /// A result's text must be over this many bytes to be elided.
    pub min_bytes: usize,
    /// The last this many exchanges (runs of user-side turns, counted from the end) are never touched.
    pub keep_turns: usize,
    /// The stub keeps the first this many lines of the original...
    pub head_lines: usize,
    /// ...and at most this many characters of them.
    pub head_chars: usize,
    /// New elisions are made only once the old, unelided output is at least this many tokens.
    pub batch_tokens: u64,
    /// The bytes-per-token used before a conversation is calibrated against the usage its API reports.
    pub default_bytes_per_token: f64,
}

impl Default for ElideCfg {
    fn default() -> Self {
        ElideCfg {
            soft_limit_tokens: 200_000,
            min_bytes: 2048,
            keep_turns: 12,
            head_lines: 6,
            head_chars: 400,
            batch_tokens: 40_000,
            default_bytes_per_token: 3.0,
        }
    }
}

/// Bytes per token for tool-output text, for the estimate of tokens saved (Claude's tokenizer on code, logs and
/// JSON is near 3 bytes a token; the request as a whole is calibrated, since images make it look much larger).
pub const TEXT_BYTES_PER_TOKEN: f64 = 3.0;

/// What elision did to one request, for the log: numbers only.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Outcome {
    /// The new body, or None: forward the original bytes as they came.
    pub body: Option<Vec<u8>>,
    pub bytes_before: usize,
    pub bytes_after: usize,
    /// elided in this request for the first time
    pub new: usize,
    /// elided as in earlier requests (the same stub)
    pub sticky: usize,
    /// tool-output text removed, as an estimate of tokens
    pub est_tokens_saved: u64,
    /// the request's estimate after the elisions it already had, before any new ones
    pub est_tokens: u64,
    /// the old, not yet elided output, in tokens (what the batch threshold is held against)
    pub pending_tokens: u64,
    pub bytes_per_token: f64,
    /// why nothing new was added, when that is worth knowing (a fixed word)
    pub held: Option<&'static str>,
    /// shape: tool results seen, and how many were old and large enough to elide
    pub results: usize,
    pub eligible: usize,
    /// the conversation was changed in place (phase 3 encodes it once, with its own changes: `apply_with`)
    pub rewrote: bool,
}

impl Outcome {
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("bytes_before".into(), self.bytes_before.into());
        m.insert("bytes_after".into(), self.bytes_after.into());
        m.insert("new".into(), self.new.into());
        m.insert("sticky".into(), self.sticky.into());
        m.insert("est_tokens_saved".into(), self.est_tokens_saved.into());
        m.insert("est_tokens".into(), self.est_tokens.into());
        m.insert("pending_tokens".into(), self.pending_tokens.into());
        m.insert("bytes_per_token".into(), ((self.bytes_per_token * 100.0).round() / 100.0).into());
        m.insert("results".into(), self.results.into());
        m.insert("eligible".into(), self.eligible.into());
        if let Some(h) = self.held {
            m.insert("held".into(), h.into());
        }
        Value::Object(m)
    }
}

/// An error that makes the request go on unchanged, as the client sent it: a fixed reason code, never content.
#[derive(Debug, PartialEq)]
pub struct Skip(pub &'static str);

/// The reason codes a skip logs.
pub mod reason {
    /// the fold store couldn't be opened or read (the conversation's earlier elisions included)
    pub const STORE_READ: &str = "store_read_failed";
    /// a new batch couldn't be saved
    pub const STORE_WRITE: &str = "store_write_failed";
    /// the elided request couldn't be encoded
    pub const ENCODE: &str = "encode_failed";
    /// a request with no session: folds are scoped by session, so none are made
    pub const NO_SESSION: &str = "no_session";
    /// a stub the request would carry names a fold that isn't in the store (pruned for the cap)
    pub const UNRESOLVED: &str = "stub_unresolved";
    /// the fold store can't keep its cap (at open, or after a failed cleanup): elision is off for this process
    pub const STORE_UNAVAILABLE: &str = "store_unavailable";
    pub const PANIC: &str = "panic";
}

/// What bcl keeps per conversation: its elisions (loaded from the store once) and its calibration.
#[derive(Default)]
struct ConvState {
    stickies: Option<Stickies>,
    bytes_per_token: Option<f64>,
}

/// The engine: the settings, the fold store (opened on first need) and per-conversation state.
pub struct Elider {
    pub cfg: ElideCfg,
    store_path: Option<std::path::PathBuf>,
    cap_bytes: u64,
    max_rows: u64,
    grace_ms: i64,
    store: Mutex<Option<Store>>,
    /// set once the store can't keep its cap: never used again by this process
    disabled: AtomicBool,
    convs: Mutex<HashMap<String, ConvState>>,
}

/// What the log says, once, when the store is given up.
const UNAVAILABLE_NOTE: &str = "bcl: the fold store can't be kept under its cap; elision is off for this process (every request goes as it came)";

const MAX_CONVS: usize = 512;

impl Elider {
    pub fn new(cfg: ElideCfg, store_path: Option<std::path::PathBuf>, cap_bytes: u64) -> Elider {
        Elider {
            cfg,
            store_path,
            cap_bytes,
            max_rows: crate::store::DEFAULT_MAX_ROWS,
            grace_ms: crate::store::DEFAULT_GRACE_MS,
            store: Mutex::new(None),
            disabled: AtomicBool::new(false),
            convs: Mutex::new(HashMap::new()),
        }
    }

    /// The store's grace window (default [`crate::store::DEFAULT_GRACE_MS`]): a fold made or held within it is never
    /// pruned. Tests set it to 0 for the old prune-anything behaviour.
    pub fn with_grace_ms(mut self, ms: i64) -> Elider {
        self.grace_ms = ms.max(0);
        self
    }

    /// True once the store has been given up for this process.
    pub fn store_unavailable(&self) -> bool {
        self.disabled.load(Ordering::Relaxed)
    }

    fn give_up(&self) {
        if !self.disabled.swap(true, Ordering::Relaxed) {
            eprintln!("{UNAVAILABLE_NOTE}");
        }
    }

    /// The fold store's row cap (default [`crate::store::DEFAULT_MAX_ROWS`]).
    pub fn with_max_rows(mut self, n: u64) -> Elider {
        self.max_rows = n.max(1);
        self
    }

    /// The store, opened on first use. None if no path was given, or once it has been given up (it couldn't keep its
    /// cap): then always an error.
    pub fn with_store<T>(&self, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        let mut g = self.store.lock().map_err(|_| "fold store lock poisoned".to_string())?;
        if self.store_unavailable() {
            return Err(crate::store::OVER_CAP.into());
        }
        if g.is_none() {
            let p = self.store_path.as_ref().ok_or("no fold store (--fold-db)")?;
            match Store::open_with(p, self.cap_bytes, self.max_rows) {
                Ok(mut s) => {
                    s.set_grace_ms(self.grace_ms);
                    *g = Some(s);
                }
                Err(e) => {
                    if e == crate::store::OVER_CAP {
                        self.give_up();
                    }
                    return Err(e);
                }
            }
        }
        let s = g.as_mut().expect("opened");
        let r = f(s);
        if s.broken() {
            *g = None;
            self.give_up();
        }
        r
    }

    /// The store if it exists on disk: recall never makes one.
    pub fn store_exists(&self) -> bool {
        self.store.lock().is_ok_and(|g| g.is_some()) || self.store_path.as_ref().is_some_and(|p| p.exists())
    }

    /// The API's reported input (all of it, cached or not) for a request of `bytes`: calibrates the estimate.
    pub fn calibrate(&self, conv: &str, bytes: u64, input_tokens: u64) {
        if input_tokens < 1000 || bytes == 0 {
            return; // too small to say anything
        }
        let r = (bytes as f64 / input_tokens as f64).clamp(1.0, 16.0);
        if let Ok(mut m) = self.convs.lock() {
            let s = m.entry(conv.to_string()).or_default();
            // the newest measure, smoothed a little: a conversation's mix changes slowly
            s.bytes_per_token = Some(s.bytes_per_token.map_or(r, |old| old * 0.3 + r * 0.7));
        }
    }

    pub fn bytes_per_token(&self, conv: &str) -> f64 {
        self.convs.lock().ok().and_then(|m| m.get(conv).and_then(|s| s.bytes_per_token)).unwrap_or(self.cfg.default_bytes_per_token)
    }

    /// The conversation's elisions: from memory, else the store (once).
    fn stickies(&self, conv: &str) -> Result<Stickies, String> {
        if let Some(s) = self.convs.lock().ok().and_then(|m| m.get(conv).and_then(|s| s.stickies.clone())) {
            return Ok(s);
        }
        let loaded = if self.store_exists() { self.with_store(|s| s.stickies(conv))? } else { HashMap::new() };
        if let Ok(mut m) = self.convs.lock() {
            if m.len() >= MAX_CONVS && !m.contains_key(conv) {
                // forget one: it reloads from the store if it comes back
                if let Some(k) = m.keys().find(|k| k.as_str() != conv).cloned() {
                    m.remove(&k);
                }
            }
            m.entry(conv.to_string()).or_default().stickies = Some(loaded.clone());
        }
        Ok(loaded)
    }

    fn remember(&self, conv: &str, added: Vec<((String, [u8; 32]), Sticky)>) {
        if let Ok(mut m) = self.convs.lock() {
            let s = m.entry(conv.to_string()).or_default();
            let map = s.stickies.get_or_insert_with(HashMap::new);
            map.extend(added);
        }
    }

    /// Elide what is due in one decoded request of `body_len` bytes. `session` is the caller's (folds are read
    /// only by their session), `conv` its conversation key. Ok with `body: None` means: forward the original bytes. An Err means
    /// the same, always: no error anywhere in here ever sends a partly elided request (earlier stubs included).
    pub fn apply(&self, c: &mut Conversation, session: &str, conv: &str, body_len: usize) -> Result<Outcome, Skip> {
        self.apply_with(c, session, conv, body_len, true)
    }

    /// As [`apply`](Elider::apply); with `encode` false the conversation is only changed in place (`rewrote`), and the
    /// caller encodes it (phase 3, which changes it further). An Err still means: forward the original bytes.
    pub fn apply_with(&self, c: &mut Conversation, session: &str, conv: &str, body_len: usize, encode: bool) -> Result<Outcome, Skip> {
        if session.is_empty() {
            return Err(Skip(reason::NO_SESSION));
        }
        if self.store_unavailable() {
            return Err(Skip(reason::STORE_UNAVAILABLE));
        }
        let mut out = Outcome { bytes_before: body_len, bytes_after: body_len, bytes_per_token: self.bytes_per_token(conv), ..Default::default() };
        if c.format == Format::OpenAiResponses && c.field("previous_response_id").is_some_and(|v| !v.is_null()) {
            out.held = Some("previous_response_id"); // only the newest items are here: nothing old to elide
            return Ok(out);
        }
        let found = eligible(c, &self.cfg);
        out.results = found.results;
        out.eligible = found.list.len();
        if found.list.is_empty() {
            return Ok(out);
        }
        let stickies = self.stickies(conv).map_err(|_| Skip(if self.store_unavailable() { reason::STORE_UNAVAILABLE } else { reason::STORE_READ }))?;
        // which are already elided (same content), and which are not yet
        let mut sticky_saved = 0usize;
        let mut apply: Vec<(usize, Sticky)> = Vec::new(); // (index into found.list, its elision)
        let mut pending: Vec<usize> = Vec::new();
        for (i, e) in found.list.iter().enumerate() {
            match stickies.get(&(e.call_id.clone(), e.hash)) {
                Some(s) => {
                    sticky_saved += e.text.len().saturating_sub(s.stub.len());
                    apply.push((i, s.clone()));
                }
                _ => pending.push(i),
            }
        }
        out.sticky = apply.len();
        let effective = body_len.saturating_sub(sticky_saved);
        out.est_tokens = (effective as f64 / out.bytes_per_token) as u64;
        let pending_bytes: usize = pending.iter().map(|&i| found.list[i].text.len()).sum();
        out.pending_tokens = (pending_bytes as f64 / TEXT_BYTES_PER_TOKEN) as u64;
        if pending.is_empty() {
            // nothing new to add
        } else if out.est_tokens <= self.cfg.soft_limit_tokens {
            out.held = Some("under_soft_limit");
        } else if out.pending_tokens < self.cfg.batch_tokens {
            out.held = Some("below_batch");
        } else {
            // a new batch: numbered, stubbed and saved (all or none) before the request goes anywhere
            // Under the store's lock, so two requests of one conversation at once can't both number the same results:
            // whatever another request has elided meanwhile is reused as it is, and only the rest is numbered.
            let saved = self.with_store(|s| {
                let now = s.stickies(conv).map_err(|_| reason::STORE_READ.to_string())?;
                let mut reused = Vec::new();
                let mut fresh = Vec::new();
                for &i in &pending {
                    let e = &found.list[i];
                    match now.get(&(e.call_id.clone(), e.hash)) {
                        Some(st) => reused.push((i, st.clone())),
                        None => fresh.push(i),
                    }
                }
                let folds: Vec<NewFold> = fresh
                    .iter()
                    .map(|&i| {
                        let e = &found.list[i];
                        NewFold { call_id: &e.call_id, hash: e.hash, turn: e.turn, original: &e.text }
                    })
                    .collect();
                // numbered in the save's own transaction; a batch the cap can't hold is refused (nothing kept)
                let stickies = s.save(session, conv, &folds, |no, f| stub(f.original, no, f.turn, &self.cfg)).map_err(|_| reason::STORE_WRITE.to_string())?;
                let made: Vec<(usize, Sticky)> = fresh.into_iter().zip(stickies).collect();
                // every stub this request would carry, earlier ones included, must name a fold still in the store, and
                // is held there: no other request's batch prunes it while this one is in flight
                let nos: Vec<i64> = apply.iter().chain(&made).chain(&reused).map(|(_, st)| st.fold_no).collect();
                if !s.hold(session, &nos).map_err(|_| reason::STORE_READ.to_string())? {
                    return Err(reason::UNRESOLVED.to_string());
                }
                Ok((made, reused))
            });
            // the closure's errors are reason codes; anything else (the store couldn't be opened) is a read failure
            let saved = saved.map_err(|e| match e.as_str() {
                reason::STORE_WRITE => reason::STORE_WRITE,
                reason::UNRESOLVED => reason::UNRESOLVED,
                _ if self.store_unavailable() => reason::STORE_UNAVAILABLE,
                _ => reason::STORE_READ,
            });
            match saved {
                Ok((made, reused)) => {
                    out.new = made.len();
                    out.sticky += reused.len();
                    let mut added = Vec::with_capacity(made.len() + reused.len());
                    for (i, st) in made.into_iter().chain(reused) {
                        apply.push((i, st.clone()));
                        added.push(((found.list[i].call_id.clone(), found.list[i].hash), st));
                    }
                    self.remember(conv, added);
                }
                // the store failed, or a stub would dangle: the request goes exactly as the client sent it, its earlier
                // stubs not applied either
                Err(code) => {
                    if code == reason::UNRESOLVED {
                        self.forget(conv);
                    }
                    return Err(Skip(code));
                }
            }
        }
        if apply.is_empty() {
            return Ok(out);
        }
        if out.new == 0 {
            // only earlier stubs: they too must still be in the store (a batch of another conversation may have pruned
            // them, past their window), and are held there while this request is in flight
            let nos: Vec<i64> = apply.iter().map(|(_, st)| st.fold_no).collect();
            match self.with_store(|s| s.hold(session, &nos)) {
                Ok(true) => {}
                Ok(false) => {
                    self.forget(conv);
                    return Err(Skip(reason::UNRESOLVED));
                }
                Err(_) if self.store_unavailable() => return Err(Skip(reason::STORE_UNAVAILABLE)),
                Err(_) => return Err(Skip(reason::STORE_READ)),
            }
        }
        self.finish(c, &found, apply, out, encode)
    }

    /// The bytes the conversation's earlier elisions take out of a request, by turn, without changing it or the store
    /// (phase 3's estimate of what will go). Empty when its elisions can't be read.
    pub fn sticky_savings(&self, c: &Conversation, conv: &str) -> Vec<(usize, usize)> {
        let found = eligible(c, &self.cfg);
        if found.list.is_empty() || self.store_unavailable() {
            return vec![];
        }
        let Ok(st) = self.stickies(conv) else { return vec![] };
        found.list.iter().filter_map(|e| st.get(&(e.call_id.clone(), e.hash)).map(|s| (e.turn, e.text.len().saturating_sub(s.stub.len())))).collect()
    }

    /// Drop a conversation's elisions from memory: the next request reloads them from the store.
    fn forget(&self, conv: &str) {
        if let Ok(mut m) = self.convs.lock() {
            if let Some(s) = m.get_mut(conv) {
                s.stickies = None;
            }
        }
    }

    fn finish(&self, c: &mut Conversation, found: &Found, apply: Vec<(usize, Sticky)>, mut out: Outcome, encode: bool) -> Result<Outcome, Skip> {
        let mut removed = 0usize;
        for (i, st) in &apply {
            let e = &found.list[*i];
            let p = &mut c.turns[e.turn].parts[e.part];
            if let PartKind::ToolResult { content, .. } = &mut p.kind {
                if let Some(v) = content.as_ref() {
                    *content = Some(stubbed(v, &st.stub));
                    removed += e.text.len().saturating_sub(st.stub.len());
                }
            }
        }
        out.rewrote = true;
        out.est_tokens_saved = (removed as f64 / TEXT_BYTES_PER_TOKEN) as u64;
        if !encode {
            out.bytes_after = out.bytes_before.saturating_sub(removed);
            return Ok(out);
        }
        let body = serde_json::to_vec(&c.encode()).map_err(|_| Skip(reason::ENCODE))?;
        if body.is_empty() {
            return Err(Skip(reason::ENCODE));
        }
        out.bytes_after = body.len();
        out.body = Some(body);
        Ok(out)
    }
}

/// One tool result that may be elided.
struct Eligible {
    turn: usize,
    part: usize,
    call_id: String,
    hash: [u8; 32],
    /// its plain text, all of it, as the model saw it (text blocks joined by newlines)
    text: String,
}

struct Found {
    results: usize,
    list: Vec<Eligible>,
}

/// Which side of an exchange a turn is on: the user's (user messages, tool results) or the model's.
#[derive(PartialEq, Clone, Copy, Debug)]
pub(crate) enum Side {
    User,
    Model,
    Neither,
}

pub(crate) fn side(role: &str) -> Side {
    match role {
        "user" | "tool" => Side::User,
        "assistant" | "" => Side::Model, // "" is a Responses item that is the model's own (reasoning, a server tool)
        _ => Side::Neither,              // system, developer
    }
}

/// The first turn of the protected tail: the start of the `keep`-th run of user-side turns from the end.
pub fn protected_from(c: &Conversation, keep: usize) -> usize {
    let mut starts = Vec::new();
    let mut prev = Side::Neither;
    for (i, t) in c.turns.iter().enumerate() {
        let s = side(&t.role);
        if s == Side::User && prev != Side::User {
            starts.push(i);
        }
        if s != Side::Neither {
            prev = s;
        }
    }
    if keep == 0 {
        return c.turns.len();
    }
    if starts.len() <= keep {
        0
    } else {
        starts[starts.len() - keep]
    }
}

const TEXT_TYPES: [&str; 3] = ["text", "input_text", "output_text"];

/// A text content block's text: a block of a text type whose `text` is a string, whatever other fields it has
/// (`cache_control`, citations, unknown keys); only its `text` is ever replaced.
fn block_text(v: &Value) -> Option<&str> {
    let o = v.as_object()?;
    let ty = o.get("type")?.as_str()?;
    if !TEXT_TYPES.contains(&ty) {
        return None;
    }
    o.get("text")?.as_str()
}

/// The text of a result's content that elision may replace: a string, or the text blocks of a list.
fn content_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => {
            let texts: Vec<&str> = a.iter().filter_map(block_text).collect();
            (!texts.is_empty()).then(|| texts.join("\n"))
        }
        _ => None,
    }
}

/// What the second and later text blocks of an elided result hold: short, and not empty (Anthropic refuses an
/// empty text block). Their text is in the stub's fold with the first block's.
pub const MORE_MARKER: &str = "[bcl: elided, see above]";

/// The content with its text replaced by the stub, its structure kept: a string becomes the stub; in a list, every
/// block stays where it is, of the same type with the same keys in the same order. The first text block's `text`
/// becomes the stub and each later text block's becomes [`MORE_MARKER`]; their other fields (`cache_control` and any
/// other) are kept as they are. Every other block (images, documents) is untouched.
fn stubbed(v: &Value, stub: &str) -> Value {
    match v {
        Value::String(_) => Value::String(stub.to_string()),
        Value::Array(a) => {
            let mut done = false;
            let out = a
                .iter()
                .map(|b| match (block_text(b), b.as_object()) {
                    (Some(_), Some(o)) => {
                        let mut o = o.clone();
                        o.insert("text".into(), Value::String(if done { MORE_MARKER } else { stub }.to_string()));
                        done = true;
                        Value::Object(o)
                    }
                    _ => b.clone(),
                })
                .collect();
            Value::Array(out)
        }
        other => other.clone(),
    }
}

/// The old, large tool results of a request, each with a finished call before it.
fn eligible(c: &Conversation, cfg: &ElideCfg) -> Found {
    let from = protected_from(c, cfg.keep_turns);
    // every call and result id, where it is and how often
    let mut calls: HashMap<&str, (usize, usize)> = HashMap::new(); // id -> (count, first turn)
    let mut results: HashMap<&str, usize> = HashMap::new();
    let mut n_results = 0;
    for (ti, t) in c.turns.iter().enumerate() {
        for p in &t.parts {
            match &p.kind {
                PartKind::ToolCall { id, .. } => calls.entry(id.as_str()).or_insert((0, ti)).0 += 1,
                PartKind::ToolResult { call_id, .. } => {
                    n_results += 1;
                    *results.entry(call_id.as_str()).or_insert(0) += 1
                }
                _ => {}
            }
        }
    }
    let mut list = Vec::new();
    for (ti, t) in c.turns.iter().enumerate().take(from) {
        for (pi, p) in t.parts.iter().enumerate() {
            let PartKind::ToolResult { call_id, content: Some(content) } = &p.kind else { continue };
            if call_id.is_empty() || results.get(call_id.as_str()) != Some(&1) {
                continue;
            }
            match calls.get(call_id.as_str()) {
                Some(&(1, at)) if at < ti => {}
                _ => continue, // no call before it, or more than one: not a finished pair bcl can be sure of
            }
            let Some(text) = content_text(content) else { continue };
            if text.len() <= cfg.min_bytes {
                continue;
            }
            let mut h = Sha256::new();
            h.update(canonical(content));
            list.push(Eligible { turn: ti, part: pi, call_id: call_id.clone(), hash: h.finalize().into(), text });
        }
    }
    Found { results: n_results, list }
}

/// The stub: the original's first lines (at most `head_chars` characters of them), then the note. The same inputs
/// always give the same bytes; once made, a stub is kept in the store and reused as it is.
pub fn stub(text: &str, fold_no: i64, turn: usize, cfg: &ElideCfg) -> String {
    let mut head = String::new();
    for (i, line) in text.split('\n').take(cfg.head_lines).enumerate() {
        if i > 0 {
            head.push('\n');
        }
        head.push_str(line);
    }
    if head.chars().count() > cfg.head_chars {
        head = head.chars().take(cfg.head_chars).collect();
        head.push('…');
    }
    let id = format!("F{fold_no}/t{turn}");
    format!(
        "{head}\n[bcl: elided {} bytes · recall id {id} with the bcl_recall tool]\nTo read the rest, call bcl_recall with id \"{id}\" (add a query to get only the passages that match).",
        text.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stubs_are_short_and_deterministic() {
        let cfg = ElideCfg::default();
        let text: String = (0..500).map(|i| format!("line {i} {}\n", "y".repeat(40))).collect();
        let a = stub(&text, 3, 57, &cfg);
        assert_eq!(a, stub(&text, 3, 57, &cfg));
        assert!(a.starts_with("line 0 "));
        assert!(
            a.contains(&format!(
                "\n[bcl: elided {} bytes · recall id F3/t57 with the bcl_recall tool]\nTo read the rest, call bcl_recall with id \"F3/t57\"",
                text.len()
            )),
            "{a}"
        );
        assert!(a.len() < 700, "{}", a.len());
        assert_eq!(a.matches("line ").count(), 6);
        // a few long lines are cut by characters, at a character boundary
        let wide = "é".repeat(5000);
        let b = stub(&wide, 1, 2, &cfg);
        assert!(b.starts_with(&"é".repeat(400)));
    }

    #[test]
    fn protected_tail_counts_user_side_runs() {
        let v: Value = serde_json::from_str(
            r#"{"messages":[{"role":"user","content":"a"},{"role":"assistant","content":"b"},{"role":"user","content":"c"},{"role":"assistant","content":"d"},{"role":"user","content":"e"}]}"#,
        )
        .unwrap();
        let c = Conversation::decode(Format::Anthropic, &v).unwrap();
        assert_eq!(protected_from(&c, 1), 4);
        assert_eq!(protected_from(&c, 2), 2);
        assert_eq!(protected_from(&c, 3), 0);
        assert_eq!(protected_from(&c, 9), 0);
    }
}
