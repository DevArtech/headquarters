//! Phase 3: folding old exchanges into summaries, and eliding the images of old tool results.
//!
//! **Folds.** Once a request is estimated over the fold soft limit, the oldest unfolded turns (never the first user
//! turn, never the last `keep_turns` exchanges) are cut into chunks of about `chunk_tokens`, each ending where the
//! next turn is the model's and no tool call is left without its result. Each chunk becomes a fold: its turns go to the
//! fold store exactly as the client sent them (the span of the client's body from the first turn's first byte to the
//! last turn's last byte, separators and whitespace included, inside `[` `]`; bcl_recall gives them back byte for byte
//! with `exact`, or as a lossless readable view, whole, paged or by query) and are replaced in the
//! request by one short text, its summary. All folds of a conversation sit in one user message, right after the first
//! user turn, one text block each, in order. Folding goes on until the request is under the soft limit less one chunk,
//! so a new fold comes at most once per chunk of growth.
//!
//! **Sticky.** A fold is the range of turns it covers and a hash of their content (`cache_control` markers left
//! out). On every later request, the folds whose turns are still there, unchanged, are applied in order with the
//! identical text, so the request's prefix stays byte-stable and the prompt cache keeps hitting; a fold is never
//! rewritten once sent. A conversation whose history changed under a fold (another process of the channel, say) keeps
//! the folds before the change and folds afresh after it; the older versions stay readable.
//!
//! **Summaries.** Only a model writes them, and only when HQ has handed bcl one (the local model on the DGX Spark,
//! through HQ's loopback proxy, while it is up), in the background and ahead of need: from one chunk below the soft
//! limit, the chunks the next fold will take are sent to it, one at a time. A chunk is folded only once its summary is
//! written. While one is being written (up to `summary_wait_ms`), or with no model at all, nothing new is folded (the
//! folds already made still apply). If the summariser fails (an error, a refusal, no answer in time), the request goes
//! as the client sent it (`fold.error: "summary_failed"`), and that chunk is asked for again after
//! [`SUMMARY_RETRY`]. There is no other kind of summary. Never a blocking wait, never a paid model.
//!
//! **Images.** In a tool result older than the last `keep_turns` exchanges, each image (a screenshot, a render) becomes
//! a one-line text stub naming its fold; bcl_recall gives the image back. Images come in batches (`image_batch` at
//! once, or with any other batch, whose cache rebuild they share), sticky like everything else. Anthropic only: the
//! other formats carry no images bcl reads.
//!
//! **Fail open.** Anything that goes wrong here, in any stage (folds, images, the summariser, the store), sends the
//! client's original bytes unchanged (phase 2's elision of the same request included), with a fixed code in the log:
//! `fold.error`.

use crate::adapters::{Conversation, Format, PartKind};
use crate::elide::{protected_from, reason, side, Elider, Outcome, Side, Skip};
use crate::store::{NewFold, Sticky};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Folded turns are kept under this call-id prefix: `bcl-fold:<first turn>-<end>`.
pub const FOLD_PREFIX: &str = "bcl-fold:";
/// Elided images: `bcl-img:<tool call id>`.
pub const IMAGE_PREFIX: &str = "bcl-img:";
/// What an image costs the model, about (Anthropic: a screenshot near 1.15 megapixels).
pub const IMAGE_TOKENS: f64 = 1600.0;
const IMAGE_STUB_TOKENS: f64 = 40.0;
/// Bytes a token in the summaries and stubs bcl writes (English prose).
const PROSE_BYTES_PER_TOKEN: f64 = 4.0;

#[derive(Debug, Clone)]
pub struct FoldCfg {
    /// Fold once a request is estimated above this...
    pub soft_limit_tokens: u64,
    /// ...in chunks of about this many tokens, down to the soft limit less one chunk.
    pub chunk_tokens: u64,
    /// The last this many exchanges are never folded, and their images never elided (as elision's `keep_turns`).
    pub keep_turns: usize,
    /// New image stubs once this many old images are waiting (or with any other batch).
    pub image_batch: usize,
    /// The longest summary, in characters.
    pub summary_chars: usize,
    /// Text bytes a token before a conversation is calibrated.
    pub default_text_bpt: f64,
    /// How long a due fold may wait for its model summary.
    pub summary_wait_ms: u64,
}

impl Default for FoldCfg {
    fn default() -> Self {
        FoldCfg {
            soft_limit_tokens: 300_000,
            chunk_tokens: 60_000,
            keep_turns: 12,
            image_batch: 8,
            summary_chars: 6_000,
            default_text_bpt: 3.0,
            summary_wait_ms: 180_000,
        }
    }
}

/// The fixed codes a fold that didn't happen logs.
pub mod code {
    pub const STORE_READ: &str = super::reason::STORE_READ;
    pub const STORE_WRITE: &str = super::reason::STORE_WRITE;
    pub const UNRESOLVED: &str = super::reason::UNRESOLVED;
    pub const UNAVAILABLE: &str = super::reason::STORE_UNAVAILABLE;
    pub const NO_SESSION: &str = super::reason::NO_SESSION;
    pub const SHAPE: &str = "shape";
    /// the summariser failed for a chunk that was due (an error, a refusal, no answer in time)
    pub const SUMMARY: &str = "summary_failed";
}

/// After a summary fails, how long before that chunk is asked for again.
pub const SUMMARY_RETRY: Duration = Duration::from_secs(300);

/// What folding did to one request, for the log: numbers and fixed words only.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct FoldOutcome {
    /// the request's turns were changed (folds or image stubs)
    pub applied: bool,
    /// folds applied, of them new
    pub folds: usize,
    pub new: usize,
    pub turns_folded: usize,
    /// folds merged into a new index fold (the folds' own budget)
    pub merged: usize,
    pub est_before: u64,
    pub est_after: u64,
    /// new folds summarised by the model (every new fold is)
    pub by_model: usize,
    /// summaries sent to the model ahead of need
    pub queued: usize,
    pub images_new: usize,
    pub images_sticky: usize,
    pub held: Option<&'static str>,
    pub error: Option<&'static str>,
    /// not logged: the bytes the folds took out, and the client's request measured (for calibration)
    pub bytes_removed: usize,
    pub client: Option<Measure>,
}

/// Phases 2 and 3 on one decoded request (`body`: the client's bytes it was decoded from): folds first, then phase
/// 2's elision of what is left, then old images, and the result encoded once. An Err means the original bytes go:
/// any error in any stage (a store that fails, a summariser that failed, a shape bcl can't fold) is one, even after an
/// earlier stage has changed the conversation. Also returns what the body that goes measures (for calibration).
pub fn rewrite(
    elider: &Elider,
    folder: &Folder,
    c: &mut Conversation,
    session: &str,
    conv: &str,
    body: &[u8],
) -> (Result<Outcome, Skip>, FoldOutcome, Option<Measure>) {
    let body_len = body.len();
    let mut f = folder.fold(elider, c, session, conv, body);
    if let Some(e) = f.error {
        return (Err(Skip(e)), f, None);
    }
    let now_len = body_len.saturating_sub(f.bytes_removed);
    let mut e = match elider.apply_with(c, session, conv, now_len, false) {
        Ok(e) => e,
        Err(s) => return (Err(s), f, None),
    };
    e.bytes_before = body_len;
    folder.images(elider, c, session, conv, f.new > 0 || e.new > 0, &mut f);
    if let Some(err) = f.error {
        return (Err(Skip(err)), f, None);
    }
    if !(f.applied || e.rewrote) {
        e.bytes_after = body_len;
        let m = f.client;
        return (Ok(e), f, m);
    }
    let enc = c.encode();
    let Ok(body) = serde_json::to_vec(&enc) else { return (Err(Skip(reason::ENCODE)), f, None) };
    e.bytes_after = body.len();
    e.body = Some(body);
    (Ok(e), f, Some(measure(&enc)))
}

