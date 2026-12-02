//! Phase 3 at library level: folds hold a long session near the soft limit, stay byte-identical once made, keep the
//! conversation valid, and keep their turns exactly as the client sent them, which bcl_recall gives back (byte for
//! byte with `exact`); old images become stubs that recall gives back as images; only model summaries are used, and a
//! summariser that fails sends the client's original; a changed history keeps the folds before the change; and any
//! failure in any stage sends the original bytes.

mod common;

use bcl::adapters::{Conversation, Format};
use bcl::elide::{ElideCfg, Elider, Outcome, Skip};
use bcl::fold::{rewrite, FoldCfg, FoldOutcome, Folder, Target};
use bcl::recall;
use bcl::session::conversation_key;
use common::{turns, Fmt, Synth};
use serde_json::{json, Value};

fn format(f: Fmt) -> Format {
    match f {
        Fmt::Anthropic => Format::Anthropic,
        Fmt::Responses => Format::OpenAiResponses,
        Fmt::Chat => Format::OpenAiChat,
    }
}

/// Phase 2 present but never adding anything (its soft limit out of reach), so what changes is phase 3's.
fn no_elision() -> ElideCfg {
    ElideCfg { soft_limit_tokens: u64::MAX / 4, keep_turns: 4, ..ElideCfg::default() }
}

fn small() -> FoldCfg {
    // summaries in proportion to the chunks (the defaults: 6,000 characters for 60,000 tokens)
    FoldCfg { soft_limit_tokens: 20_000, chunk_tokens: 4_000, keep_turns: 4, image_batch: 3, summary_chars: 1_200, ..FoldCfg::default() }
}

struct Run {
    out: Outcome,
    fold: FoldOutcome,
    sent: Value,
}

/// One request through phases 2 and 3, as the proxy runs them; Err is a fail-open (the original bytes go).
fn try_run_bytes(e: &Elider, f: &Folder, fmt: Fmt, bytes: &[u8], session: &str) -> (Result<Outcome, Skip>, FoldOutcome, Option<bcl::fold::Measure>, String) {
    let mut c = Conversation::decode_bytes(format(fmt), bytes).unwrap();
    let conv = conversation_key(Some(session), &c);
    let (out, fold, m) = rewrite(e, f, &mut c, session, &conv, bytes);
    common::pump(f); // the fake model writes what was asked for, before the next request
    (out, fold, m, conv)
}

fn run(e: &Elider, f: &Folder, fmt: Fmt, body: &Value, session: &str) -> Run {
    let bytes = serde_json::to_vec(body).unwrap();
    run_bytes(e, f, fmt, &bytes, session)
}

fn run_bytes(e: &Elider, f: &Folder, fmt: Fmt, bytes: &[u8], session: &str) -> Run {
    let (out, fold, m, conv) = try_run_bytes(e, f, fmt, bytes, session);
    let out = out.unwrap_or_else(|s| panic!("not a fail-open: {} {fold:?}", s.0));
    let sent: Value = serde_json::from_slice(out.body.as_deref().unwrap_or(bytes)).expect("JSON");
    // the API's usage, as the proxy would read it after the response
    if let Some(m) = m {
        let total = sent["messages"].as_array().map_or(0.0, |ms| ms.iter().map(tokens).sum::<f64>()) + 300.0;
        f.calibrate(&conv, m, total as u64);
    }
    Run { out, fold, sent }
}

/// A token model: text at 3 bytes a token, an image 1,600 tokens.
fn tokens(v: &Value) -> f64 {
    let s = v.to_string();
    let images = s.matches("\"type\":\"image\"").count();
    (s.len() - images * "iVBORw0KGgo".len() * 12_000) as f64 / 3.0 + images as f64 * 1600.0
}

/// Every tool result answers a call in the turn just before it, every call is answered in the turn after it (but the
/// last), and the first turn is the user's: what the APIs require.
fn assert_valid_anthropic(v: &Value) {
    let ms = v["messages"].as_array().unwrap();
    assert_eq!(ms[0]["role"], "user");
    let ids = |m: &Value, ty: &str, key: &str| -> Vec<String> {
        m["content"].as_array().map(|a| a.iter().filter(|b| b["type"] == ty).map(|b| b[key].as_str().unwrap().to_string()).collect()).unwrap_or_default()
    };
    for i in 0..ms.len() {
        let results = ids(&ms[i], "tool_result", "tool_use_id");
        if !results.is_empty() {
            let calls = ids(&ms[i - 1], "tool_use", "id");
            assert_eq!(ms[i - 1]["role"], "assistant");
            for r in &results {
                assert!(calls.contains(r), "turn {i}: result {r} without its call just before");
            }
        }
        let calls = ids(&ms[i], "tool_use", "id");
        if !calls.is_empty() && i + 1 < ms.len() {
            let next = ids(&ms[i + 1], "tool_result", "tool_use_id");
            for c in &calls {
                assert!(next.contains(c), "turn {i}: call {c} not answered in the next turn");
            }
        }
    }
}

