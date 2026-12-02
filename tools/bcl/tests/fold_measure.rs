//! Phase 3 measured on the phase-2 replay (a synthetic session shaped like G.A.R.T.H.'s logged traffic), and the
//! recall eval: facts planted across a long session (the operator's words, the model's decisions, lines deep in tool
//! output, at every age) must each be in the request, in a fold's summary, or found with bcl_recall from an id the
//! request names. A fact in none of them is lost, and a loss fails the eval.
//!
//! `cargo test --release --test fold_measure -- --ignored --nocapture`

mod common;

use bcl::adapters::{Conversation, Format};
use bcl::elide::{ElideCfg, Elider};
use bcl::fold::{rewrite, FoldCfg, Folder};
use bcl::recall;
use bcl::session::conversation_key;
use common::{Fmt, Rng, Synth};
use serde_json::{json, Value};

/// Text at 3 bytes a token, a screenshot 1,600 tokens whatever its size (as phase 2's simulation).
fn tokens(v: &Value) -> f64 {
    let s = v.to_string();
    let images = s.matches("\"type\":\"image\"").count();
    (s.len() - images * "iVBORw0KGgo".len() * 12_000) as f64 / 3.0 + images as f64 * 1600.0
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Mode {
    Plain,
    Elide,
    Fold,
}

struct Engine {
    e: Elider,
    /// boxed: the fake model is attached to its address
    f: Box<Folder>,
    mode: Mode,
}

impl Engine {
    /// With a stand-in for the local model (common::fake_summary), which writes every summary asked for before the
    /// next request: the best case for timing; its summaries are about as long as the real prompt allows.
    fn new(mode: Mode, ecfg: ElideCfg, fcfg: FoldCfg, name: &str) -> Engine {
        let f = Box::new(Folder::new(fcfg));
        common::attach_model(&f);
        Engine { e: Elider::new(ecfg, Some(common::tmp_db(name)), 1 << 33), f, mode }
    }

    /// One request: what goes upstream, its token count, whether it added a batch; calibrated as the proxy does.
    fn send(&self, body: &Value, session: &str) -> (Value, f64, bool) {
        if self.mode == Mode::Plain {
            return (body.clone(), body["messages"].as_array().unwrap().iter().map(tokens).sum::<f64>() + 3000.0, false);
        }
        let bytes = serde_json::to_vec(body).unwrap();
        let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
        let conv = conversation_key(Some(session), &c);
        let (out, fold, m) = if self.mode == Mode::Fold {
            rewrite(&self.e, &self.f, &mut c, session, &conv, &bytes)
        } else {
            (self.e.apply(&mut c, session, &conv, bytes.len()), Default::default(), None)
        };
        common::pump(&self.f);
        let out = out.expect("no fail-open in the replay");
        assert!(fold.error.is_none(), "{fold:?}");
        let sent: Value = out.body.as_ref().map_or_else(|| body.clone(), |b| serde_json::from_slice(b).unwrap());
        let t = sent["messages"].as_array().unwrap().iter().map(tokens).sum::<f64>() + 3000.0; // + system and tools
        self.e.calibrate(&conv, out.bytes_after as u64, t as u64);
        if let Some(m) = m {
            self.f.calibrate(&conv, m, t as u64);
        }
        (sent, t, out.new > 0 || fold.new > 0 || fold.images_new > 0)
    }
}

/// The replay: one request per exchange, the operator speaking now and then, 3% screenshots (phase 2's shape).
#[test]
#[ignore]
fn tokens_on_a_long_session() {
    let n = 1500usize;
    let modes = [Mode::Plain, Mode::Elide, Mode::Fold];
    let engines: Vec<Engine> = modes.iter().map(|&m| Engine::new(m, ElideCfg::default(), FoldCfg::default(), "measure")).collect();
    let mut s = Synth::new(Fmt::Anthropic, 2026);
    s.image_chance = 0.03;
    let mut prev: Vec<Vec<Value>> = vec![vec![]; 3];
    let (mut read, mut total, mut rebuilt, mut batches, mut biggest, mut bytes) = ([0f64; 3], [0f64; 3], [0f64; 3], [0usize; 3], [0f64; 3], [0f64; 3]);
    let mut rows = vec![];
    for k in 1..=n {
        s.exchange();
        if k.is_multiple_of(25) {
            s.user_says("next thing, please");
        }
        let body = s.body();
        let mut row = format!("exchange {k:>4}:");
        for (i, en) in engines.iter().enumerate() {
            let (sent, t, batch) = en.send(&body, "general");
            let ms = sent["messages"].as_array().unwrap().clone();
            // the prompt cache reads the prefix identical to the last request's (minus its newest turn, which had the marker)
            let same = prev[i].iter().zip(&ms).take(prev[i].len().saturating_sub(1)).take_while(|(a, b)| a == b).count();
            let r = ms[..same].iter().map(tokens).sum::<f64>() + 3000.0;
            read[i] += r;
            total[i] += t;
            bytes[i] += serde_json::to_vec(&sent).unwrap().len() as f64;
            if batch {
                batches[i] += 1;
                rebuilt[i] += t - r;
            }
            biggest[i] = biggest[i].max(t);
            row.push_str(&format!(" {:>9.0}", t));
            prev[i] = ms;
        }
        if k.is_multiple_of(100) {
            rows.push(row);
        }
    }
    println!("tokens per request:      no bcl | phase 2 | phases 2+3");
    rows.iter().for_each(|r| println!("{r}"));
    for (i, m) in modes.iter().enumerate() {
        println!(
            "{m:?}: largest request {:.0} tokens; {:.0} M tokens sent over {n} requests; cache-read share {:.3}; {} batches rebuilding {:.2} M; {:.0} MB of bodies (mean {:.2} MB)",
            biggest[i],
            total[i] / 1e6,
            read[i] / total[i],
            batches[i],
            rebuilt[i] / 1e6,
            bytes[i] / 1e6,
            bytes[i] / 1e6 / n as f64
        );
    }
}

/// bcl's own time on a 3 MB Claude Code request (phase 2's overhead case): phases 2 and 3 together, first and in the
/// sticky steady state.
#[test]
#[ignore]
fn overhead_3mb() {
    let mut s = Synth::new(Fmt::Anthropic, 2026);
    s.image_chance = 0.03;
    while serde_json::to_vec(&s.body()).unwrap().len() < 3_000_000 {
        s.exchange();
    }
    let en = Engine::new(Mode::Fold, ElideCfg::default(), FoldCfg::default(), "overhead");
    let body = s.body();
    let bytes = serde_json::to_vec(&body).unwrap();
    let time = |n: usize| {
        let mut v: Vec<f64> = (0..n)
            .map(|_| {
                let t = std::time::Instant::now();
                let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
                let conv = conversation_key(Some("general"), &c);
                let (out, _, _) = rewrite(&en.e, &en.f, &mut c, "general", &conv, &bytes);
                assert!(out.is_ok());
                t.elapsed().as_secs_f64() * 1e3
            })
            .collect();
        v.sort_by(f64::total_cmp);
        (v[v.len() / 2], v[v.len() * 95 / 100])
    };
    // the first sight of it asks the model for its chunks' summaries (written at once here); the second folds
    let _ = en.send(&body, "general");
    let t = std::time::Instant::now();
    let (sent, tokens, _) = en.send(&body, "general");
    let first = t.elapsed().as_secs_f64() * 1e3;
    let (p50, p95) = time(60);
    println!(
        "{:.2} MB, {} turns -> {:.2} MB, {tokens:.0} tokens: first request (folds and images saved) {first:.1} ms; sticky p50 {p50:.1} ms, p95 {p95:.1} ms",
        bytes.len() as f64 / 1e6,
        body["messages"].as_array().unwrap().len(),
        serde_json::to_vec(&sent).unwrap().len() as f64 / 1e6
    );
}

/// One logged request's shape: no content (bcl never logs any), only sizes and counts.
#[derive(Debug, Clone, Copy)]
struct Shape {
    turns: usize,
    bytes: usize,
    /// the API's usage: all input tokens, and those read from the cache
    real: f64,
    real_read: f64,
    /// phase 2's counts on the client's request: tool results, and the large ones (over 2 KB) before the last exchanges
    results: Option<usize>,
    eligible: Option<usize>,
}

/// What a replay of recorded shapes found for one conversation.
#[derive(Debug, Default)]
struct ShapeResult {
    requests: usize,
    /// the conversation restarted (fewer turns than before: a compaction, a new process): the synthetic one too
    restarts: usize,
    real_largest: f64,
    real_total: f64,
    /// the API's cache reads, of all the input it reports
    real_read: f64,
    elide_largest: f64,
    elide_total: f64,
    elide_read: f64,
    elide_batches: usize,
    fold_largest: f64,
    fold_total: f64,
    fold_read: f64,
    /// requests that made new folds or image stubs (each a cache rebuild from its first change)
    fold_batches: usize,
    folds_made: usize,
    folds_merged: usize,
    images_elided: usize,
    /// the synthetic shape: screenshots placed, tool results, large ones
    images: usize,
    tool_results: usize,
    large_results: usize,
    /// the largest request's estimated screenshot share of its tokens
    image_share: f64,
    fail_open: usize,
    /// recall checks at the end of each stretch: facts planted in tool output, and where they were found
    facts: usize,
    facts_in_request: usize,
    facts_recalled: usize,
    facts_lost: usize,
    recall_calls: usize,
    /// every fold id the last request names, recalled exactly: a JSON array of the turns (index folds: their text)
    exact_checked: usize,
    exact_bad: usize,
}

/// Screenshot bytes and tokens in the synthetic session (Synth's image block, base64), as `tokens` counts them.
const SYNTH_IMAGE_BYTES: f64 = 132_000.0;
const IMAGE_TOKENS: f64 = 1600.0;

/// Reads a bcl log's Anthropic requests (status 200, with usage), by conversation, in the order first seen.
fn read_shapes(log: &str) -> (Vec<String>, std::collections::HashMap<String, Vec<Shape>>) {
    let mut order: Vec<String> = Vec::new();
    let mut by_conv: std::collections::HashMap<String, Vec<Shape>> = Default::default();
    for line in log.lines() {
        let Ok(l) = serde_json::from_str::<Value>(line) else { continue };
        if l["format"] != "anthropic" || l["status"] != 200 || l.get("kind").is_some() {
            continue;
        }
        let (Some(conv), Some(turns), Some(bytes)) = (l["conv"].as_str(), l["turns"].as_u64(), l["req_bytes"].as_u64()) else { continue };
        let u = &l["usage"];
        let real = ["input_tokens", "cache_read_tokens", "cache_creation_tokens"].iter().filter_map(|k| u[*k].as_u64()).sum::<u64>() as f64;
        if real <= 0.0 {
            continue;
        }
        let e = &l["elide"];
        let shape = Shape {
            turns: turns as usize,
            bytes: bytes as usize,
            real,
            real_read: u["cache_read_tokens"].as_u64().unwrap_or(0) as f64,
            results: e["results"].as_u64().map(|v| v as usize),
            eligible: e["eligible"].as_u64().map(|v| v as usize),
        };
        if !by_conv.contains_key(conv) {
            order.push(conv.to_string());
        }
        by_conv.entry(conv.to_string()).or_default().push(shape);
    }
    (order, by_conv)
}

/// The share of a request's tokens the prompt cache reads: the messages identical to the last request's (less its
/// newest turn, which carried the marker), plus the system prompt and tools, as `tokens` counts them.
fn read_share(prev: &[Value], now: &[Value]) -> f64 {
    let same = prev.iter().zip(now).take(prev.len().saturating_sub(1)).take_while(|(a, b)| a == b).count();
    let all = now.iter().map(tokens).sum::<f64>() + 3000.0;
    (now[..same].iter().map(tokens).sum::<f64>() + 3000.0) / all
}

/// A fact planted in a tool output during a replay: its value and the query a model would use.
struct Planted {
    value: String,
    cue: String,
}

/// Where each planted fact is from the last request of a stretch: in it, or found with bcl_recall from an id it names
/// (tried in order); and every id it names recalled with `exact` (a fold of turns must give a JSON array of turns).
fn recall_checks(en: &Engine, sent: &Value, session: &str, facts: &[Planted], r: &mut ShapeResult) {
    let text = sent.to_string();
    let ids = ids_in(&en.e, &text, session);
    for f in facts {
        r.facts += 1;
        if text.contains(&f.value) {
            r.facts_in_request += 1;
            continue;
        }
        let mut found = false;
        for id in &ids {
            r.recall_calls += 1;
            let (got, err) = recall::recall(&en.e, session, &json!({ "id": id, "query": f.cue }));
            if !err && got.contains(&f.value) {
                found = true;
                break;
            }
        }
        if found {
            r.facts_recalled += 1;
        } else {
            r.facts_lost += 1;
        }
    }
    for id in ids.iter().filter(|i| !i.contains('/')) {
        r.exact_checked += 1;
        let mut whole = String::new();
        let mut ok = true;
        for page in 1.. {
            let (got, err) = recall::recall(&en.e, session, &json!({ "id": id, "exact": true, "page": page }));
            if err {
                ok = page > 1;
                break;
            }
            let (head, rest) = got.split_once('\n').unwrap_or((&got, ""));
            let more = head.split(" of ").nth(1).and_then(|s| s.trim_end_matches(']').parse::<usize>().ok()).is_some_and(|of| page < of);
            whole.push_str(if more { rest.rsplit_once("\n[more: call bcl_recall").map_or(rest, |x| x.0) } else { rest });
            if !more {
                break;
            }
        }
        let is_index = whole.starts_with("[bcl fold F");
        if !ok || !(is_index || serde_json::from_str::<Vec<Value>>(&whole).is_ok_and(|t| !t.is_empty() && t.iter().all(|x| x.get("role").is_some()))) {
            r.exact_bad += 1;
        }
    }
}

/// The phase-2 replay driven by recorded request shapes. For each conversation in a bcl log (`requests.jsonl`, whose
/// lines carry no content, by design) with at least `min_requests` requests, a synthetic Claude Code conversation is
/// grown, request by request, to each logged request's shape, and goes through phase 2 alone and phases 2+3 (with the
/// stand-in model):
/// - its turn count and body size, as logged;
/// - its tool results: as many as phase 2 counted, the share over 2 KB as it counted (`elide.eligible` of the results
///   before the last exchanges), the rest small; the bytes not in the exchanges' own text go to the large ones;
/// - its screenshots, estimated: what the logged bytes have over the conversation's text bytes a token (its tenth
///   percentile of bytes per real token, between 2.5 and 4.5) is counted as screenshots of 132 KB and 1,600 tokens.
///
/// The "no bcl" figures are the API's usage from the log; the others are the real tokens scaled by the bytes bcl would
/// send of the client's. The cache-read share is modelled (the prefix identical to the last request's). A fact is
/// planted in a tool output every 20 exchanges and looked for at the end of each stretch (before a restart, and at
/// the end). What is real: the number and order of requests, turn counts, body sizes, result counts, usage. What
/// isn't: the content, the screenshot count (estimated), and the summaries (the stand-in's).
fn replay_shapes(log: &str, min_requests: usize, ecfg: ElideCfg, fcfg: FoldCfg) -> Vec<(String, ShapeResult)> {
    let (order, by_conv) = read_shapes(log);
    let mut out = Vec::new();
    for (ci, conv) in order.iter().enumerate() {
        let reqs = &by_conv[conv];
        if reqs.len() < min_requests {
            continue;
        }
        let mut bpts: Vec<f64> = reqs.iter().map(|q| q.bytes as f64 / q.real).collect();
        bpts.sort_by(f64::total_cmp);
        let text_bpt = bpts[bpts.len() / 10].clamp(2.5, 4.5);
        let name = format!("shape-{ci}");
        let (elide, fold) = (Engine::new(Mode::Elide, ecfg.clone(), fcfg.clone(), &name), Engine::new(Mode::Fold, ecfg.clone(), fcfg.clone(), &name));
        let mut r = ShapeResult::default();
        let mut rng = Rng(31 + ci as u64);
        let mut s = Synth::new(Fmt::Anthropic, 7 + ci as u64);
        let mut session = format!("{name}-0");
        let (mut prev_e, mut prev_f): (Vec<Value>, Vec<Value>) = (vec![], vec![]);
        let mut last_sent = Value::Null;
        let mut facts: Vec<Planted> = vec![];
        let (mut images, mut large_acc, mut exchanges) = (0usize, 0f64, 0usize);
        for &q in reqs {
            if q.turns < s.items.len() {
                // the stretch ends: its recall checks, then a new synthetic conversation under a new key
                if !last_sent.is_null() {
                    recall_checks(&fold, &last_sent, &session, &facts, &mut r);
                }
                r.restarts += 1;
                s = Synth::new(Fmt::Anthropic, 7 + ci as u64 + r.restarts as u64 * 1000);
                session = format!("{name}-{}", r.restarts);
                (prev_e, prev_f, last_sent, facts, images) = (vec![], vec![], Value::Null, vec![], 0);
            }
            // this request's shape: screenshots (estimated), the share of large results (as phase 2 counted)
            let want_images = ((q.bytes as f64 - text_bpt * q.real) / (SYNTH_IMAGE_BYTES - text_bpt * IMAGE_TOKENS)).max(0.0).round() as usize;
            let large_share = match (q.results, q.eligible) {
                (Some(res), Some(el)) if res > fcfg.keep_turns => (el as f64 / (res - fcfg.keep_turns) as f64).clamp(0.0, 1.0),
                _ => 0.3,
            };
            let mut have = s.bytes().len();
            while s.items.len() + 1 < q.turns {
                let left = (q.turns - s.items.len()) / 2;
                large_acc += large_share;
                let large = large_acc >= 1.0;
                if large {
                    large_acc -= 1.0;
                }
                let image = images < want_images;
                let budget = q.bytes.saturating_sub(have) as f64 - (want_images.saturating_sub(images)) as f64 * SYNTH_IMAGE_BYTES;
                let each = (budget / left.max(1) as f64 - 1500.0).max(0.0);
                // a large result takes what the text needs, over 2 KB; a small one stays under it
                let p = large_share.max(0.05);
                let size = if large { ((each - (1.0 - p) * 1_000.0) / p).max(2_200.0) as usize } else { rng.range(150, 1_900).min((each as usize).max(150)) };
                s.exchange_with(size, image);
                exchanges += 1;
                r.tool_results += 1;
                if large {
                    r.large_results += 1;
                }
                if image {
                    images += 1;
                    r.images += 1;
                }
                if exchanges.is_multiple_of(20) {
                    let v = format!("RC-{ci}-{}-{}", exchanges, rng.range(1000, 9999));
                    let at = s.items.len() - 1;
                    let line = format!("\nreplay check {exchanges}: {v}\n");
                    match &mut s.items[at]["content"][0]["content"] {
                        Value::String(t) => t.push_str(&line),
                        Value::Array(b) => {
                            let i = b.iter().position(|x| x["type"] == "text").unwrap();
                            let t = b[i]["text"].as_str().unwrap().to_string();
                            b[i]["text"] = json!(format!("{t}{line}"));
                        }
                        _ => unreachable!(),
                    }
                    facts.push(Planted { value: v, cue: format!("replay check {exchanges}") });
                }
                have = s.bytes().len();
            }
            if s.items.len() < q.turns {
                s.user_says("and the next thing");
            }
            let body = s.body();
            let client_bytes = serde_json::to_vec(&body).unwrap();
            let client = client_bytes.len() as f64;
            let bpt = (q.bytes as f64 / q.real).clamp(1.0, 12.0); // the conversation's real bytes a token
            r.requests += 1;
            r.real_largest = r.real_largest.max(q.real);
            if q.real >= r.real_largest {
                r.image_share = (want_images as f64 * IMAGE_TOKENS / q.real).min(1.0);
            }
            r.real_total += q.real;
            r.real_read += q.real_read;
            for en in [&elide, &fold] {
                let mut c = Conversation::decode_bytes(Format::Anthropic, &client_bytes).unwrap();
                let key = conversation_key(Some(&session), &c);
                let (res, f, m) = if en.mode == Mode::Fold {
                    rewrite(&en.e, &en.f, &mut c, &session, &key, &client_bytes)
                } else {
                    (en.e.apply(&mut c, &session, &key, client_bytes.len()), Default::default(), None)
                };
                common::pump(&en.f);
                let (sent_len, sent, batch) = match res {
                    Ok(o) => {
                        let batch = o.new > 0 || f.new > 0 || f.images_new > 0;
                        let sent = o.body.as_ref().map_or_else(|| body.clone(), |b| serde_json::from_slice(b).unwrap());
                        (o.body.as_ref().map_or(client, |b| b.len() as f64), sent, batch)
                    }
                    Err(_) => {
                        r.fail_open += 1;
                        (client, body.clone(), false)
                    }
                };
                // the request's real tokens, scaled by what bcl would send of the client's bytes
                let t = q.real * sent_len / client.max(1.0);
                en.e.calibrate(&key, sent_len as u64, (sent_len / bpt) as u64);
                if let Some(m) = m {
                    en.f.calibrate(&key, m, (sent_len / bpt) as u64);
                }
                let ms = sent["messages"].as_array().unwrap().clone();
                if en.mode == Mode::Fold {
                    r.fold_read += t * read_share(&prev_f, &ms);
                    r.fold_largest = r.fold_largest.max(t);
                    r.fold_total += t;
                    r.fold_batches += batch as usize;
                    r.folds_made += f.new;
                    r.folds_merged += f.merged;
                    r.images_elided += f.images_new;
                    prev_f = ms;
                    last_sent = sent;
                } else {
                    r.elide_read += t * read_share(&prev_e, &ms);
                    r.elide_largest = r.elide_largest.max(t);
                    r.elide_total += t;
                    r.elide_batches += batch as usize;
                    prev_e = ms;
                }
            }
        }
        if !last_sent.is_null() {
            recall_checks(&fold, &last_sent, &session, &facts, &mut r);
        }
        out.push((conv.clone(), r));
    }
    out
}

/// The replay on a recorded log: `BCL_REPLAY_LOG=path/to/requests.jsonl cargo test --release --test fold_measure --
/// --ignored recorded --nocapture`. Prints the log's eligible requests, then one block per conversation with at least
/// 50 requests; the conversation keys are bcl's own hashes, never content. Bodies are synthesised to the recorded
/// shapes (see `replay_shapes`): no recorded content is replayed, as none is logged.
#[test]
#[ignore]
fn recorded_shapes() {
    let Ok(path) = std::env::var("BCL_REPLAY_LOG") else {
        panic!("set BCL_REPLAY_LOG to a bcl requests.jsonl");
    };
    let log = std::fs::read_to_string(&path).expect("the log");
    let (order, by_conv) = read_shapes(&log);
    let n: usize = by_conv.values().map(Vec::len).sum();
    let over = order.iter().filter(|c| by_conv[*c].len() >= 50).count();
    println!("{n} eligible requests (Anthropic, 200, with usage) in {} conversations; {over} with 50 or more", order.len());
    let pct = |a: f64, b: f64| if b > 0.0 { 100.0 * a / b } else { 0.0 };
    for (conv, r) in replay_shapes(&log, 50, ElideCfg::default(), FoldCfg::default()) {
        println!("== {conv}: {} requests, {} restarts", r.requests, r.restarts);
        println!(
            "   shape (synthesised): {} tool results, {} over 2 KB, {} screenshots (estimated; {:.0}% of the largest request's tokens)",
            r.tool_results,
            r.large_results,
            r.images,
            100.0 * r.image_share
        );
        println!(
            "   largest request: real {:.0}K / phase 2 {:.0}K / phases 2+3 {:.0}K tokens",
            r.real_largest / 1e3,
            r.elide_largest / 1e3,
            r.fold_largest / 1e3
        );
        println!(
            "   input tokens: real {:.2}M / phase 2 {:.2}M / phases 2+3 {:.2}M ({:.0}% less than real, {:.0}% less than phase 2)",
            r.real_total / 1e6,
            r.elide_total / 1e6,
            r.fold_total / 1e6,
            100.0 - pct(r.fold_total, r.real_total),
            100.0 - pct(r.fold_total, r.elide_total)
        );
        println!(
            "   cache-read share: real (logged) {:.3} / phase 2 (modelled) {:.3} / phases 2+3 (modelled) {:.3}",
            r.real_read / r.real_total,
            r.elide_read / r.elide_total.max(1.0),
            r.fold_read / r.fold_total.max(1.0)
        );
        println!(
            "   batches: phase 2 {} / phases 2+3 {} (folds made {}, merged into index folds {}, images elided {}); fail-opens {}",
            r.elide_batches, r.fold_batches, r.folds_made, r.folds_merged, r.images_elided, r.fail_open
        );
        println!(
            "   recall checks: {} facts, {} in the request, {} found with bcl_recall ({} calls), {} lost; exact recall of {} ids, {} bad",
            r.facts, r.facts_in_request, r.facts_recalled, r.recall_calls, r.facts_lost, r.exact_checked, r.exact_bad
        );
    }
}

/// The shape replay itself works, on a made-up log (not a measurement): a conversation logged growing to 241 turns
/// with small results, then restarting, is replayed with small limits and held well under its real size by folding;
/// its facts are all found, and every id it names recalls exactly.
#[test]
fn the_shape_replay_runs_on_a_log() {
    let mut log = String::new();
    let mut push = |turns: usize, bytes: usize| {
        let real = bytes / 3;
        let results = turns / 2;
        log.push_str(
            &json!({ "ts": "t", "format": "anthropic", "status": 200, "conv": "general/abc", "turns": turns, "req_bytes": bytes,
                "usage": { "input_tokens": 3, "cache_read_tokens": real - 3 }, "elide": { "results": results, "eligible": results.saturating_sub(4) / 10 } })
            .to_string(),
        );
        log.push('\n');
    };
    // mostly small tool results (under phase 2's 2 KB), so only folding can hold it
    for k in 1..=120 {
        push(2 * k + 1, 2_600 * k);
    }
    for k in 1..=10 {
        push(2 * k + 1, 2_600 * k); // a restart
    }
    log.push_str("{\"kind\":\"control\"}\nnot json\n");
    let ecfg = ElideCfg { soft_limit_tokens: 20_000, keep_turns: 4, batch_tokens: 2_000, ..ElideCfg::default() };
    let got = replay_shapes(&log, 50, ecfg, small_fold());
    assert_eq!(got.len(), 1);
    let r = &got[0].1;
    assert_eq!((r.requests, r.restarts, r.fail_open), (130, 1, 0), "{r:?}");
    assert!(r.real_largest > 100_000.0);
    assert!(r.fold_largest < 0.5 * r.real_largest, "{r:?}");
    assert!(r.fold_total < r.elide_total && r.elide_total <= r.real_total * 1.01, "{r:?}");
    assert!(r.fold_batches > 0 && r.folds_made > 0, "{r:?}");
    assert!(r.large_results > 0 && r.large_results < r.tool_results, "{r:?}");
    assert_eq!(r.images, 0, "3 bytes a token: no screenshots estimated");
    assert!(r.facts >= 6 && r.facts_lost == 0 && r.facts_recalled > 0, "{r:?}");
    assert!(r.exact_checked > 0 && r.exact_bad == 0, "{r:?}");
    let share = r.fold_read / r.fold_total;
    assert!(share > 0.5 && share <= 1.0, "{share}");
}

/// A fact planted in the session: what it is, how a model would ask for it, and when.
struct Fact {
    value: String,
    cue: String,
    at: usize,
    kind: &'static str,
}

fn code(rng: &mut Rng, prefix: &str) -> String {
    format!("{prefix}{}-{}", rng.range(1000, 9999), ["QX", "ZT", "MB", "KR", "WD"][rng.range(0, 4)])
}

/// Plants a fact every few exchanges: in the operator's words, in the model's text, or as one line deep in a tool's
/// output. Returns the facts and the last request.
fn session_with_facts(n: usize, every: usize) -> (Synth, Vec<Fact>) {
    let mut s = Synth::new(Fmt::Anthropic, 77);
    s.image_chance = 0.03;
    let mut rng = Rng(99);
    let mut facts = vec![];
    for k in 1..=n {
        s.exchange();
        if k % every != 0 {
            continue;
        }
        let j = facts.len();
        match j % 3 {
            0 => {
                let v = code(&mut rng, "LK");
                s.user_says(&format!("Note for later: the locker code for job {j} is {v}."));
                facts.push(Fact { value: v, cue: format!("locker code job {j}"), at: k, kind: "operator" });
            }
            1 => {
                let v = format!("{}", rng.range(180, 260));
                // the model's text in its last turn
                let a = s.items.len() - 2;
                s.items[a]["content"][1]["text"] = json!(format!("Decided: the bed temperature for job {j} stays at {v} C."));
                facts.push(Fact { value: format!("job {j} stays at {v} C"), cue: format!("bed temperature job {j}"), at: k, kind: "model" });
            }
            _ => {
                let v = code(&mut rng, "SN");
                // a line in the middle of the last tool output
                let r = s.items.len() - 1;
                let block = &mut s.items[r]["content"][0]["content"];
                let line = format!("\nserial number of unit {j}: {v}\n");
                match block {
                    Value::String(t) => {
                        let at = t.len() / 2;
                        let at = (0..=at).rev().find(|i| t.is_char_boundary(*i)).unwrap();
                        t.insert_str(at, &line);
                    }
                    Value::Array(b) => {
                        let i = b.iter().position(|x| x["type"] == "text").unwrap();
                        let t = b[i]["text"].as_str().unwrap().to_string();
                        b[i]["text"] = json!(format!("{}{line}{}", &t[..t.len() / 2], &t[t.len() / 2..]));
                    }
                    _ => unreachable!(),
                }
                facts.push(Fact { value: v, cue: format!("serial number unit {j}"), at: k, kind: "tool output" });
            }
        }
    }
    (s, facts)
}

/// Every recall id a request names, in order, with index folds opened to their children (as a model would).
fn ids_in(e: &Elider, text: &str, session: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    // the ids a model sees: in each note's "call bcl_recall with id ..." and in an index fold's list of its folds
    let take = |t: &str, ids: &mut Vec<String>| {
        let quoted = t
            .split("bcl_recall with id \\\"")
            .skip(1)
            .chain(t.split("bcl_recall with id \"").skip(1))
            .map(|p| p.split(['\\', '"']).next().unwrap().to_string());
        let listed = t.split("- F").skip(1).filter(|p| p.split(' ').nth(1) == Some("(turns")).map(|p| format!("F{}", p.split(' ').next().unwrap()));
        for id in quoted.chain(listed) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    };
    take(text, &mut ids);
    let mut i = 0;
    while i < ids.len() {
        // an index fold's own recall gives its folds' texts, page by page
        for page in 1.. {
            let (got, err) = recall::recall(e, session, &json!({ "id": ids[i], "page": page }));
            if err || !got.contains("an index of") {
                break;
            }
            take(&got, &mut ids);
            if !got.contains("[more: ") {
                break;
            }
        }
        i += 1;
    }
    ids
}

/// Where each fact is at the end: (in the request as it is, in a fold's summary, found by recall, lost), by age.
fn eval(n: usize, every: usize, ecfg: ElideCfg, fcfg: FoldCfg, name: &str) -> (Vec<[usize; 4]>, usize, usize, f64) {
    let (mut s, facts) = session_with_facts(n, every);
    let en = Engine::new(Mode::Fold, ecfg, fcfg, name);
    // the session as it grew, so folds come as they would
    let mut last = Value::Null;
    let mut s2 = Synth::new(Fmt::Anthropic, 0);
    s2.items = vec![];
    let all = s.items.clone();
    for k in 1..=all.len() {
        if all[k - 1]["role"] != "user" || (k < all.len() && all[k]["role"] == "user") {
            continue; // one request per exchange, when the user's side is done
        }
        s2.items = all[..k].to_vec();
        last = en.send(&s2.body(), "general").0;
    }
    s.items = all;
    let (sent, t, _) = en.send(&s.body(), "general");
    let _ = last;
    let text = sent.to_string();
    let folds: String =
        sent["messages"][1]["content"].as_array().map(|a| a.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default();
    let ids = ids_in(&en.e, &text, "general");
    let mut by_age = vec![[0usize; 4]; 3];
    let mut calls = 0usize;
    for f in &facts {
        let age = ((n - f.at) * 3 / n).min(2); // 0: the newest third, 2: the oldest
        let place = if folds.contains(&f.value) {
            1
        } else if text.contains(&f.value) {
            0
        } else {
            let mut found = false;
            for id in &ids {
                calls += 1;
                let (got, err) = recall::recall(&en.e, "general", &json!({ "id": id, "query": f.cue }));
                if !err && got.contains(&f.value) {
                    found = true;
                    break;
                }
            }
            if found {
                2
            } else {
                eprintln!("lost: {} ({}, exchange {})", f.value, f.kind, f.at);
                if std::env::var("BCL_DEBUG_EVAL").is_ok() {
                    for no in 1..5000 {
                        let (got, err) = recall::recall(&en.e, "general", &json!({ "id": format!("F{no}"), "query": f.cue }));
                        let mut whole = String::new();
                        for page in 1..40 {
                            let (p, e2) = recall::recall(&en.e, "general", &json!({ "id": format!("F{no}"), "page": page }));
                            if e2 {
                                break;
                            }
                            whole.push_str(&p);
                        }
                        if !err && whole.contains(&f.value) {
                            let at = whole.find(&f.value).unwrap();
                            eprintln!(
                                "  in F{no} (named: {}); query finds it: {}; around: {}\n  query answer starts: {}",
                                ids.contains(&format!("F{no}")),
                                got.contains(&f.value),
                                &whole[at.saturating_sub(200)..(at + 100).min(whole.len())],
                                &got[..got.len().min(400)]
                            );
                        }
                    }
                }
                3
            }
        };
        by_age[age][place] += 1;
    }
    (by_age, ids.len(), calls, t)
}

fn small_fold() -> FoldCfg {
    FoldCfg { soft_limit_tokens: 30_000, chunk_tokens: 6_000, keep_turns: 4, summary_chars: 1_500, ..FoldCfg::default() }
}

/// The eval at a size CI can run: no fact is ever lost.
#[test]
fn recall_eval_small() {
    let ecfg = ElideCfg { soft_limit_tokens: 20_000, keep_turns: 4, batch_tokens: 2_000, ..ElideCfg::default() };
    let (by_age, _, _, _) = eval(240, 6, ecfg, small_fold(), "eval-small");
    let lost: usize = by_age.iter().map(|r| r[3]).sum();
    let all: usize = by_age.iter().map(|r| r.iter().sum::<usize>()).sum();
    assert_eq!(lost, 0, "{by_age:?}");
    assert!(all >= 30);
    assert!(by_age[2][2] + by_age[2][1] > 0, "the oldest facts were folded away and still found: {by_age:?}");
}

/// The eval at G.A.R.T.H.'s scale, with the default settings: prints where each age's facts ended up.
#[test]
#[ignore]
fn recall_eval() {
    let (by_age, ids, calls, t) = eval(1500, 10, ElideCfg::default(), FoldCfg::default(), "eval");
    println!("final request: {t:.0} tokens, naming {ids} recall ids (index folds opened)");
    println!("age (of 1,500 exchanges) | in the request | in a fold's summary | found with bcl_recall | lost");
    for (i, name) in ["newest third", "middle third", "oldest third"].iter().enumerate() {
        let r = by_age[i];
        println!("{name:>24} | {:>14} | {:>19} | {:>21} | {:>4}", r[0], r[1], r[2], r[3]);
    }
    println!("recall calls made to find the facts not in view: {calls}");
    assert_eq!(by_age.iter().map(|r| r[3]).sum::<usize>(), 0, "a fact was lost");
}