impl FoldOutcome {
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        if let Some(e) = self.error {
            m.insert("error".into(), e.into());
        }
        for (k, v) in [
            ("folds", self.folds),
            ("new", self.new),
            ("turns_folded", self.turns_folded),
            ("merged", self.merged),
            ("by_model", self.by_model),
            ("queued", self.queued),
            ("images_new", self.images_new),
            ("images_sticky", self.images_sticky),
        ] {
            m.insert(k.into(), v.into());
        }
        m.insert("est_before".into(), self.est_before.into());
        m.insert("est_after".into(), self.est_after.into());
        if let Some(h) = self.held {
            m.insert("held".into(), h.into());
        }
        Value::Object(m)
    }
}

/// Text bytes (as JSON, near enough) and images of a value. Image data isn't counted as text.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Measure {
    pub text: usize,
    pub images: usize,
    pub image_bytes: usize,
}

impl std::ops::AddAssign for Measure {
    fn add_assign(&mut self, o: Measure) {
        self.text += o.text;
        self.images += o.images;
        self.image_bytes += o.image_bytes;
    }
}

pub fn measure(v: &Value) -> Measure {
    fn walk(v: &Value, m: &mut Measure) {
        match v {
            Value::String(s) => m.text += s.len() + 2,
            Value::Array(a) => {
                m.text += 2;
                for x in a {
                    m.text += 1;
                    walk(x, m);
                }
            }
            Value::Object(o) => {
                if let Some(d) = image_data(o) {
                    m.images += 1;
                    m.image_bytes += d.len();
                    m.text += 60;
                    return;
                }
                m.text += 2;
                for (k, x) in o {
                    m.text += k.len() + 4;
                    walk(x, m);
                }
            }
            _ => m.text += 5,
        }
    }
    let mut m = Measure::default();
    walk(v, &mut m);
    m
}

/// An image block's base64 data: Anthropic's `image` (base64 source), or a data URL in OpenAI's forms.
fn image_data(o: &Map<String, Value>) -> Option<&str> {
    match o.get("type")?.as_str()? {
        "image" => o.get("source")?.get("data")?.as_str(),
        "image_url" => o.get("image_url")?.get("url")?.as_str().filter(|u| u.starts_with("data:")),
        "input_image" => o.get("image_url")?.as_str().filter(|u| u.starts_with("data:")),
        _ => None,
    }
}

/// An Anthropic base64 image block: (media type, data).
fn anthropic_image(v: &Value) -> Option<(&str, &str)> {
    let o = v.as_object()?;
    if o.get("type")?.as_str()? != "image" {
        return None;
    }
    let src = o.get("source")?.as_object()?;
    if src.get("type")?.as_str()? != "base64" {
        return None;
    }
    Some((src.get("media_type").and_then(Value::as_str).unwrap_or("image/png"), src.get("data")?.as_str()?))
}

/// A hash of a value that `cache_control` markers don't change, and in which a text block is its text (as
/// session::canonical), fed without copying the value.
fn hash_into(h: &mut Sha256, v: &Value) {
    match v {
        Value::Null => h.update(b"n"),
        Value::Bool(b) => h.update(if *b { b"t" } else { b"f" }),
        Value::Number(n) => {
            h.update(b"#");
            h.update(n.to_string().as_bytes());
            h.update(b";");
        }
        Value::String(s) => {
            h.update(b"s");
            h.update((s.len() as u64).to_le_bytes());
            h.update(s.as_bytes());
        }
        Value::Array(a) => {
            h.update(b"[");
            a.iter().for_each(|x| hash_into(h, x));
            h.update(b"]");
        }
        Value::Object(o) => {
            if o.get("type").and_then(Value::as_str) == Some("text") && o.keys().all(|k| matches!(k.as_str(), "type" | "text" | "cache_control")) {
                if let Some(t @ Value::String(_)) = o.get("text") {
                    return hash_into(h, t);
                }
            }
            h.update(b"{");
            for (k, x) in o {
                if k == "cache_control" {
                    continue;
                }
                hash_into(h, &Value::String(k.clone()));
                hash_into(h, x);
            }
            h.update(b"}");
        }
    }
}

fn hash_value(v: &Value) -> [u8; 32] {
    let mut h = Sha256::new();
    hash_into(&mut h, v);
    h.finalize().into()
}

fn image_hash(media: &str, data: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(media.as_bytes());
    h.update([0]);
    h.update(data.as_bytes());
    h.finalize().into()
}

/// One fold of a conversation, as the store keeps it.
#[derive(Debug, Clone, PartialEq)]
struct RangeFold {
    no: i64,
    a: usize,
    b: usize,
    hash: [u8; 32],
    text: String,
}

fn fold_call_id(a: usize, b: usize) -> String {
    format!("{FOLD_PREFIX}{a}-{b}")
}

fn parse_fold_call_id(id: &str) -> Option<(usize, usize)> {
    let (a, b) = id.strip_prefix(FOLD_PREFIX)?.split_once('-')?;
    let (a, b) = (a.parse().ok()?, b.parse().ok()?);
    (a < b).then_some((a, b))
}

/// Image stubs by (`bcl-img:<call id>`, image hash).
pub type ImageStubs = HashMap<(String, [u8; 32]), Sticky>;

/// An old image found in a tool result: (turn, part, block, its key, media type, data length).
type FoundImage = (usize, usize, usize, (String, [u8; 32]), String, usize);

/// What bcl keeps per conversation for folding.
#[derive(Default)]
struct ConvFolds {
    loaded: bool,
    folds: Vec<RangeFold>,
    images: ImageStubs,
    /// text bytes a token, calibrated against the usage the API reports
    text_bpt: Option<f64>,
    /// the API refused a folded request: no folding for this conversation until then
    rejected_until: Option<Instant>,
}

/// Where model summaries come from (HQ's loopback proxy to the local model), and the summaries written so far.
/// No Debug: it holds the proxy's key, which must never reach a log.
#[derive(Clone, PartialEq)]
pub struct Target {
    pub url: hyper::Uri,
    pub model: String,
    pub key: Option<String>,
}

impl Target {
    /// From HQ's control message: an http URL on loopback only (the summariser sees conversation text, so it may never
    /// be anything but HQ's own proxy on this machine), a model name, and the proxy's key.
    pub fn parse(v: &Value) -> Result<Target, &'static str> {
        let url: hyper::Uri = v.get("url").and_then(Value::as_str).ok_or("summariser.url is needed")?.parse().map_err(|_| "summariser.url is not a URL")?;
        if url.scheme_str() != Some("http") {
            return Err("summariser.url must be http:// on loopback");
        }
        let host = url.host().unwrap_or("").trim_start_matches('[').trim_end_matches(']');
        let loopback = host == "localhost" || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !loopback {
            return Err("summariser.url must be on loopback (HQ's proxy)");
        }
        let model = v.get("model").and_then(Value::as_str).filter(|m| !m.is_empty() && m.len() <= 200).ok_or("summariser.model is needed")?.to_string();
        let key = v.get("key").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from);
        Ok(Target { url, model, key })
    }
}

#[derive(Debug, Clone)]
enum Slot {
    Pending(Instant),
    Done(String),
    Failed(Instant),
}