/// The fold texts of a sent Anthropic request: the text blocks of its second message, if they are folds.
fn fold_texts(v: &Value) -> Vec<String> {
    let m = &v["messages"][1];
    m["content"]
        .as_array()
        .map(|a| a.iter().filter_map(|b| b["text"].as_str()).filter(|t| t.starts_with("[bcl fold F")).map(String::from).collect())
        .unwrap_or_default()
}

fn fold_id(text: &str) -> String {
    text["[bcl fold ".len()..].split(':').next().unwrap().to_string()
}

/// The turns a fold text says it covers: (first, last).
fn fold_turns(text: &str) -> (usize, usize) {
    let r = text.split("turns ").nth(1).unwrap().split(' ').next().unwrap();
    let (a, b) = r.split_once('-').unwrap();
    (a.parse().unwrap(), b.parse().unwrap())
}

/// Every page of a recall, joined: exactly the text recall pages over.
fn recall_all(e: &Elider, session: &str, id: &str, exact: bool) -> String {
    let mut out = String::new();
    let mut page = 1;
    loop {
        let (got, err) = recall::recall(e, session, &json!({ "id": id, "exact": exact, "page": page }));
        assert!(!err, "{got}");
        let (head, rest) = got.split_once('\n').unwrap();
        let of: usize = head.split(" of ").nth(1).unwrap().trim_end_matches(']').parse().unwrap();
        let body = if page < of { rest.rsplit_once("\n[more: call bcl_recall").unwrap().0 } else { rest };
        out.push_str(body);
        if page == of {
            return out;
        }
        page += 1;
    }
}

#[test]
fn under_the_soft_limit_nothing_changes() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-under")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 3);
    for _ in 0..8 {
        s.exchange();
    }
    let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
    assert!(r.out.body.is_none(), "the original bytes go");
    assert!(!r.fold.applied && r.fold.new == 0 && r.fold.error.is_none(), "{:?}", r.fold);
}

#[test]
fn folds_hold_a_long_session_near_the_soft_limit_and_stay_sticky() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-long")), 1 << 30);
    let cfg = small();
    let f = Folder::new(cfg.clone());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 11);
    let mut seen: Vec<String> = Vec::new(); // the fold texts of the previous request
    let mut all: Vec<String> = Vec::new(); // every fold text ever sent
    let mut merges = 0;
    let mut batches = 0;
    let mut prev: Option<Value> = None;
    let mut biggest: f64 = 0.0;
    for k in 1..=300 {
        s.exchange();
        if k % 20 == 0 {
            s.user_says("and the next thing");
        }
        let body = s.body();
        let r = run(&e, &f, Fmt::Anthropic, &body, "general");
        assert!(r.fold.error.is_none(), "exchange {k}: {:?}", r.fold);
        let sent = &r.sent;
        assert_valid_anthropic(sent);
        let client = &body["messages"];
        // the first user turn and everything after the folds are the client's, byte for byte
        assert_eq!(sent["messages"][0], client[0]);
        let texts = fold_texts(sent);
        if !texts.is_empty() {
            let tail = sent["messages"].as_array().unwrap().len() - 2;
            let ct = client.as_array().unwrap();
            assert_eq!(&sent["messages"].as_array().unwrap()[2..], &ct[ct.len() - tail..], "exchange {k}: the turns after the folds are untouched");
            assert_eq!(sent["messages"][2]["role"], "assistant", "a fold ends before one of the model's turns");
        }
        // sticky: with no new fold, the same folds byte for byte; with one, the earlier folds as they were, then the
        // new ones; and when the folds' budget is reached, the oldest merged into one index fold that names them all
        if r.fold.new == 0 {
            assert_eq!(texts, seen, "exchange {k}: folds changed without a batch");
        } else if r.fold.merged == 0 {
            assert_eq!(&texts[..seen.len()], &seen[..], "exchange {k}: an earlier fold changed");
        } else {
            merges += 1;
            let m = r.fold.merged;
            assert!(texts[0].contains("an index of"), "{}", texts[0]);
            for old in &seen[..m] {
                assert!(texts[0].contains(&format!("- {} (turns", fold_id(old))), "exchange {k}: the index names {}", fold_id(old));
            }
            assert_eq!(&texts[1..1 + seen.len() - m], &seen[m..], "exchange {k}: the folds after the merged ones are kept");
        }
        all.extend(texts.iter().filter(|t| !all.contains(t)).cloned().collect::<Vec<_>>());
        seen = texts.clone();
        if r.fold.new > 0 {
            batches += 1;
        } else if let Some(p) = &prev {
            // no new fold: what went before goes again unchanged, and only new turns follow
            let (a, b) = (p["messages"].as_array().unwrap(), sent["messages"].as_array().unwrap());
            let n = a.len() - 1; // the client moves its cache marker to the newest block
            let strip = |v: &Value| v.to_string().replace(",\"cache_control\":{\"type\":\"ephemeral\"}", "");
            for i in 0..n {
                assert_eq!(strip(&a[i]), strip(&b[i]), "exchange {k}: turn {i} changed without a batch");
            }
        }
        let t: f64 = sent["messages"].as_array().unwrap().iter().map(tokens).sum::<f64>() + 300.0;
        if k > 100 {
            biggest = biggest.max(t);
        }
        prev = Some(sent.clone());
    }
    assert!((5..=120).contains(&batches), "{batches} batches");
    assert!(merges >= 1, "the folds' budget was reached and kept");
    assert!(all.len() >= 10, "{} folds", all.len());
    assert!(
        biggest < (cfg.soft_limit_tokens + 2 * cfg.chunk_tokens) as f64,
        "the session is held near the soft limit: at most {biggest:.0} tokens against {}",
        cfg.soft_limit_tokens
    );
    // each fold says how to reopen it, every summary is the model's, and every fold ever sent still recalls
    for t in &all {
        assert!(t.contains("bcl_recall") && (t.contains("summary by the local model") || t.contains("an index of")), "{t}");
        assert!(!t.contains("extractive"), "{t}");
        let (got, err) = recall::recall(&e, "general", &json!({ "id": fold_id(t) }));
        assert!(!err, "{got}");
    }
}