/// A summary for the background writer: the slot's key and the text to summarise.
pub struct Job {
    pub key: [u8; 32],
    pub prompt: String,
    /// The wire family of the conversation it came from (see [`family`]): which target writes it.
    pub family: &'static str,
}

/// The summary family of a conversation: HQ may hand bcl a different model for each (the Anthropic route is written by
/// Haiku, the OpenAI and ChatGPT routes by another), chosen by the format the conversation arrived in.
pub fn family(f: Format) -> &'static str {
    match f {
        Format::Anthropic => "anthropic",
        Format::OpenAiResponses | Format::OpenAiChat => "openai",
    }
}

/// Every target bcl may use: one for all (the single-target form of the control message), and one per family, which
/// wins for its family. No Debug: it holds keys.
#[derive(Clone, PartialEq, Default)]
pub struct Targets {
    pub all: Option<Target>,
    pub by_family: std::collections::BTreeMap<String, Target>,
}

impl Targets {
    /// From the control message's `summariser`: a single target (`{url, model, key}`), or one per route
    /// (`{"anthropic": {...}, "openai": {...}}`; `chatgpt` counts as `openai`; a null one is none).
    pub fn parse(v: &Value) -> Result<Targets, &'static str> {
        let Some(o) = v.as_object() else { return Err("summariser.url is needed") };
        if !o.contains_key("url") && ["anthropic", "openai", "chatgpt"].iter().any(|k| o.contains_key(*k)) {
            let mut t = Targets::default();
            for (k, x) in o {
                let fam = match k.as_str() {
                    "anthropic" => "anthropic",
                    "openai" | "chatgpt" => "openai",
                    _ => return Err("summariser: only anthropic, openai and chatgpt targets"),
                };
                if !x.is_null() {
                    t.by_family.insert(fam.to_string(), Target::parse(x)?);
                }
            }
            return Ok(t);
        }
        Ok(Targets { all: Some(Target::parse(v)?), by_family: Default::default() })
    }

    pub fn for_family(&self, fam: &str) -> Option<Target> {
        self.by_family.get(fam).or(self.all.as_ref()).cloned()
    }

    pub fn any(&self) -> bool {
        self.all.is_some() || !self.by_family.is_empty()
    }
}

const MAX_SLOTS: usize = 1024;

#[derive(Default)]
pub struct Summaries {
    slots: Mutex<HashMap<[u8; 32], Slot>>,
    targets: Mutex<Targets>,
    tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Job>>>,
}

impl Summaries {
    pub fn set_sender(&self, tx: tokio::sync::mpsc::UnboundedSender<Job>) {
        if let Ok(mut g) = self.tx.lock() {
            *g = Some(tx);
        }
    }

    /// One target for every family (or none).
    pub fn set_target(&self, t: Option<Target>) {
        self.set_targets(Targets { all: t, by_family: Default::default() });
    }

    pub fn set_targets(&self, t: Targets) {
        if let Ok(mut g) = self.targets.lock() {
            *g = t;
        }
    }

    pub fn targets(&self) -> Targets {
        self.targets.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// The target that writes summaries for a family, if any.
    pub fn target_for(&self, fam: &str) -> Option<Target> {
        self.targets.lock().ok().and_then(|g| g.for_family(fam))
    }

    /// Is there any target at all (the health check's `summariser`)?
    pub fn has_target(&self) -> bool {
        self.targets.lock().is_ok_and(|g| g.any())
    }

    /// A model summary is written for this key (the background writer, or a test); None: the summariser failed.
    pub fn put(&self, key: [u8; 32], text: Option<String>) {
        if let Ok(mut m) = self.slots.lock() {
            m.insert(key, text.map_or_else(|| Slot::Failed(Instant::now()), Slot::Done));
        }
    }

    /// Tests only: make every failure look `by` older, to reach the retry without waiting for it.
    #[doc(hidden)]
    pub fn age_failures(&self, by: Duration) {
        if let Ok(mut m) = self.slots.lock() {
            for s in m.values_mut() {
                if let Slot::Failed(t) = s {
                    *t = t.checked_sub(by).unwrap_or(*t);
                }
            }
        }
    }

    fn get(&self, key: &[u8; 32]) -> Option<Slot> {
        self.slots.lock().ok().and_then(|m| m.get(key).cloned())
    }

    /// A summary that was asked for and never came in time counts as failed from now.
    fn time_out(&self, key: [u8; 32]) {
        if let Ok(mut m) = self.slots.lock() {
            if matches!(m.get(&key), Some(Slot::Pending(_))) {
                m.insert(key, Slot::Failed(Instant::now()));
            }
        }
    }

    /// Ask for a summary: once per key, or again once a failure is [`SUMMARY_RETRY`] old. False if there is no
    /// writer or no model, or it is written, pending or failed too recently.
    fn request(&self, key: [u8; 32], family: &'static str, prompt: impl FnOnce() -> String) -> bool {
        if self.target_for(family).is_none() {
            return false;
        }
        let Some(tx) = self.tx.lock().ok().and_then(|g| g.clone()) else { return false };
        let Ok(mut m) = self.slots.lock() else { return false };
        match m.get(&key) {
            None => {}
            Some(Slot::Failed(t)) if t.elapsed() >= SUMMARY_RETRY => {}
            Some(_) => return false,
        }
        if m.len() >= MAX_SLOTS {
            // forget the written ones first: a fold, once made, keeps its text in the store
            let done: Vec<[u8; 32]> = m.iter().filter(|(_, s)| !matches!(s, Slot::Pending(_))).map(|(k, _)| *k).take(MAX_SLOTS / 4).collect();
            done.iter().for_each(|k| drop(m.remove(k)));
            if m.len() >= MAX_SLOTS {
                return false;
            }
        }
        m.insert(key, Slot::Pending(Instant::now()));
        drop(m);
        if tx.send(Job { key, prompt: prompt(), family }).is_err() {
            self.put(key, None);
            return false;
        }
        true
    }
}

/// What the model is asked to do with a chunk of turns.
pub const SUMMARY_SYSTEM: &str = "You compress an old part of an AI assistant's working conversation into notes the assistant will rely on later, when the original is out of view (it can still be reopened by id). Be terse and exact. Use exactly these four headings, each with short bullet points: Decisions; Open promises and next steps; Facts (names, numbers, ids, paths, URLs, exactly as written); Files and tasks touched. Keep every name, number and id that could matter later. No preamble, no closing words, at most 350 words.";

/// The engine: settings, per-conversation fold state and the summaries.
pub struct Folder {
    pub cfg: FoldCfg,
    convs: Mutex<HashMap<String, ConvFolds>>,
    pub summaries: Summaries,
}

const MAX_CONVS: usize = 512;

/// One turn, measured and hashed.
struct TurnInfo {
    m: Measure,
    hash: [u8; 32],
    side: Side,
}

/// A fold the request will get for the first time.
struct NewRange {
    a: usize,
    b: usize,
    hash: [u8; 32],
    tokens: f64,
    summary: String,
}

impl Folder {
    pub fn new(cfg: FoldCfg) -> Folder {
        Folder { cfg, convs: Mutex::new(HashMap::new()), summaries: Summaries::default() }
    }

    fn with_conv<T>(&self, conv: &str, f: impl FnOnce(&mut ConvFolds) -> T) -> Option<T> {
        let mut m = self.convs.lock().ok()?;
        if m.len() >= MAX_CONVS && !m.contains_key(conv) {
            if let Some(k) = m.keys().find(|k| k.as_str() != conv).cloned() {
                m.remove(&k); // reloads from the store if it comes back
            }
        }
        Some(f(m.entry(conv.to_string()).or_default()))
    }

    /// The conversation's folds and image stubs: from memory, else the store (once).
    fn load(&self, elider: &Elider, conv: &str) -> Result<(Vec<RangeFold>, ImageStubs), &'static str> {
        if let Some(Some(got)) = self.with_conv(conv, |s| s.loaded.then(|| (s.folds.clone(), s.images.clone()))) {
            return Ok(got);
        }
        let rows = if elider.store_exists() {
            elider.with_store(|s| s.stickies(conv)).map_err(|_| if elider.store_unavailable() { code::UNAVAILABLE } else { code::STORE_READ })?
        } else {
            HashMap::new()
        };
        let (folds, images) = split_rows(rows);
        self.with_conv(conv, |s| {
            s.loaded = true;
            s.folds = folds.clone();
            s.images = images.clone();
        });
        Ok((folds, images))
    }

    fn forget(&self, conv: &str) {
        self.with_conv(conv, |s| {
            s.loaded = false;
            s.folds.clear();
            s.images.clear();
        });
    }

    fn text_bpt(&self, conv: &str) -> f64 {
        self.with_conv(conv, |s| s.text_bpt).flatten().unwrap_or(self.cfg.default_text_bpt)
    }

    /// The API's reported input for a request whose body measured `m`: calibrates the text estimate.
    pub fn calibrate(&self, conv: &str, m: Measure, input_tokens: u64) {
        let text_tokens = input_tokens as f64 - m.images as f64 * IMAGE_TOKENS;
        if input_tokens < 1000 || text_tokens < 500.0 || m.text == 0 {
            return;
        }
        let r = (m.text as f64 / text_tokens).clamp(1.0, 12.0);
        self.with_conv(conv, |s| s.text_bpt = Some(s.text_bpt.map_or(r, |old| old * 0.3 + r * 0.7)));
    }

    /// The API refused a folded request of this conversation: it goes unfolded for half an hour.
    pub fn reject(&self, conv: &str) {
        self.with_conv(conv, |s| s.rejected_until = Some(Instant::now() + Duration::from_secs(1800)));
    }