#[test]
fn recall_gives_the_folded_turns_back() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-recall")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 5);
    s.user_says("The gate code for the shed is 4417-QX, remember it.");
    s.exchange_with(3000, false);
    // a tool output with a fact in its middle
    let marker = s.exchange_with(4000, false);
    let mut r = None;
    for _ in 0..60 {
        s.exchange();
        r = Some(run(&e, &f, Fmt::Anthropic, &s.body(), "general"));
    }
    let r = r.unwrap();
    let texts = fold_texts(&r.sent);
    assert!(!texts.is_empty(), "folded");
    let mut first = fold_id(&texts[0]);
    let mut text = texts[0].clone();
    let mut depth = 0;
    while text.contains("an index of") {
        // an index fold: its recall gives the merged folds' texts, and each id it lists gives that fold's own
        let (kids, err) = recall::recall(&e, "general", &json!({ "id": first }));
        assert!(!err, "{kids}");
        first = text.split("\n- ").nth(1).unwrap().split(' ').next().unwrap().to_string();
        text = kids.split_once('\n').unwrap().1.to_string();
        depth += 1;
        assert!(depth < 6);
    }
    assert!(text.contains("4417-QX") && text.contains("summary by the local model"), "the operator's words are in the model's summary: {text}");
    // the whole fold, as readable text: the tool call's id, its name and output, the thinking and its signature
    let (got, err) = recall::recall(&e, "general", &json!({ "id": first }));
    assert!(!err, "{got}");
    assert!(got.contains(&marker), "the folded call's id is in its view: {first} {}", &got[..got.len().min(600)]);
    for want in ["[tool_use]", "name: Bash", "[tool_result]", "[thinking]", "signature: EqQBCkYIBxgCKkB"] {
        assert!(got.contains(want), "{want}: {}", &got[..got.len().min(2000)]);
    }
    // a query finds the operator's words
    let (q, err) = recall::recall(&e, "general", &json!({ "id": first, "query": "gate code" }));
    assert!(!err && q.contains("4417-QX"), "{q}");
    // and another session reads nothing
    assert!(recall::recall(&e, "car", &json!({ "id": first })).1);
}