    /// Fold what is due in one decoded request (`raw`: the client's bytes it was decoded from, whose turns a new fold
    /// keeps exactly). The conversation is changed only at the very end, all at once, and only when every fold it would
    /// carry is in the store and held there; otherwise it is left as it came, and an error says the request must go as
    /// the client sent it.
    pub fn fold(&self, elider: &Elider, c: &mut Conversation, session: &str, conv: &str, raw: &[u8]) -> FoldOutcome {
        let mut out = FoldOutcome::default();
        if session.is_empty() {
            out.error = Some(code::NO_SESSION);
            return out;
        }
        if elider.store_unavailable() {
            out.error = Some(code::UNAVAILABLE);
            return out;
        }
        if c.format == Format::OpenAiResponses && c.field("previous_response_id").is_some_and(|v| !v.is_null()) {
            out.held = Some("previous_response_id");
            return out;
        }
        if self.with_conv(conv, |s| s.rejected_until.is_some_and(|t| t > Instant::now())).unwrap_or(false) {
            out.held = Some("rejected");
            return out;
        }
        let enc = c.encode();
        let list = match c.format {
            Format::OpenAiResponses => enc.get("input").and_then(Value::as_array),
            _ => enc.get("messages").and_then(Value::as_array),
        };
        let Some(list) = list.filter(|l| l.len() == c.turns.len()) else {
            if c.turns.len() > 1 {
                out.error = Some(code::SHAPE);
            }
            return out; // a Responses input that is one string: nothing to fold
        };
        let total = measure(&enc);
        out.client = Some(total);
        let info: Vec<TurnInfo> = list.iter().zip(&c.turns).map(|(v, t)| TurnInfo { m: measure(v), hash: hash_value(v), side: side(&t.role) }).collect();
        let n = info.len();
        let Some(first_user) = info.iter().position(|t| t.side == Side::User) else { return out };
        let start = first_user + 1;
        let protected = protected_from(c, self.cfg.keep_turns).min(n);
        let valid = boundaries(c, &info, start, protected);
        let (folds, _) = match self.load(elider, conv) {
            Ok(x) => x,
            Err(e) => {
                out.error = Some(e);
                return out;
            }
        };
        let range_hash = |a: usize, b: usize| {
            let mut h = Sha256::new();
            h.update((a as u64).to_le_bytes());
            h.update((b as u64).to_le_bytes());
            info[a..b].iter().for_each(|t| h.update(t.hash));
            let r: [u8; 32] = h.finalize().into();
            r
        };
        // the folds still in place, in order from the first user turn on
        let mut chain: Vec<RangeFold> = Vec::new();
        let mut cut = start;
        loop {
            let next = folds.iter().filter(|f| f.a == cut && f.b < n && f.hash == range_hash(f.a, f.b)).max_by_key(|f| f.b);
            match next {
                Some(f) => {
                    cut = f.b;
                    chain.push(f.clone());
                }
                None => break,
            }
        }
        // the estimate of what will go: turns after the folds (less phase 2's elisions of them), the folds' texts, the
        // first turn and the system prompt and tools; old images as stubs, those of the protected tail whole
        let bpt = self.text_bpt(conv);
        let saved = elider.sticky_savings(c, conv);
        let mut after = vec![0f64; n + 1]; // tokens of turns i.. as they would go
        for i in (0..n).rev() {
            let saving: usize = saved.iter().filter(|(t, _)| *t == i).map(|(_, b)| b).sum();
            let img = info[i].m.images as f64 * if i < protected { IMAGE_STUB_TOKENS } else { IMAGE_TOKENS };
            after[i] = after[i + 1] + (info[i].m.text.saturating_sub(saving)) as f64 / bpt + img;
        }
        let turns_text: usize = info.iter().map(|t| t.m.text).sum();
        let turns_images: usize = info.iter().map(|t| t.m.images).sum();
        let head =
            total.text.saturating_sub(turns_text) as f64 / bpt + (total.images.saturating_sub(turns_images)) as f64 * IMAGE_TOKENS + (after[0] - after[start]);
        let text_tokens = |t: &str| t.len() as f64 / PROSE_BYTES_PER_TOKEN + 8.0;
        let chain_tokens: f64 = chain.iter().map(|f| text_tokens(&f.text)).sum();
        let est_now = head + chain_tokens + after[cut];
        out.est_before = est_now as u64;
        out.est_after = est_now as u64;
        let (soft, chunk) = (self.cfg.soft_limit_tokens as f64, self.cfg.chunk_tokens as f64);
        let goal = (soft - chunk).max(soft / 2.0);
        let summary_est = self.cfg.summary_chars as f64 / PROSE_BYTES_PER_TOKEN / 2.0;
        // chunks from `from`, each ending at a boundary once it holds a chunk's worth, until the estimate is at the goal
        let plan = |mut est: f64| {
            let mut got: Vec<(usize, usize, f64)> = Vec::new();
            let (mut a, mut acc) = (cut, 0.0);
            for b in cut + 1..protected {
                acc += after[b - 1] - after[b];
                if valid[b] && acc >= chunk {
                    if est <= goal {
                        break;
                    }
                    got.push((a, b, acc));
                    est -= acc - summary_est;
                    a = b;
                    acc = 0.0;
                }
            }
            got
        };
        let fam = family(c.format);
        let target = self.summaries.target_for(fam);
        let key_of = |h: &[u8; 32]| {
            let mut k = Sha256::new();
            k.update(conv.as_bytes());
            k.update([0]);
            k.update(h);
            let r: [u8; 32] = k.finalize().into();
            r
        };
        let mut new: Vec<NewRange> = Vec::new();
        if est_now > soft {
            let planned = plan(est_now);
            if planned.is_empty() {
                out.held = Some("no_boundary");
            }
            // Only model summaries. First every summary planned for this request is checked: if any of them has
            // failed (an error, or no answer within the wait), wherever it is in the plan, the request fails open:
            // the client's own bytes go, with nothing folded, earlier folds included. Only then do the chunks whose
            // summaries are written go, in order; at the first one not written, folding stops there, and it and the
            // rest are asked for if they never were (or their failure is old enough to ask again). With no model,
            // nothing new is folded.
            let wait = Duration::from_millis(self.cfg.summary_wait_ms);
            let slots: Vec<([u8; 32], [u8; 32], Option<Slot>)> = planned
                .iter()
                .map(|&(a, b, _)| {
                    let hash = range_hash(a, b);
                    let key = key_of(&hash);
                    let slot = self.summaries.get(&key);
                    (hash, key, slot)
                })
                .collect();
            // A failed summary blocks folding until it has been written, however old the failure: on the request
            // that asks for it again, the client's own bytes still go. An old failure is only asked for again here.
            let mut failed = false;
            for (&(a, b, _), (_, key, slot)) in planned.iter().zip(&slots) {
                match slot {
                    Some(Slot::Pending(t)) if t.elapsed() >= wait => {
                        self.summaries.time_out(*key);
                        failed = true;
                    }
                    Some(Slot::Failed(t)) => {
                        failed = true;
                        if t.elapsed() >= SUMMARY_RETRY && self.summaries.request(*key, fam, || brief(c, a, b)) {
                            out.queued += 1;
                        }
                    }
                    _ => {}
                }
            }
            if failed {
                out.error = Some(code::SUMMARY);
                return out;
            }
            for (i, (&(a, b, tokens), (hash, key, slot))) in planned.iter().zip(&slots).enumerate() {
                let stop = match slot {
                    Some(Slot::Done(summary)) => {
                        new.push(NewRange { a, b, hash: *hash, tokens, summary: summary.clone() });
                        continue;
                    }
                    Some(Slot::Pending(_)) => "summaries_pending",
                    // never asked, or failed long enough ago to ask again
                    _ if self.summaries.request(*key, fam, || brief(c, a, b)) => {
                        out.queued += 1;
                        "summaries_pending"
                    }
                    _ => "no_summariser",
                };
                if i == 0 || out.held.is_none() {
                    out.held = Some(stop);
                }
                // the rest of what is due is asked for now too (the writer takes them one at a time), so a request
                // far over the limit catches up in one fold once they are written, not one chunk a request
                for (&(a, b, _), (_, key, _)) in planned[i + 1..].iter().zip(&slots[i + 1..]) {
                    if self.summaries.request(*key, fam, || brief(c, a, b)) {
                        out.queued += 1;
                    }
                }
                break;
            }
        } else if est_now > goal && target.is_some() {
            // ahead of need: what the next fold will take, given a chunk more growth
            for (a, b, _) in plan(est_now + chunk) {
                let hash = range_hash(a, b);
                if self.summaries.request(key_of(&hash), fam, || brief(c, a, b)) {
                    out.queued += 1;
                }
            }
        }
        if chain.is_empty() && new.is_empty() {
            return out;
        }
        // The folds have a budget of their own (an eighth of the soft limit): past it, the oldest of them are merged
        // into one index fold, which lists each one's id and gist. Only with a new fold, whose cache rebuild it shares,
        // so a session of any length holds, and every fold id ever sent still recalls.
        let new_tokens: f64 = new.iter().map(|r| text_tokens(&r.summary) + 40.0).sum();
        let budget = soft / 8.0;
        let merge = if !new.is_empty() && chain.len() >= 2 && chain_tokens + new_tokens > budget {
            let mut acc = 0.0;
            let k = chain
                .iter()
                .position(|f| {
                    acc += text_tokens(&f.text);
                    acc >= budget / 2.0
                })
                .map_or(chain.len(), |i| i + 1)
                .max(2);
            Some(k)
        } else {
            None
        };
        // the originals of new folds: the client's own bytes of their turns (read only when there are any)
        let mut originals: Vec<String> = Vec::new();
        if !new.is_empty() {
            let Some(spans) = raw_spans(c.format, raw).filter(|t| t.len() == n) else {
                out.error = Some(code::SHAPE);
                return out;
            };
            for r in &new {
                match raw_original(raw, &spans, r.a, r.b) {
                    Some(o) => originals.push(o),
                    None => {
                        out.error = Some(code::SHAPE);
                        return out;
                    }
                }
            }
        }
        // save what is new, then hold every fold the request will name; all under the store's lock, reusing what
        // another request of the conversation saved meanwhile
        let ts = now_utc();
        let saved = elider.with_store(|s| {
            if new.is_empty() {
                let nos: Vec<i64> = chain.iter().map(|f| f.no).collect();
                return if s.hold(session, &nos).map_err(|_| code::STORE_READ.to_string())? { Ok((vec![], None)) } else { Err(code::UNRESOLVED.to_string()) };
            }
            let now = s.stickies(conv).map_err(|_| code::STORE_READ.to_string())?;
            let mut made: Vec<RangeFold> = Vec::new();
            let mut fresh: Vec<(&NewRange, &str)> = Vec::new();
            for (r, original) in new.iter().zip(&originals) {
                match now.get(&(fold_call_id(r.a, r.b), r.hash)) {
                    Some(st) => made.push(RangeFold { no: st.fold_no, a: r.a, b: r.b, hash: r.hash, text: st.stub.clone() }),
                    // the original: the turns' span of the client's body, byte for byte, in a JSON array
                    None => fresh.push((r, original.as_str())),
                }
            }
            let ids: Vec<String> = fresh.iter().map(|(r, _)| fold_call_id(r.a, r.b)).collect();
            let nf: Vec<NewFold> = fresh.iter().zip(&ids).map(|((r, t), id)| NewFold { call_id: id, hash: r.hash, turn: r.a, original: t }).collect();
            let stickies = s
                .save(session, conv, &nf, |no, f| {
                    let r = fresh.iter().find(|(r, _)| r.a == f.turn).map(|(r, _)| *r).expect("a fresh fold");
                    fold_text(no, r.a, r.b, r.tokens, &r.summary, &ts)
                })
                .map_err(|_| code::STORE_WRITE.to_string())?;
            for ((r, _), st) in fresh.iter().zip(stickies) {
                made.push(RangeFold { no: st.fold_no, a: r.a, b: r.b, hash: r.hash, text: st.stub });
            }
            made.sort_by_key(|f| f.a);
            // the index fold, if the budget calls for one: its original is the merged folds' texts, whole
            let index = match merge {
                None => None,
                Some(k) => {
                    let kids = &chain[..k];
                    let (a, b) = (kids[0].a, kids[k - 1].b);
                    let (id, hash) = (fold_call_id(a, b), range_hash(a, b));
                    Some(match now.get(&(id.clone(), hash)) {
                        Some(st) => RangeFold { no: st.fold_no, a, b, hash, text: st.stub.clone() },
                        None => {
                            let original = kids.iter().map(|f| f.text.as_str()).collect::<Vec<_>>().join("\n\n");
                            let nf = [NewFold { call_id: &id, hash, turn: a, original: &original }];
                            let st = s
                                .save(session, conv, &nf, |no, _| index_text(no, a, b, after[a] - after[b], kids, &ts))
                                .map_err(|_| code::STORE_WRITE.to_string())?;
                            let st = st.into_iter().next().ok_or_else(|| code::STORE_WRITE.to_string())?;
                            RangeFold { no: st.fold_no, a, b, hash, text: st.stub }
                        }
                    })
                }
            };
            let kept = merge.map_or(&chain[..], |k| &chain[k..]);
            let nos: Vec<i64> = index.iter().chain(kept).chain(&made).map(|f| f.no).collect();
            if !s.hold(session, &nos).map_err(|_| code::STORE_READ.to_string())? {
                return Err(code::UNRESOLVED.to_string());
            }
            Ok((made, index))
        });
        let (made, index) = match saved {
            Ok(x) => x,
            Err(e) => {
                if e == code::UNRESOLVED {
                    self.forget(conv);
                }
                out.error = Some(match e.as_str() {
                    code::STORE_WRITE => code::STORE_WRITE,
                    code::UNRESOLVED => code::UNRESOLVED,
                    _ if elider.store_unavailable() => code::UNAVAILABLE,
                    _ => code::STORE_READ,
                });
                return out;
            }
        };
        out.new = made.len();
        out.by_model = new.len();
        self.with_conv(conv, |s| {
            for f in made.iter().chain(&index) {
                if !s.folds.contains(f) {
                    s.folds.push(f.clone());
                }
            }
        });
        if let (Some(k), Some(ix)) = (merge, index) {
            chain.splice(..k, [ix]);
            out.merged = k;
        }
        chain.extend(made);
        let end = chain.last().map_or(start, |f| f.b);
        let texts: Vec<&str> = chain.iter().map(|f| f.text.as_str()).collect();
        let Some(turn) = fold_turn(c.format, &texts) else {
            out.error = Some(code::SHAPE);
            return out;
        };
        out.folds = chain.len();
        out.turns_folded = end - start;
        out.est_after = (head + chain.iter().map(|f| text_tokens(&f.text)).sum::<f64>() + after[end]) as u64;
        let gone: usize = info[start..end].iter().map(|t| t.m.text + t.m.image_bytes).sum();
        out.bytes_removed = gone.saturating_sub(texts.iter().map(|t| t.len() + 40).sum());
        c.turns.splice(start..end, [turn]);
        out.applied = true;
        out
    }

    /// Elide the images of old tool results (Anthropic), in place: sticky ones always, new ones in a batch of
    /// `image_batch`, or with any other batch (`piggyback`). Images whose stubs can't all be held are left as they are.
    pub fn images(&self, elider: &Elider, c: &mut Conversation, session: &str, conv: &str, piggyback: bool, out: &mut FoldOutcome) {
        if c.format != Format::Anthropic || session.is_empty() {
            return;
        }
        if elider.store_unavailable() {
            out.error = out.error.or(Some(code::UNAVAILABLE));
            return;
        }
        let protected = protected_from(c, self.cfg.keep_turns);
        // (turn, part, block, key, media, data)
        let mut found: Vec<FoundImage> = Vec::new();
        for (ti, t) in c.turns.iter().enumerate().take(protected) {
            for (pi, p) in t.parts.iter().enumerate() {
                let PartKind::ToolResult { call_id, content: Some(Value::Array(blocks)) } = &p.kind else { continue };
                if call_id.is_empty() {
                    continue;
                }
                for (bi, b) in blocks.iter().enumerate() {
                    if let Some((media, data)) = anthropic_image(b) {
                        found.push((ti, pi, bi, (format!("{IMAGE_PREFIX}{call_id}"), image_hash(media, data)), media.to_string(), data.len()));
                    }
                }
            }
        }
        if found.is_empty() {
            return;
        }
        let known = match self.load(elider, conv) {
            Ok((_, k)) => k,
            Err(e) => {
                out.error = out.error.or(Some(e)); // the request goes as the client sent it
                return;
            }
        };
        let pending: Vec<usize> = (0..found.len()).filter(|&i| !known.contains_key(&found[i].3)).collect();
        let batch = !pending.is_empty() && (pending.len() >= self.cfg.image_batch || piggyback);
        let r = elider.with_store(|s| {
            let mut have: HashMap<(String, [u8; 32]), Sticky> = found.iter().filter_map(|f| known.get(&f.3).map(|st| (f.3.clone(), st.clone()))).collect();
            if batch {
                // what another request of the conversation saved meanwhile is reused as it is
                let now = s.stickies(conv).map_err(|_| code::STORE_READ.to_string())?;
                have.extend(found.iter().filter_map(|f| now.get(&f.3).map(|st| (f.3.clone(), st.clone()))));
                let mut todo: Vec<usize> = Vec::new();
                for &i in &pending {
                    if !have.contains_key(&found[i].3) && !todo.iter().any(|&j| found[j].3 == found[i].3) {
                        todo.push(i);
                    }
                }
                let originals: Vec<String> = todo.iter().map(|&i| image_original(c, &found[i])).collect();
                let nf: Vec<NewFold> = todo
                    .iter()
                    .zip(&originals)
                    .map(|(&i, o)| NewFold { call_id: &found[i].3 .0, hash: found[i].3 .1, turn: found[i].0, original: o })
                    .collect();
                let made = s
                    .save(session, conv, &nf, |no, f| {
                        let i = todo.iter().find(|&&i| found[i].3 .1 == f.hash).copied().unwrap_or(0);
                        image_stub(no, f.turn, &found[i].4, found[i].5)
                    })
                    .map_err(|_| code::STORE_WRITE.to_string())?;
                for (&i, st) in todo.iter().zip(made) {
                    have.insert(found[i].3.clone(), st);
                }
            }
            let nos: Vec<i64> = have.values().map(|st| st.fold_no).collect();
            if !nos.is_empty() && !s.hold(session, &nos).map_err(|_| code::STORE_READ.to_string())? {
                return Err(code::UNRESOLVED.to_string());
            }
            Ok(have)
        });
        let have = match r {
            Ok(h) => h,
            Err(e) => {
                if e == code::UNRESOLVED {
                    self.forget(conv);
                }
                // any store failure here sends the client's original bytes, whatever the earlier stages changed
                out.error = out.error.or(Some(match e.as_str() {
                    code::STORE_WRITE => code::STORE_WRITE,
                    code::UNRESOLVED => code::UNRESOLVED,
                    _ if elider.store_unavailable() => code::UNAVAILABLE,
                    _ => code::STORE_READ,
                }));
                return;
            }
        };
        for (ti, pi, bi, key, _, _) in &found {
            let Some(st) = have.get(key) else { continue };
            if known.contains_key(key) {
                out.images_sticky += 1;
            } else {
                out.images_new += 1;
            }
            if let PartKind::ToolResult { content: Some(Value::Array(blocks)), .. } = &mut c.turns[*ti].parts[*pi].kind {
                let mut block = Map::new();
                block.insert("type".into(), "text".into());
                block.insert("text".into(), st.stub.clone().into());
                if let Some(cc) = blocks[*bi].get("cache_control") {
                    block.insert("cache_control".into(), cc.clone());
                }
                blocks[*bi] = Value::Object(block);
                out.applied = true;
            }
        }
        self.with_conv(conv, |s| s.images.extend(have));
    }
}

fn image_original(c: &Conversation, f: &FoundImage) -> String {
    match &c.turns[f.0].parts[f.1].kind {
        PartKind::ToolResult { content: Some(Value::Array(blocks)), .. } => match anthropic_image(&blocks[f.2]) {
            Some((m, d)) => json!({ "media_type": m, "data": d }).to_string(),
            None => String::new(),
        },
        _ => String::new(),
    }
}