/// The fold store keeps the folded turns exactly as the client sent them: thinking with its signature, redacted
/// thinking, server tool blocks and other opaque blocks of any size, images, and the client's own JSON escapes. Recall
/// with `exact` gives those bytes back, and the readable view has every field whole.
#[test]
fn a_fold_keeps_the_exact_bytes_and_recall_gives_them_back() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-exact")), 1 << 30);
    let f = Folder::new(FoldCfg { image_batch: 1000, ..small() });
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 61);
    s.exchange_with(500, false);
    let at = s.items.len();
    let redacted = format!("EmwKAhgBEgy{}", "R".repeat(3000));
    let opaque = "E".repeat(5000); // over the old 2,000-character cut
    s.items.push(json!({ "role": "assistant", "content": [
        { "type": "redacted_thinking", "data": redacted },
        { "type": "thinking", "thinking": "weighing the options", "signature": "SIG-exact-123" },
        { "type": "server_tool_use", "id": "srvtoolu_01", "name": "web_search", "input": { "query": "nozzle temp", "max": 1.50 } },
        { "type": "web_search_tool_result", "tool_use_id": "srvtoolu_01", "content": [{ "type": "web_search_result", "url": "https://x.example/a", "title": "A", "encrypted_content": opaque }] },
        { "type": "text", "text": "Found it: café at 1.50 bar" }
    ]}));
    s.items.push(json!({ "role": "user", "content": [
        { "type": "text", "text": "thanks, and here is a photo" },
        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo".repeat(12_000) } }
    ]}));
    // The client's own bytes: JSON whose escapes serde would not write (é for é, \/ for /), so a re-encoding
    // can't pass for them.
    let client_bytes = |s: &mut Synth| -> Vec<u8> {
        let t = serde_json::to_string(&s.body()).unwrap();
        t.replace("café", "caf\\u00e9").replace("\"max\":1.5}", "\"max\":1.50}").replace("https://x.example/a", "https:\\/\\/x.example\\/a").into_bytes()
    };
    let mut fold_of_ours = None;
    for _ in 0..60 {
        s.exchange();
        let bytes = client_bytes(&mut s);
        let r = run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
        assert!(r.fold.error.is_none(), "{:?}", r.fold);
        for t in fold_texts(&r.sent) {
            let (a, b) = fold_turns(&t);
            if !t.contains("an index of") && a <= at && at < b {
                fold_of_ours = Some((fold_id(&t), a, b, bytes.clone()));
            }
        }
        if fold_of_ours.is_some() {
            break;
        }
    }
    let (id, a, b, bytes) = fold_of_ours.expect("our turns were folded");
    // exact: the client's turns a..=b, byte for byte, found independently in the client's bytes
    let exact = recall_all(&e, "g", &id, true);
    let client = String::from_utf8(bytes).unwrap();
    let elems: Vec<&serde_json::value::RawValue> = serde_json::from_str(&exact).expect("a JSON array");
    assert_eq!(elems.len(), b - a + 1);
    let mut from = 0;
    for el in &elems {
        let at = client[from..].find(el.get()).map(|i| i + from);
        assert!(at.is_some(), "each stored turn is a slice of the client's bytes");
        from = at.unwrap() + el.get().len();
    }
    for want in ["caf\\u00e9", "https:\\/\\/x.example\\/a", &redacted, &opaque, "SIG-exact-123", "\"max\":1.50", &"iVBORw0KGgo".repeat(12_000)] {
        assert!(exact.contains(want), "the exact original keeps {}", &want[..want.len().min(40)]);
    }
    let original: Vec<Value> = serde_json::from_slice(client.as_bytes()).map(|v: Value| v["messages"].as_array().unwrap()[a..=b].to_vec()).unwrap();
    assert_eq!(serde_json::from_str::<Vec<Value>>(&exact).unwrap(), original);
    // the readable view: every field of every block whole, the image a marker
    let view = recall_all(&e, "g", &id, false);
    for want in [
        "[redacted_thinking]",
        &format!("data: {redacted}"),
        "signature: SIG-exact-123",
        &format!("encrypted_content: {opaque}"),
        "Found it: café at 1.50 bar",
        "[server_tool_use]",
        "[image, ",
    ] {
        assert!(view.contains(want), "the view keeps {}", &want[..want.len().min(40)]);
    }
    assert!(!view.contains("iVBORw0KGgoiVBORw0KGgo"), "the image's bytes come only with exact");
    // and a query finds a line inside it
    let (q, err) = recall::recall(&e, "g", &json!({ "id": id, "query": "café bar" }));
    assert!(!err && q.contains("Found it: café at 1.50 bar"), "{q}");
}

/// An Anthropic body written the way serde never would: the messages first, and between turns whitespace that varies
/// (spaces before the comma, tabs and blank lines after). Also each turn's byte range in it, found as it is written.
fn odd_bytes(body: &Value) -> (Vec<u8>, Vec<(usize, usize)>) {
    let mut rest = body.clone();
    let msgs = rest.as_object_mut().unwrap().remove("messages").unwrap();
    let rest = serde_json::to_string(&rest).unwrap();
    let mut out = String::from("{\"messages\" :\n[\n  ");
    let mut spans = vec![];
    for (i, m) in msgs.as_array().unwrap().iter().enumerate() {
        if i > 0 {
            out.push_str(&format!("{} ,\n\t{}", " ".repeat(i % 3), "\n".repeat(i % 2)));
        }
        let s = serde_json::to_string(m).unwrap();
        spans.push((out.len(), out.len() + s.len()));
        out.push_str(&s);
    }
    out.push_str("\n]\n,");
    out.push_str(&rest[1..]);
    (out.into_bytes(), spans)
}

/// `exact` gives the folded turns as the client's bytes from the first turn's first byte to the last turn's last, the
/// whitespace between them included, inside `[` and `]`: byte for byte, not the turns re-joined with commas.
#[test]
fn exact_recall_keeps_the_whitespace_between_turns() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-ws")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 67);
    let mut got = None;
    for _ in 0..80 {
        s.exchange();
        let (bytes, spans) = odd_bytes(&s.body());
        let r = run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
        assert!(r.fold.error.is_none(), "{:?}", r.fold);
        if let Some(t) = fold_texts(&r.sent).into_iter().find(|t| !t.contains("an index of")) {
            got = Some((fold_id(&t), fold_turns(&t), bytes, spans));
            break;
        }
    }
    let (id, (a, b), bytes, spans) = got.expect("a fold was made");
    assert!(a < b, "a fold of several turns");
    let exact = recall_all(&e, "g", &id, true);
    let mut want = b"[".to_vec();
    want.extend_from_slice(&bytes[spans[a].0..spans[b].1]);
    want.push(b']');
    assert_eq!(exact.as_bytes(), &want[..], "the client's span, byte for byte");
    assert!(exact.contains(" ,\n\t"), "the whitespace between turns is kept");
    // and it is still a JSON array of those turns, which the readable view reads
    let client: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(serde_json::from_str::<Vec<Value>>(&exact).unwrap(), client["messages"].as_array().unwrap()[a..=b].to_vec());
    assert!(recall_all(&e, "g", &id, false).contains(&format!("=== turn {a} · ")));
}