/// The store's rows of a conversation, as its folds (in order) and image stubs. Rows of other kinds (phase 2's) aren't
/// these.
fn split_rows(rows: HashMap<(String, [u8; 32]), Sticky>) -> (Vec<RangeFold>, ImageStubs) {
    let mut folds = Vec::new();
    let mut images = HashMap::new();
    for ((id, hash), st) in rows {
        if let Some((a, b)) = parse_fold_call_id(&id) {
            folds.push(RangeFold { no: st.fold_no, a, b, hash, text: st.stub });
        } else if id.starts_with(IMAGE_PREFIX) {
            images.insert((id, hash), st);
        }
    }
    folds.sort_by_key(|f| (f.a, f.no));
    (folds, images)
}

/// Where a fold may end: `b` is the first turn left as it is. It must be the model's, after one of the user's side,
/// and no tool call before it may have its result at or after it.
fn boundaries(c: &Conversation, info: &[TurnInfo], start: usize, protected: usize) -> Vec<bool> {
    let n = info.len();
    let mut result_at: HashMap<&str, usize> = HashMap::new();
    for (ti, t) in c.turns.iter().enumerate() {
        for p in &t.parts {
            if let PartKind::ToolResult { call_id, .. } = &p.kind {
                result_at.entry(call_id.as_str()).or_insert(ti);
            }
        }
    }
    // reach[i]: the furthest turn holding the result of a call made at or before turn i
    let mut reach = vec![0usize; n];
    let mut far = 0usize;
    for (ti, t) in c.turns.iter().enumerate() {
        for p in &t.parts {
            if let PartKind::ToolCall { id, .. } = &p.kind {
                // a call with no result anywhere: the API took the request with it as it is, so it holds nothing open
                far = far.max(result_at.get(id.as_str()).copied().unwrap_or(ti));
            }
        }
        reach[ti] = far;
    }
    let mut ok = vec![false; n + 1];
    for b in start + 1..protected.min(n) {
        ok[b] = info[b].side == Side::Model && info[b - 1].side == Side::User && reach[b - 1] < b;
    }
    ok
}

fn now_utc() -> String {
    let s = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let (days, rem) = (s.div_euclid(86_400), s.rem_euclid(86_400));
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02} UTC", rem / 3600, rem % 3600 / 60)
}

/// The text a fold is in the request: what it covers, its summary, and how to reopen it. Made once, kept in the store
/// and reused byte for byte.
pub fn fold_text(no: i64, a: usize, b: usize, tokens: f64, summary: &str, when: &str) -> String {
    format!(
        "[bcl fold F{no}: turns {a}-{} of this conversation (about {}K tokens), folded by bcl on {when}; summary by the local model]\n{}\n[To read the original turns, call bcl_recall with id \"F{no}\" (add a query to get only the passages that match).]",
        b - 1,
        (tokens / 1000.0).round().max(1.0),
        summary.trim()
    )
}

/// The text of an index fold: what it covers, then one line per fold it merged (its id, its turns and the start of
/// its summary). Its recall gives the merged folds' texts whole; each id listed still gives its own turns.
fn index_text(no: i64, a: usize, b: usize, tokens: f64, kids: &[RangeFold], when: &str) -> String {
    let mut s = format!(
        "[bcl fold F{no}: turns {a}-{} of this conversation (about {}K tokens), folded by bcl on {when}; an index of {} earlier folds]\n",
        b - 1,
        (tokens / 1000.0).round().max(1.0),
        kids.len()
    );
    for k in kids {
        // the gist: the summary's lines after the fold's own header and its recall line, one line, short
        let gist: Vec<&str> = k.text.lines().skip(1).map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("[To read")).collect();
        s.push_str(&format!("- F{} (turns {}-{}): {}\n", k.no, k.a, k.b - 1, cut(&gist.join(" / "), 220)));
    }
    s.push_str(&format!("[To read these folds' summaries in full, call bcl_recall with id \"F{no}\"; each fold id above gives back its own original turns.]"));
    s
}

/// The stub an image becomes.
pub fn image_stub(no: i64, turn: usize, media: &str, bytes: usize) -> String {
    format!(
        "[bcl: image elided ({}, {} KB) · recall id F{no}/t{turn} with the bcl_recall tool to see it again]",
        if media.is_empty() { "image" } else { media },
        bytes.div_ceil(1024)
    )
}

/// The message all of a conversation's folds sit in, one text block each, in the request's format.
fn fold_turn(format: Format, texts: &[&str]) -> Option<crate::adapters::Turn> {
    let v = match format {
        Format::Anthropic => {
            json!({ "messages": [{ "role": "user", "content": texts.iter().map(|t| json!({ "type": "text", "text": t })).collect::<Vec<_>>() }] })
        }
        Format::OpenAiChat => {
            json!({ "messages": [{ "role": "user", "content": texts.iter().map(|t| json!({ "type": "text", "text": t })).collect::<Vec<_>>() }] })
        }
        Format::OpenAiResponses => {
            json!({ "input": [{ "type": "message", "role": "user", "content": texts.iter().map(|t| json!({ "type": "input_text", "text": t })).collect::<Vec<_>>() }] })
        }
    };
    Conversation::decode(format, &v).ok()?.turns.into_iter().next()
}

/// Where each turn of a request sits in the client's bytes: the byte range of each element of its `messages` (or
/// Responses' `input`) array in the body. A fold's original is the body's bytes from the start of its first turn to
/// the end of its last (whatever whitespace and commas the client put between them included), inside `[` and `]`.
/// None if the body isn't that shape.
pub fn raw_spans(format: Format, body: &[u8]) -> Option<Vec<(usize, usize)>> {
    let text = std::str::from_utf8(body).ok()?;
    let top: HashMap<String, &serde_json::value::RawValue> = serde_json::from_str(text).ok()?;
    let list = top.get(if format == Format::OpenAiResponses { "input" } else { "messages" })?;
    let items: Vec<&serde_json::value::RawValue> = serde_json::from_str(list.get()).ok()?;
    let base = text.as_ptr() as usize;
    let spans: Vec<(usize, usize)> = items
        .iter()
        .map(|r| {
            let s = r.get();
            let at = (s.as_ptr() as usize).wrapping_sub(base);
            (at, at + s.len())
        })
        .collect();
    // borrowed slices of the body, so each must lie inside it and be those very bytes
    spans.iter().zip(&items).all(|(&(a, b), r)| b <= text.len() && text.get(a..b) == Some(r.get())).then_some(spans)
}

/// A fold's original: the client's bytes of turns `a..b`, exactly as they were in the body, inside `[` and `]`.
fn raw_original(body: &[u8], spans: &[(usize, usize)], a: usize, b: usize) -> Option<String> {
    let bytes = body.get(spans.get(a)?.0..spans.get(b.checked_sub(1)?)?.1)?;
    let mut s = String::with_capacity(bytes.len() + 2);
    s.push('[');
    s.push_str(std::str::from_utf8(bytes).ok()?);
    s.push(']');
    Some(s)
}

/// A fold's original as the model reads it: every turn in order, every field of every block (thinking and its
/// signature, redacted thinking's data, tool calls, results, unknown blocks whole), strings as plain text so a query
/// finds their lines. Images are a marker only: their bytes come with `exact`. None if `original` isn't a fold's.
pub fn view(original: &str, first_turn: usize) -> Option<String> {
    fn render(v: &Value, out: &mut String) {
        match v {
            Value::String(s) => {
                out.push_str(s);
                out.push('\n');
            }
            Value::Array(a) => a.iter().for_each(|x| render(x, out)),
            Value::Object(o) => {
                if let Some(d) = image_data(o) {
                    out.push_str(&format!("[image, {} KB of base64: call bcl_recall with exact: true for its bytes]\n", d.len().div_ceil(1024)));
                    return;
                }
                let ty = o.get("type").and_then(Value::as_str);
                let plain = matches!(ty, Some("text" | "input_text" | "output_text"))
                    && o.get("text").is_some_and(Value::is_string)
                    && o.keys().all(|k| matches!(k.as_str(), "type" | "text" | "cache_control"));
                if plain {
                    return render(&o["text"], out);
                }
                out.push_str(&format!("[{}]\n", ty.unwrap_or("object")));
                for (k, x) in o {
                    match x {
                        _ if k == "type" => {}
                        Value::String(s) => out.push_str(&format!("{k}: {s}\n")),
                        Value::Array(_) | Value::Object(_) => {
                            out.push_str(&format!("{k}:\n"));
                            render(x, out);
                        }
                        other => out.push_str(&format!("{k}: {other}\n")),
                    }
                }
            }
            other => {
                out.push_str(&other.to_string());
                out.push('\n');
            }
        }
    }
    let turns: Vec<Value> = serde_json::from_str(original).ok()?;
    let mut out = String::new();
    for (i, t) in turns.iter().enumerate() {
        let role = t.get("role").and_then(Value::as_str).or_else(|| t.get("type").and_then(Value::as_str)).unwrap_or("item");
        out.push_str(&format!("=== turn {} · {role} ===\n", first_turn + i));
        match t {
            Value::Object(o) => {
                for (k, x) in o {
                    match (k.as_str(), x) {
                        ("role", _) => {}
                        ("content", _) => render(x, &mut out),
                        (_, Value::String(s)) => out.push_str(&format!("{k}: {s}\n")),
                        (_, Value::Array(_) | Value::Object(_)) => {
                            out.push_str(&format!("{k}:\n"));
                            render(x, &mut out);
                        }
                        (_, other) => out.push_str(&format!("{k}: {other}\n")),
                    }
                }
            }
            other => render(other, &mut out),
        }
    }
    Some(out)
}

/// A tool result's content as text: a string, or its text blocks; images and documents as short markers.
fn content_text(v: &Value, image: &mut dyn FnMut(&Value) -> String) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|b| match b.get("type").and_then(Value::as_str) {
                Some("text" | "input_text" | "output_text") => b.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                Some("image" | "image_url" | "input_image") => image(b),
                Some(t) => format!("[{t}]"),
                None => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn input_text(v: &Option<Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(), // Responses and Chat give arguments as a JSON string
        Some(v) => v.to_string(),
        None => String::new(),
    }
}

fn cut(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let mut t: String = s.chars().take(cap).collect();
    t.push('…');
    t
}

/// What the model summariser is given: the transcript with tool output and inputs shortened and thinking left out.
pub fn brief(c: &Conversation, a: usize, b: usize) -> String {
    let mut out = String::new();
    for (ti, t) in c.turns.iter().enumerate().take(b).skip(a) {
        out.push_str(&format!("--- turn {ti} ({}) ---\n", if t.role.is_empty() { "model" } else { &t.role }));
        for p in &t.parts {
            match &p.kind {
                PartKind::Text(s) => out.push_str(&cut(s, 4000)),
                PartKind::ToolCall { name, input, .. } => out.push_str(&format!("[called {name}] {}", cut(&input_text(input), 600))),
                PartKind::ToolResult { content, .. } => {
                    let body = content.as_ref().map(|v| content_text(v, &mut |_| "[image]".into())).unwrap_or_default();
                    out.push_str(&format!("[result] {}", cut(&body, 1200)));
                }
                PartKind::Opaque => continue,
            }
            out.push('\n');
        }
        if out.len() > 160_000 {
            out.push_str("[the rest of this part is left out]\n");
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hash_ignores_cache_control_and_text_block_form() {
        let a = json!({ "role": "user", "content": [{ "type": "text", "text": "hi", "cache_control": { "type": "ephemeral" } }] });
        let b = json!({ "role": "user", "content": [{ "type": "text", "text": "hi" }] });
        let c = json!({ "role": "user", "content": [{ "type": "text", "text": "ho" }] });
        assert_eq!(hash_value(&a), hash_value(&b));
        assert_ne!(hash_value(&b), hash_value(&c));
    }

    #[test]
    fn images_are_measured_apart_from_text() {
        let v = json!({ "content": [{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "A".repeat(10_000) } }, { "type": "text", "text": "x" }] });
        let m = measure(&v);
        assert_eq!((m.images, m.image_bytes), (1, 10_000));
        assert!(m.text < 200, "{m:?}");
    }

    #[test]
    fn the_date_is_civil() {
        let s = now_utc();
        assert!(s.ends_with(" UTC") && s.len() == 20 && s.starts_with("20"), "{s}");
    }

    #[test]
    fn a_summariser_must_be_on_loopback() {
        assert!(Target::parse(&json!({ "url": "http://127.0.0.1:4000/v1/chat/completions", "model": "m" })).is_ok());
        assert!(Target::parse(&json!({ "url": "http://localhost:4000/v1/chat/completions", "model": "m" })).is_ok());
        assert!(Target::parse(&json!({ "url": "http://[::1]:4000/v1/chat/completions", "model": "m" })).is_ok());
        assert!(Target::parse(&json!({ "url": "http://100.78.76.2:8301/v1/chat/completions", "model": "m" })).is_err());
        assert!(Target::parse(&json!({ "url": "https://api.anthropic.com/v1/messages", "model": "m" })).is_err());
        assert!(Target::parse(&json!({ "url": "http://127.0.0.1:4000/x" })).is_err(), "a model is needed");
    }

    #[test]
    fn targets_by_route_and_the_single_form() {
        let one = Targets::parse(&json!({ "url": "http://127.0.0.1:1/v1/chat/completions", "model": "one" })).unwrap();
        assert_eq!(one.for_family("anthropic").unwrap().model, "one");
        assert_eq!(one.for_family("openai").unwrap().model, "one", "the old form serves every family");
        let two = Targets::parse(&json!({
            "anthropic": { "url": "http://127.0.0.1:1/v1/chat/completions", "model": "haiku" },
            "chatgpt": { "url": "http://127.0.0.1:2/v1/chat/completions", "model": "luna" }
        }))
        .unwrap();
        assert_eq!(two.for_family("anthropic").unwrap().model, "haiku");
        assert_eq!(two.for_family("openai").unwrap().model, "luna", "chatgpt is the openai family");
        let only = Targets::parse(&json!({ "anthropic": { "url": "http://127.0.0.1:1/x", "model": "haiku" }, "openai": null })).unwrap();
        assert!(only.for_family("openai").is_none(), "a null one is none, and no other family stands in for it");
        assert!(only.any());
        assert!(!Targets::parse(&json!({ "anthropic": null })).unwrap().any());
        assert!(Targets::parse(&json!({ "cursor": { "url": "http://127.0.0.1:1/x", "model": "m" }, "anthropic": null })).is_err());
        assert!(Targets::parse(&json!({ "anthropic": { "url": "https://x.example/y", "model": "m" } })).is_err(), "each must be loopback");
        assert_eq!(family(Format::OpenAiChat), "openai");
        assert_eq!(family(Format::Anthropic), "anthropic");
    }
}