/// If any summary planned for a request has failed, even one after a chunk whose summary is still being written, the
/// request goes as the client sent it: no fold applied, the folds already made included.
#[test]
fn a_later_failed_summary_sends_the_original() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-later")), 1 << 30);
    let f = Folder::new(small());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(Target::parse(&json!({ "url": "http://127.0.0.1:9/v1/chat/completions", "model": "local" })).unwrap()));
    let mut s = Synth::new(Fmt::Anthropic, 71);
    // first, folds made with good summaries
    let mut had_folds = false;
    for _ in 0..200 {
        s.exchange();
        let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
        while let Ok(job) = rx.try_recv() {
            f.summaries.put(job.key, Some(common::fake_summary(&job.prompt)));
        }
        if r.fold.folds > 0 {
            had_folds = true;
            break;
        }
    }
    assert!(had_folds, "folds were made first");
    // then the session grows by several chunks at once, so this request plans several new folds
    for _ in 0..30 {
        s.exchange_with(3_000, false);
    }
    let bytes = s.bytes();
    let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
    assert!(out.is_ok() && fold.error.is_none(), "{fold:?}");
    let jobs: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    assert!(jobs.len() >= 2, "several summaries asked for: {}", jobs.len());
    // the first one is still being written; a later one fails
    f.summaries.put(jobs.last().unwrap().key, None);
    let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
    match out {
        Err(skip) => assert_eq!(skip.0, "summary_failed", "{fold:?}"),
        Ok(o) => panic!("an earlier fold was applied: body {}, {fold:?}", o.body.is_some()),
    }
    assert!(!fold.applied && fold.new == 0 && fold.folds == 0, "{fold:?}");
    // the same with the first one written: still the original, as a later one has failed
    f.summaries.put(jobs[0].key, Some(common::fake_summary(&jobs[0].prompt)));
    let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
    assert!(matches!(out, Err(ref s) if s.0 == "summary_failed") && !fold.applied, "{fold:?}");
}

#[test]
fn the_other_formats_fold_too() {
    for fmt in [Fmt::Responses, Fmt::Chat] {
        let e = Elider::new(no_elision(), Some(common::tmp_db("f-fmt")), 1 << 30);
        let f = Folder::new(small());
        common::attach_model(&f);
        let mut s = Synth::new(fmt, 9);
        let mut last = None;
        for _ in 0..80 {
            s.exchange();
            last = Some(run(&e, &f, fmt, &s.body(), "g"));
        }
        let r = last.unwrap();
        assert!(r.fold.folds > 0 && r.fold.error.is_none(), "{fmt:?}: {:?}", r.fold);
        let ts = turns(fmt, &r.sent);
        let first_user = if fmt == Fmt::Chat { 1 } else { 0 };
        let fold = &ts[first_user + 1];
        assert_eq!(fold["role"], "user");
        let text = fold["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("[bcl fold F"), "{fmt:?}: {text}");
        // the turn after the folds is the model's, and every result still follows its call
        let next = &ts[first_user + 2];
        match fmt {
            Fmt::Responses => assert!(next["type"] == "reasoning" || next["type"] == "function_call", "{next}"),
            _ => assert_eq!(next["role"], "assistant"),
        }
        let mut calls = std::collections::HashSet::new();
        for t in ts {
            let call = t.get("call_id").filter(|_| t["type"] == "function_call").or_else(|| t["tool_calls"].get(0).and_then(|c| c.get("id")));
            if let Some(c) = call {
                calls.insert(c.as_str().unwrap().to_string());
            }
            let result = t.get("call_id").filter(|_| t["type"] == "function_call_output").or_else(|| t.get("tool_call_id"));
            if let Some(r) = result {
                assert!(calls.contains(r.as_str().unwrap()), "{fmt:?}: a result without its call");
            }
        }
        // the fold's original is the client's items, exactly (Responses' reasoning items included)
        let id = fold_id(text);
        let exact = recall_all(&e, "g", &id, true);
        let (a, b) = fold_turns(text);
        let client = s.body();
        assert_eq!(serde_json::from_str::<Vec<Value>>(&exact).unwrap(), turns(fmt, &client)[a..=b].to_vec(), "{fmt:?}");
    }
}

#[test]
fn a_changed_history_keeps_the_folds_before_the_change() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-change")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 13);
    let mut r = None;
    for _ in 0..70 {
        s.exchange();
        r = Some(run(&e, &f, Fmt::Anthropic, &s.body(), "g"));
    }
    let before = fold_texts(&r.unwrap().sent);
    assert!(before.len() >= 3, "{}", before.len());
    // a turn inside the second fold changes (another process of the channel, a rewound history)
    let second: usize = before[1].split("turns ").nth(1).unwrap().split('-').next().unwrap().parse().unwrap();
    let target = second + 3;
    let mut body = s.body();
    let m = &mut body["messages"][target];
    if m["role"] == "user" {
        m["content"][0]["content"] = json!("a different output");
    } else {
        m["content"][1]["text"] = json!("I said something else");
    }
    // the summaries the changed ranges need are asked for, then written
    run(&e, &f, Fmt::Anthropic, &body, "g");
    let r = run(&e, &f, Fmt::Anthropic, &body, "g");
    assert!(r.fold.error.is_none(), "{:?}", r.fold);
    let after = fold_texts(&r.sent);
    assert_eq!(after[0], before[0], "the fold before the change goes again as it was");
    assert_ne!(after.get(1), Some(&before[1]), "the changed range isn't applied with its old fold");
    assert_valid_anthropic(&r.sent);
    // and the old fold stays readable
    assert!(!recall::recall(&e, "g", &json!({ "id": fold_id(&before[1]) })).1);
}

#[test]
fn a_restart_gives_the_same_folds() {
    let db = common::tmp_db("f-restart");
    let mut s = Synth::new(Fmt::Anthropic, 17);
    let (e, f) = (Elider::new(no_elision(), Some(db.clone()), 1 << 30), Folder::new(small()));
    common::attach_model(&f);
    let mut last = None;
    for _ in 0..60 {
        s.exchange();
        last = Some(run(&e, &f, Fmt::Anthropic, &s.body(), "g").sent);
    }
    drop((e, f));
    let body = s.body();
    // no model after the restart: the folds come from the store, and nothing new is needed
    let (e2, f2) = (Elider::new(no_elision(), Some(db), 1 << 30), Folder::new(small()));
    let again = run(&e2, &f2, Fmt::Anthropic, &body, "g");
    assert_eq!(again.fold.new, 0, "{:?}", again.fold);
    assert_eq!(fold_texts(&again.sent), fold_texts(&last.unwrap()), "the same folds, from the store");
}

#[test]
fn old_images_become_stubs_that_recall_gives_back() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-img")), 1 << 30);
    let f = Folder::new(FoldCfg { soft_limit_tokens: 1_000_000, ..small() }); // images only, no folds
    let mut s = Synth::new(Fmt::Anthropic, 19);
    let mut img_ids = vec![];
    for _ in 0..2 {
        img_ids.push(s.exchange_with(500, true));
    }
    for _ in 0..6 {
        s.exchange_with(300, false);
    }
    // two old images: under the batch of three, nothing yet
    let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
    assert!(r.out.body.is_none() && r.fold.images_new == 0, "{:?}", r.fold);
    img_ids.push(s.exchange_with(500, true));
    for _ in 0..6 {
        s.exchange_with(300, false);
    }
    let body = s.body();
    let r = run(&e, &f, Fmt::Anthropic, &body, "g");
    assert_eq!(r.fold.images_new, 3, "{:?}", r.fold);
    let text = r.sent.to_string();
    assert!(!text.contains("iVBORw0KGgo"), "no old image goes");
    assert!(r.out.bytes_after * 3 < r.out.bytes_before, "{} -> {}", r.out.bytes_before, r.out.bytes_after);
    // the stub sits where the image was, and the rest of the result is as it was
    let ms = r.sent["messages"].as_array().unwrap();
    let res = ms.iter().find_map(|m| m["content"].as_array()?.iter().find(|b| b["tool_use_id"] == img_ids[0].as_str()).cloned()).unwrap();
    let blocks = res["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    let stub = blocks[0]["text"].as_str().unwrap();
    assert!(stub.starts_with("[bcl: image elided (image/png, "), "{stub}");
    assert_eq!(blocks[1]["type"], "text");
    // recall gives the image back, as an image
    let id = stub.split("recall id ").nth(1).unwrap().split(' ').next().unwrap();
    let (content, err) = recall::recall_content(&e, "g", &json!({ "id": id }));
    assert!(!err);
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/png");
    assert_eq!(content[1]["data"], "iVBORw0KGgo".repeat(12_000));
    // sticky: the next request has the same stubs, and nothing new
    s.exchange_with(300, false);
    let r2 = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
    assert_eq!((r2.fold.images_new, r2.fold.images_sticky), (0, 3));
    assert!(r2.sent.to_string().contains(stub));
    // and the images of the last exchanges are never touched
    s.exchange_with(300, true);
    let r3 = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
    assert!(r3.sent["messages"].as_array().unwrap().last().unwrap().to_string().contains("iVBORw0KGgo"));
}

#[test]
fn a_model_summary_is_used_when_written_in_time() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-model")), 1 << 30);
    let f = Folder::new(small());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(Target::parse(&json!({ "url": "http://127.0.0.1:9/v1/chat/completions", "model": "local" })).unwrap()));
    let mut s = Synth::new(Fmt::Anthropic, 23);
    let mut queued = 0;
    let mut held = false;
    // grow until a fold is due: ahead of need, the chunks go to the model; when due and not written, the fold waits
    let mut k = 0;
    while k < 200 {
        k += 1;
        s.exchange();
        let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
        queued += r.fold.queued;
        if r.fold.held == Some("summaries_pending") && r.fold.est_before > small().soft_limit_tokens {
            assert!(r.out.body.is_none(), "while it waits, the request goes as it came");
            held = true;
            break;
        }
        assert_eq!(r.fold.new, 0, "no fold before the summaries: {:?}", r.fold);
    }
    assert!(held && queued > 0, "queued {queued}");
    // the jobs carry the turns' text, without thinking; written now
    let mut n = 0;
    while let Ok(job) = rx.try_recv() {
        assert!(job.prompt.contains("--- turn ") && !job.prompt.contains("[thinking]"));
        f.summaries.put(job.key, Some(format!("Decisions:\n- keep the printer at 220 (summary {n})")));
        n += 1;
    }
    s.exchange();
    let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
    assert!(r.fold.new > 0 && r.fold.by_model == r.fold.new, "{:?}", r.fold);
    let texts = fold_texts(&r.sent);
    assert!(texts[0].contains("summary by the local model") && texts[0].contains("keep the printer at 220"), "{}", texts[0]);
}

/// With no summariser, nothing is ever folded: there is no summary of any other kind.
#[test]
fn without_a_summariser_nothing_is_folded() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-nomodel")), 1 << 30);
    let f = Folder::new(small());
    let mut s = Synth::new(Fmt::Anthropic, 29);
    let mut over = false;
    for _ in 0..120 {
        s.exchange();
        let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
        assert_eq!(r.fold.new, 0, "{:?}", r.fold);
        assert!(r.out.body.is_none(), "the client's bytes, unchanged");
        if r.fold.est_before > small().soft_limit_tokens {
            assert_eq!(r.fold.held, Some("no_summariser"), "{:?}", r.fold);
            over = true;
        }
    }
    assert!(over);
}

/// The summariser fails (an error, a refusal): the request that needed it goes as the client sent it, with nothing
/// folded, not even the folds already made; never an extractive fold in its place.
#[test]
fn a_failed_summary_sends_the_original() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-fail")), 1 << 30);
    let f = Folder::new(small());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(Target::parse(&json!({ "url": "http://127.0.0.1:9/v1/chat/completions", "model": "local" })).unwrap()));
    let mut s = Synth::new(Fmt::Anthropic, 31);
    // first, folds made with good summaries; then every summary fails
    let mut good = true;
    let mut had_folds = false;
    let mut failed = 0;
    for k in 0..200 {
        s.exchange();
        let bytes = s.bytes();
        let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
        while let Ok(job) = rx.try_recv() {
            f.summaries.put(job.key, good.then(|| common::fake_summary(&job.prompt)));
        }
        match out {
            Ok(o) => {
                assert_ne!(fold.error, Some("summary_failed"));
                if fold.folds > 0 {
                    had_folds = true;
                    good = false; // from now on, the model fails
                }
                let sent = o.body.unwrap_or(bytes.clone());
                assert!(!String::from_utf8_lossy(&sent).contains("extractive"), "{k}");
            }
            Err(skip) => {
                assert_eq!(skip.0, "summary_failed", "{k}: {fold:?}");
                assert!(!fold.applied && fold.new == 0, "{k}: nothing folded: {fold:?}");
                failed += 1;
                if failed >= 3 {
                    break;
                }
            }
        }
    }
    assert!(had_folds, "folds were made first");
    assert!(failed >= 3, "every request that needs the failed summary goes as it came ({failed})");
}

/// A failure stays a failure until the summary is written: the request that asks for it again, after the retry
/// time, still sends the original, earlier folds included; once the retried summary is written, folding resumes.
#[test]
fn an_old_failure_still_sends_the_original_while_it_is_asked_again() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-retry")), 1 << 30);
    let f = Folder::new(small());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(Target::parse(&json!({ "url": "http://127.0.0.1:9/v1/chat/completions", "model": "local" })).unwrap()));
    let mut s = Synth::new(Fmt::Anthropic, 37);
    let mut good = true;
    let mut had_folds = false;
    let mut phase = 0; // 0: folding, then failing; 2: aged and asked again; 3: written again
    for k in 0..300 {
        s.exchange();
        let bytes = s.bytes();
        let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
        let mut asked = 0;
        while let Ok(job) = rx.try_recv() {
            asked += 1;
            f.summaries.put(job.key, good.then(|| common::fake_summary(&job.prompt)));
        }
        match (phase, out) {
            (0, Ok(_)) => {
                if fold.folds > 0 {
                    had_folds = true;
                    good = false;
                }
            }
            (0, Err(skip)) => {
                assert_eq!(skip.0, "summary_failed", "{k}");
                f.summaries.age_failures(bcl::fold::SUMMARY_RETRY);
                phase = 2;
            }
            (2, Err(skip)) => {
                assert_eq!(skip.0, "summary_failed", "{k}: an old failure still sends the original");
                assert!(!fold.applied && fold.new == 0, "{k}: nothing folded: {fold:?}");
                assert!(asked > 0 || fold.queued > 0, "{k}: the old failure is asked for again");
                good = true; // this time the summaries are written
                phase = 3;
            }
            (3, Ok(_)) => {
                if fold.new > 0 || fold.applied {
                    assert!(had_folds);
                    return;
                }
            }
            (3, Err(skip)) => {
                // other chunks that failed before the summaries came back are still failures: the original goes,
                // and once they are old enough they are asked for again too
                assert_eq!(skip.0, "summary_failed", "{k}");
                assert!(!fold.applied && fold.new == 0, "{k}: nothing folded: {fold:?}");
                f.summaries.age_failures(bcl::fold::SUMMARY_RETRY);
            }
            (2, Ok(_)) => panic!("{k}: folded while a planned summary was still failed: {fold:?}"),
            (p, Err(skip)) => panic!("{k}: phase {p}: {}", skip.0),
            (p, Ok(_)) => panic!("{k}: phase {p}"),
        }
    }
    panic!("folding never resumed after the retried summary was written");
}

/// A summary asked for and never written within the wait is a failure too: the request goes as it came.
#[test]
fn a_summary_that_never_comes_is_a_failure() {
    let e = Elider::new(no_elision(), Some(common::tmp_db("f-timeout")), 1 << 30);
    let f = Folder::new(FoldCfg { summary_wait_ms: 0, ..small() }); // the wait is over at once
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel(); // a model that never answers
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(Target::parse(&json!({ "url": "http://127.0.0.1:9/x", "model": "local" })).unwrap()));
    let mut s = Synth::new(Fmt::Anthropic, 37);
    let mut failed = false;
    for _ in 0..200 {
        s.exchange();
        let bytes = s.bytes();
        let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
        assert_eq!(fold.new, 0, "never folded without its summary: {fold:?}");
        if let Err(skip) = out {
            assert_eq!(skip.0, "summary_failed");
            failed = true;
            break;
        }
    }
    assert!(failed);
}

#[test]
fn a_store_that_fails_sends_the_original() {
    // the store's folder is a file: nothing can be made there
    let dir = common::tmp_db("f-broken");
    std::fs::write(dir.parent().unwrap().join("not-a-dir"), b"x").unwrap();
    let e = Elider::new(no_elision(), Some(dir.parent().unwrap().join("not-a-dir").join("folds.db")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 31);
    let mut failed = false;
    for _ in 0..60 {
        s.exchange();
        let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &s.bytes(), "g");
        if let Err(skip) = out {
            assert!(fold.error.is_some() && !fold.applied, "{fold:?}");
            assert!(skip.0.starts_with("store"), "{}", skip.0);
            failed = true;
            break;
        }
    }
    assert!(failed, "the original goes");
}

/// A store failure in the image stage, after the fold stage has already rewritten the conversation: the request
/// goes as the client sent it, not half rewritten.
#[test]
fn an_image_store_failure_after_folding_sends_the_original() {
    let db = common::tmp_db("f-imgfail");
    let e = Elider::new(no_elision(), Some(db.clone()), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 41);
    s.image_chance = 0.3;
    let mut ready = false;
    for _ in 0..150 {
        s.exchange();
        let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
        if r.fold.folds > 0 && r.fold.images_sticky > 0 && r.fold.new == 0 {
            ready = true;
            break;
        }
    }
    assert!(ready, "folds and sticky image stubs in one request");
    // the image stubs' rows go from under bcl (as pruning by another process would): holding them now fails
    let conn = rusqlite::Connection::open(&db).unwrap();
    let gone = conn.execute("DELETE FROM folds WHERE call_id LIKE 'bcl-img:%'", []).unwrap();
    assert!(gone > 0);
    drop(conn);
    s.exchange_with(300, false);
    let bytes = s.bytes();
    let (out, fold, _, _) = try_run_bytes(&e, &f, Fmt::Anthropic, &bytes, "g");
    assert!(fold.applied && fold.folds > 0, "the fold stage had rewritten the request: {fold:?}");
    let Err(skip) = out else { panic!("the original goes") };
    assert_eq!(skip.0, fold.error.unwrap());
}

#[test]
fn with_elision_the_folds_and_stubs_live_together() {
    let e =
        Elider::new(ElideCfg { soft_limit_tokens: 8_000, keep_turns: 4, batch_tokens: 1_000, ..ElideCfg::default() }, Some(common::tmp_db("f-both")), 1 << 30);
    let f = Folder::new(small());
    common::attach_model(&f);
    let mut s = Synth::new(Fmt::Anthropic, 37);
    let mut prev: Vec<String> = vec![];
    for k in 0..150 {
        s.exchange();
        let r = run(&e, &f, Fmt::Anthropic, &s.body(), "g");
        assert!(r.fold.error.is_none(), "{k}: {:?}", r.fold);
        assert_valid_anthropic(&r.sent);
        let t = fold_texts(&r.sent);
        assert!(t.starts_with(&prev[..prev.len().min(t.len())]) || r.fold.new > 0, "{k}");
        prev = t;
        // every id in the request (folds and stubs) recalls
        let text = r.sent.to_string();
        for id in text.split("bcl_recall with id \\\"").skip(1).map(|x| x.split('\\').next().unwrap().to_string()) {
            assert!(!recall::recall(&e, "g", &json!({ "id": id })).1, "{k}: {id}");
        }
    }
    assert!(!prev.is_empty());
}
