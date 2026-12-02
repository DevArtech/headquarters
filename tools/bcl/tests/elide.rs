//! Phase 2: elision golden tests per format, stickiness across a growing conversation, the batch threshold, a
//! restart, recall, and fail-open. Library level; the proxy's side is in elide_e2e.rs.

mod common;

use bcl::adapters::{Conversation, Format};
use bcl::elide::{reason, stub, ElideCfg, Elider, Outcome, MORE_MARKER};
use bcl::recall;
use bcl::session::conversation_key;
use common::{turns, Fmt, Synth};
use serde_json::{json, Value};
use std::collections::HashMap;

fn format(f: Fmt) -> Format {
    match f {
        Fmt::Anthropic => Format::Anthropic,
        Fmt::Responses => Format::OpenAiResponses,
        Fmt::Chat => Format::OpenAiChat,
    }
}

fn small_cfg() -> ElideCfg {
    ElideCfg { soft_limit_tokens: 1000, min_bytes: 2048, keep_turns: 2, batch_tokens: 100, ..ElideCfg::default() }
}

/// One request through the engine: what it did, and the body that would go upstream.
fn run(e: &Elider, fmt: Fmt, body: &Value, session: &str) -> (Outcome, Value) {
    let bytes = serde_json::to_vec(body).unwrap();
    let mut c = Conversation::decode_bytes(format(fmt), &bytes).unwrap();
    let conv = conversation_key(Some(session), &c);
    let out = e.apply(&mut c, session, &conv, bytes.len()).expect("elision ran");
    let sent = match &out.body {
        Some(b) => serde_json::from_slice(b).expect("the elided body is JSON"),
        None => body.clone(),
    };
    (out, sent)
}

/// The key of a turn's result content, per format.
fn result_key(fmt: Fmt) -> &'static str {
    match fmt {
        Fmt::Anthropic => "content",
        Fmt::Responses => "output",
        Fmt::Chat => "content",
    }
}

/// Everything but tool results' content is identical, and the structure (turns, blocks, ids) is too. Returns the
/// turns whose result content changed.
fn only_results_changed(fmt: Fmt, before: &Value, after: &Value) -> Vec<usize> {
    let (b, a) = (before.as_object().unwrap(), after.as_object().unwrap());
    assert_eq!(b.keys().collect::<Vec<_>>(), a.keys().collect::<Vec<_>>(), "top-level keys and order");
    for (k, v) in b {
        if k != "messages" && k != "input" {
            assert_eq!(v, &a[k], "top-level {k} changed (system, tools...)");
        }
    }
    let (tb, ta) = (turns(fmt, before), turns(fmt, after));
    assert_eq!(tb.len(), ta.len(), "same number of turns");
    let mut changed = vec![];
    for (i, (x, y)) in tb.iter().zip(ta).enumerate() {
        if x == y {
            continue;
        }
        changed.push(i);
        let (xo, yo) = (x.as_object().unwrap(), y.as_object().unwrap());
        assert_eq!(xo.keys().collect::<Vec<_>>(), yo.keys().collect::<Vec<_>>(), "turn {i}: keys");
        match fmt {
            Fmt::Anthropic => {
                assert_eq!(xo["role"], "user", "turn {i}: only user turns (tool results) change");
                let (bx, by) = (x["content"].as_array().unwrap(), y["content"].as_array().unwrap());
                assert_eq!(bx.len(), by.len(), "turn {i}: same blocks");
                for (p, q) in bx.iter().zip(by) {
                    if p == q {
                        continue;
                    }
                    assert_eq!(p["type"], "tool_result");
                    let (po, qo) = (p.as_object().unwrap(), q.as_object().unwrap());
                    assert_eq!(po.keys().collect::<Vec<_>>(), qo.keys().collect::<Vec<_>>());
                    for (k, v) in po {
                        if k != "content" {
                            assert_eq!(v, &qo[k], "turn {i}: tool_result {k} changed");
                        }
                    }
                    // images stay, as they were, in their place
                    if let (Some(pa), Some(qa)) = (p["content"].as_array(), q["content"].as_array()) {
                        let imgs = |a: &Vec<Value>| a.iter().filter(|b| b["type"] != "text").cloned().collect::<Vec<_>>();
                        assert_eq!(imgs(pa), imgs(qa), "turn {i}: non-text blocks kept");
                    }
                }
            }
            _ => {
                for (k, v) in xo {
                    if k != result_key(fmt) {
                        assert_eq!(v, &yo[k], "turn {i}: {k} changed");
                    }
                }
            }
        }
    }
    changed
}

/// The text of a result's content (a string, or its text blocks), wherever it is.
fn result_text(fmt: Fmt, turn: &Value) -> Option<String> {
    let c = match fmt {
        Fmt::Anthropic => turn["content"].as_array()?.iter().find(|b| b["type"] == "tool_result")?.get("content")?.clone(),
        Fmt::Responses => turn.get("output")?.clone(),
        Fmt::Chat => {
            if turn["role"] != "tool" {
                return None;
            }
            turn.get("content")?.clone()
        }
    };
    Some(match c {
        Value::String(s) => s,
        Value::Array(a) => a.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => return None,
    })
}

/// A result turn's call id.
fn result_id(fmt: Fmt, t: &Value) -> String {
    let v = match fmt {
        Fmt::Anthropic => t["content"].as_array().and_then(|a| a.iter().find(|b| b["type"] == "tool_result")).map(|b| b["tool_use_id"].clone()),
        Fmt::Responses => Some(t["call_id"].clone()),
        Fmt::Chat => Some(t["tool_call_id"].clone()),
    };
    v.and_then(|v| v.as_str().map(String::from)).unwrap_or_default()
}

#[test]
fn golden_per_format() {
    for fmt in [Fmt::Anthropic, Fmt::Responses, Fmt::Chat] {
        let db = common::tmp_db("golden");
        let e = Elider::new(small_cfg(), Some(db), 1 << 30);
        let mut s = Synth::new(fmt, 7);
        let old_big = s.exchange_with(5000, false);
        let old_small = s.exchange_with(500, false);
        let old_img = if fmt == Fmt::Anthropic { Some(s.exchange_with(6000, true)) } else { None };
        let old_big2 = s.exchange_with(9000, false);
        s.user_says("thanks, carry on");
        let recent1 = s.exchange_with(8000, false);
        let recent2 = s.exchange_with(8000, false);
        let body = s.body();
        let (out, sent) = run(&e, fmt, &body, "general");
        let changed = only_results_changed(fmt, &body, &sent);
        let expect_new = if fmt == Fmt::Anthropic { 3 } else { 2 };
        assert_eq!((out.new, out.sticky), (expect_new, 0), "{fmt:?}: {out:?}");
        assert_eq!(changed.len(), expect_new, "{fmt:?}");
        assert!(out.bytes_after < out.bytes_before && out.est_tokens_saved > 3000, "{fmt:?}: {out:?}");
        // which ones: the old large ones, never the small or the recent
        let ts = turns(fmt, &sent);
        let by_id = |id: &str| ts.iter().find(|t| t.to_string().contains(id) && result_text(fmt, t).is_some()).cloned().unwrap();
        for id in [&old_big, &old_big2].into_iter().chain(old_img.as_ref()) {
            let t = result_text(fmt, &by_id(id)).unwrap();
            assert!(t.contains("[bcl: elided ") && t.contains("with the bcl_recall tool]") && t.contains("call bcl_recall with id"), "{fmt:?}: {t}");
        }
        for id in [&old_small, &recent1, &recent2] {
            assert!(!result_text(fmt, &by_id(id)).unwrap().contains("[bcl: elided"), "{fmt:?}: {id} was touched");
        }
        // and the model can have the originals back
        let t = result_text(fmt, &by_id(&old_big)).unwrap();
        let id = t.split("recall id ").nth(1).unwrap().split(' ').next().unwrap().to_string();
        let original =
            result_text(fmt, &turns(fmt, &body).iter().find(|t| t.to_string().contains(&old_big) && result_text(fmt, t).is_some()).cloned().unwrap()).unwrap();
        let (got, err) = recall::recall(&e, "general", &json!({ "id": id }));
        assert!(!err, "{got}");
        assert!(got.ends_with(&original), "{fmt:?}: recall gives the original back");
        let (other, err) = recall::recall(&e, "car", &json!({ "id": id }));
        assert!(err && other.contains("No fold"), "another session can't read it: {other}");
    }
}

#[test]
fn what_is_never_touched() {
    let e = Elider::new(small_cfg(), Some(common::tmp_db("never")), 1 << 30);
    let big = "x\n".repeat(3000);
    // an old result with no call before it, one whose id is used twice, one whose only text block has cache_control
    // (elided: only its text changes, the marker stays), one with several text blocks (the stub takes the first, the
    // others keep their place with a marker), then two recent exchanges
    let body = json!({
        "model": "m",
        "system": "s",
        "messages": [
            { "role": "user", "content": "start" },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "orphan", "content": big }] },
            { "role": "assistant", "content": [{ "type": "tool_use", "id": "dup", "name": "Bash", "input": {} }, { "type": "tool_use", "id": "dup", "name": "Bash", "input": {} }] },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "dup", "content": big }] },
            { "role": "assistant", "content": [{ "type": "tool_use", "id": "cc", "name": "Bash", "input": {} }, { "type": "tool_use", "id": "multi", "name": "Bash", "input": {} }] },
            { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "cc", "content": [{ "type": "text", "text": big, "cache_control": { "type": "ephemeral" } }] },
                { "type": "tool_result", "tool_use_id": "multi", "is_error": true, "content": [{ "type": "text", "text": big }, { "type": "text", "text": big }] }
            ] },
            { "role": "assistant", "content": [{ "type": "redacted_thinking", "data": "abc" }, { "type": "tool_use", "id": "r1", "name": "Bash", "input": {} }] },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "r1", "content": big }] },
            { "role": "assistant", "content": [{ "type": "tool_use", "id": "r2", "name": "Bash", "input": {} }] },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "r2", "content": big }] },
            { "role": "assistant", "content": [{ "type": "tool_use", "id": "unfinished", "name": "Bash", "input": {} }] }
        ]
    });
    let (out, sent) = run(&e, Fmt::Anthropic, &body, "g");
    assert_eq!(out.new, 2, "{out:?}");
    let m = sent["messages"].as_array().unwrap();
    let orig = body["messages"].as_array().unwrap();
    for i in [0, 1, 2, 3, 4, 6, 7, 8, 9, 10] {
        assert_eq!(m[i], orig[i], "message {i} was touched");
    }
    let cc = &m[5]["content"][0];
    assert_eq!(cc["tool_use_id"], "cc");
    let cc_block = cc["content"][0].as_object().unwrap();
    assert_eq!(cc_block.keys().collect::<Vec<_>>(), vec!["type", "text", "cache_control"], "the same fields, in order");
    assert_eq!(cc_block["cache_control"], json!({ "type": "ephemeral" }), "the marker kept");
    assert!(cc_block["text"].as_str().unwrap().contains("[bcl: elided "), "its text shortened");
    let multi = &m[5]["content"][1];
    assert_eq!(multi["is_error"], true);
    assert_eq!(multi["content"].as_array().unwrap().len(), 2, "the same blocks");
    let stub = multi["content"][0]["text"].as_str().unwrap();
    assert!(stub.contains(&format!("elided {} bytes", big.len() * 2 + 1)), "{stub}");
    assert_eq!(multi["content"][1], json!({ "type": "text", "text": MORE_MARKER }));
}

#[test]
fn under_the_soft_limit_nothing_changes() {
    let e = Elider::new(ElideCfg { soft_limit_tokens: 1_000_000, ..small_cfg() }, Some(common::tmp_db("under")), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 3);
    for _ in 0..20 {
        s.exchange_with(5000, false);
    }
    let (out, _) = run(&e, Fmt::Anthropic, &s.body(), "g");
    assert_eq!(out.body, None, "the original bytes go");
    assert_eq!(out.held, Some("under_soft_limit"));
    assert!(out.eligible > 10);
    assert!(!e.store_exists(), "no store made for nothing");
}

/// The heart of it: a conversation that grows by an exchange per request, as a real one does.
#[test]
fn sticky_and_batched_across_a_growing_conversation() {
    for fmt in [Fmt::Anthropic, Fmt::Responses, Fmt::Chat] {
        let db = common::tmp_db("sticky");
        let cfg = ElideCfg { soft_limit_tokens: 20_000, keep_turns: 4, batch_tokens: 5_000, ..ElideCfg::default() };
        let e = Elider::new(cfg.clone(), Some(db.clone()), 1 << 30);
        let mut s = Synth::new(fmt, 11);
        let mut first_stub: HashMap<String, String> = HashMap::new();
        let mut prev: Option<Value> = None;
        let mut batches = 0;
        let mut last = Value::Null;
        for k in 0..160usize {
            s.exchange();
            if k.is_multiple_of(17) {
                s.user_says("how is it going?");
            }
            let body = s.body();
            let (out, sent) = run(&e, fmt, &body, "general");
            if let Some(b) = &out.body {
                // valid for the API: the same structure, ids and everything else
                only_results_changed(fmt, &body, &sent);
                assert!(b.len() == out.bytes_after);
            }
            if out.new > 0 {
                batches += 1;
                assert!(out.pending_tokens >= cfg.batch_tokens, "{fmt:?} request {k}: a batch below the threshold: {out:?}");
                assert!(out.est_tokens > cfg.soft_limit_tokens, "{fmt:?} request {k}: a batch under the soft limit");
            }
            // every result elided once is elided with the identical stub from then on
            for t in turns(fmt, &sent) {
                if let Some(text) = result_text(fmt, t) {
                    if text.contains("[bcl: elided ") {
                        let key = result_id(fmt, t);
                        let f = first_stub.entry(key).or_insert_with(|| text.clone());
                        assert_eq!(f, &text, "{fmt:?} request {k}: a stub changed");
                    }
                }
            }
            // between batches the earlier turns go byte for byte as before (the cache prefix holds)
            if let Some(p) = &prev {
                if out.new == 0 {
                    let (tp, tn) = (turns(fmt, p), turns(fmt, &sent));
                    let stable = tp.len() - 1; // the newest one carried the moving cache_control
                    for i in 0..stable {
                        assert_eq!(
                            serde_json::to_string(&tp[i]).unwrap(),
                            serde_json::to_string(&tn[i]).unwrap(),
                            "{fmt:?} request {k}: turn {i} changed with no new batch"
                        );
                    }
                }
            }
            prev = Some(sent.clone());
            last = body;
        }
        assert!(batches >= 3, "{fmt:?}: {batches} batches");
        assert!(!first_stub.is_empty());
        // a restart: a new engine on the same store gives the same bytes
        let (a, _) = run(&e, fmt, &last, "general");
        let e2 = Elider::new(cfg.clone(), Some(db), 1 << 30);
        let (b, _) = run(&e2, fmt, &last, "general");
        assert_eq!(a.body, b.body, "{fmt:?}: after a restart, the same request is elided byte for byte the same");
        assert_eq!(b.new, 0);
    }
}

#[test]
fn recall_pages_and_queries() {
    let e = Elider::new(small_cfg(), Some(common::tmp_db("recall")), 1 << 30);
    let big: String = (0..4000).map(|i| if i == 2500 { "FATAL: thermal runaway on hotend\n".to_string() } else { format!("tick {i} all nominal\n") }).collect();
    let mut s = Synth::new(Fmt::Anthropic, 5);
    let id = s.exchange_with(10, false);
    // replace the generated output with ours
    let last = s.items.last_mut().unwrap();
    last["content"][0]["content"] = Value::String(big.clone());
    assert_eq!(last["content"][0]["tool_use_id"], id.as_str());
    for _ in 0..3 {
        s.exchange_with(100, false);
    }
    let (out, sent) = run(&e, Fmt::Anthropic, &s.body(), "general");
    assert_eq!(out.new, 1);
    let stub = sent["messages"][2]["content"][0]["content"].as_str().unwrap();
    let fid = stub.split("recall id ").nth(1).unwrap().split(' ').next().unwrap();
    assert_eq!(fid, "F1/t2");
    let (p1, _) = recall::recall(&e, "general", &json!({ "id": fid }));
    assert!(p1.starts_with(&format!("[bcl_recall F1/t2 · {} bytes · page 1 of 5]\ntick 0 all nominal\n", big.len())), "{}", &p1[..120]);
    assert!(p1.ends_with("[more: call bcl_recall with id \"F1/t2\" and page 2]"));
    let mut all = String::new();
    for page in 1..=5 {
        let (p, err) = recall::recall(&e, "general", &json!({ "id": "F1", "page": page }));
        assert!(!err);
        let body = p.split_once("]\n").unwrap().1;
        all.push_str(body.split("\n[more: ").next().unwrap());
    }
    assert_eq!(all, big, "the pages are the original, all of it");
    let (q, _) = recall::recall(&e, "general", &json!({ "id": fid, "query": "thermal runaway" }));
    assert!(q.contains("1 matching passage") && q.contains("FATAL: thermal runaway") && q.contains("tick 2499") && q.len() < 400, "{q}");
    let (none, err) = recall::recall(&e, "general", &json!({ "id": fid, "query": "zebra" }));
    assert!(!err && none.contains("Nothing matches"));
    assert!(recall::recall(&e, "general", &json!({ "id": "F9" })).1);
    assert!(recall::recall(&e, "general", &json!({})).1);
}

#[test]
fn mcp_messages() {
    let e = Elider::new(small_cfg(), Some(common::tmp_db("mcp")), 1 << 30);
    let init = recall::handle_rpc(&e, "g", br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#).unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["serverInfo"]["name"], "bcl");
    assert!(recall::handle_rpc(&e, "g", br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
    let list = recall::handle_rpc(&e, "g", br#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#).unwrap();
    assert_eq!(list["result"]["tools"][0]["name"], "bcl_recall");
    assert_eq!(list["result"]["tools"][0]["inputSchema"]["required"], json!(["id"]));
    let call =
        recall::handle_rpc(&e, "g", br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bcl_recall","arguments":{"id":"F1"}}}"#).unwrap();
    assert_eq!(call["result"]["isError"], true, "nothing elided yet");
    assert_eq!(recall::handle_rpc(&e, "g", br#"{"jsonrpc":"2.0","id":4,"method":"nope"}"#).unwrap()["error"]["code"], -32601);
    assert_eq!(recall::handle_rpc(&e, "g", b"not json").unwrap()["error"]["code"], -32700);
}

#[test]
fn a_store_that_fails_means_the_original_goes() {
    // a fold store that can't be made: elision is skipped (the caller forwards the original)
    let e = Elider::new(small_cfg(), Some("/dev/null/cannot/folds.db".into()), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 9);
    for _ in 0..6 {
        s.exchange_with(5000, false);
    }
    let bytes = s.bytes();
    let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
    let r = e.apply(&mut c, "g", "g/x", bytes.len());
    assert!(r.is_err(), "{r:?}");
    assert_eq!(r.unwrap_err().0, reason::STORE_READ, "a fixed reason code");
}

/// The content of the result item a Synth just added (its last item), per format.
fn last_result(s: &mut Synth) -> &mut Value {
    let fmt = s.fmt;
    let last = s.items.last_mut().unwrap();
    match fmt {
        Fmt::Anthropic => &mut last["content"][0]["content"],
        Fmt::Responses => &mut last["output"],
        Fmt::Chat => &mut last["content"],
    }
}

/// A result of several text blocks (and, where the format has them, an image between) keeps its array: the same length,
/// the same types and keys, in place. The first text block holds the stub, the others the marker; the image is untouched.
#[test]
fn multi_block_results_keep_their_structure() {
    let big = |tag: &str| (0..120).map(|i| format!("{tag} row {i} {}\n", "z".repeat(30))).collect::<String>();
    let (a, b, c) = (big("alpha"), big("beta"), big("gamma"));
    for fmt in [Fmt::Anthropic, Fmt::Responses, Fmt::Chat] {
        let content = match fmt {
            Fmt::Anthropic => json!([
                { "type": "text", "text": a },
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo" } },
                { "type": "text", "text": b },
                { "type": "text", "text": c }
            ]),
            Fmt::Responses => json!([
                { "type": "input_text", "text": a },
                { "type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo" },
                { "type": "input_text", "text": b },
                { "type": "input_text", "text": c }
            ]),
            Fmt::Chat => json!([{ "type": "text", "text": a }, { "type": "text", "text": b }, { "type": "text", "text": c }]),
        };
        let e = Elider::new(small_cfg(), Some(common::tmp_db("multi")), 1 << 30);
        let mut s = Synth::new(fmt, 13);
        s.exchange_with(10, false);
        *last_result(&mut s) = content.clone();
        for _ in 0..3 {
            s.exchange_with(100, false);
        }
        let body = s.body();
        let (out, sent) = run(&e, fmt, &body, "general");
        assert_eq!(out.new, 1, "{fmt:?}: {out:?}");
        only_results_changed(fmt, &body, &sent);
        // where the result is, and its turn as the conversation counts it
        let ti = turns(fmt, &body).iter().position(|t| t.to_string().contains("alpha row 0")).unwrap();
        let got = match fmt {
            Fmt::Anthropic => &turns(fmt, &sent)[ti]["content"][0]["content"],
            Fmt::Responses => &turns(fmt, &sent)[ti]["output"],
            Fmt::Chat => &turns(fmt, &sent)[ti]["content"],
        };
        let joined = [a.as_str(), b.as_str(), c.as_str()].join("\n");
        let st = stub(&joined, 1, ti, &small_cfg());
        // golden: the expected array, block by block
        let mut expect = content.clone();
        let mut first = true;
        for blk in expect.as_array_mut().unwrap() {
            if blk.get("text").is_some() {
                blk["text"] = Value::String(if first { st.clone() } else { MORE_MARKER.to_string() });
                first = false;
            }
        }
        assert_eq!(got, &expect, "{fmt:?}");
        // the recall gives all of the text back
        let (r, err) = recall::recall(&e, "general", &json!({ "id": "F1" }));
        assert!(!err && r.ends_with(&joined), "{fmt:?}");
    }
}

/// A tool result whose content changed (same call id) gets a fold of its own: the earlier recall id still reads the
/// earlier text, and the earlier content coming back gets its earlier stub, byte for byte.
#[test]
fn a_changed_result_never_overwrites_an_earlier_fold() {
    for fmt in [Fmt::Anthropic, Fmt::Responses, Fmt::Chat] {
        let db = common::tmp_db("changed");
        let e = Elider::new(small_cfg(), Some(db.clone()), 1 << 30);
        let mut s = Synth::new(fmt, 17);
        s.exchange_with(6000, false);
        let first_text = last_result(&mut s).clone();
        for _ in 0..3 {
            s.exchange_with(100, false);
        }
        let v1 = s.body();
        let (o1, sent1) = run(&e, fmt, &v1, "general");
        assert_eq!(o1.new, 1);
        // the same call's content changes (a client rewrote it)
        let mut v2 = v1.clone();
        let ti = turns(fmt, &v1).iter().position(|t| result_text(fmt, t).is_some_and(|x| x.len() > 5000)).unwrap();
        let changed = Value::String("rewritten output\n".repeat(400));
        match fmt {
            Fmt::Anthropic => v2["messages"][ti]["content"][0]["content"] = changed.clone(),
            Fmt::Responses => v2["input"][ti]["output"] = changed.clone(),
            Fmt::Chat => v2["messages"][ti]["content"] = changed.clone(),
        }
        let (o2, sent2) = run(&e, fmt, &v2, "general");
        assert_eq!(o2.new, 1, "{fmt:?}: a new version, a new fold");
        assert!(result_text(fmt, &turns(fmt, &sent2)[ti]).unwrap().contains("recall id F2/"), "{fmt:?}");
        let (r1, _) = recall::recall(&e, "general", &json!({ "id": "F1" }));
        assert!(r1.ends_with(first_text.as_str().unwrap()), "{fmt:?}: F1 still reads the first version");
        let (r2, _) = recall::recall(&e, "general", &json!({ "id": "F2" }));
        assert!(r2.ends_with(changed.as_str().unwrap()), "{fmt:?}");
        // the first content again: the first stub, byte for byte, and no new fold; after a restart too
        let (o3, sent3) = run(&e, fmt, &v1, "general");
        assert_eq!((o3.new, o3.body.as_deref()), (0, o1.body.as_deref()), "{fmt:?}");
        assert_eq!(sent3, sent1);
        let e2 = Elider::new(small_cfg(), Some(db), 1 << 30);
        let (o4, _) = run(&e2, fmt, &v1, "general");
        assert_eq!(o4.body, o1.body, "{fmt:?}: the same bytes after a restart");
        let (o5, _) = run(&e2, fmt, &v2, "general");
        assert_eq!(o5.body, o2.body, "{fmt:?}");
    }
}

/// Any failure, including the store's while only the conversation's earlier stubs would apply, sends the original:
/// never a partly elided request.
#[test]
fn a_store_failure_with_earlier_stubs_sends_the_original() {
    let db = common::tmp_db("broken");
    let e = Elider::new(small_cfg(), Some(db.clone()), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 19);
    for _ in 0..6 {
        s.exchange_with(5000, false);
    }
    let (o, _) = run(&e, Fmt::Anthropic, &s.body(), "g");
    assert!(o.new > 0);
    // a restart finds the store unreadable: the earlier stubs can't be read, so nothing is applied
    drop(e);
    for ext in ["", "-wal", "-shm"] {
        let mut p = db.as_os_str().to_owned();
        p.push(ext);
        let _ = std::fs::remove_file(&p);
    }
    std::fs::write(&db, b"this is not a database, not at all, it is long enough to be read as a header ok").unwrap();
    let e = Elider::new(small_cfg(), Some(db.clone()), 1 << 30);
    let bytes = s.bytes();
    let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
    let conv = conversation_key(Some("g"), &c);
    assert_eq!(e.apply(&mut c, "g", &conv, bytes.len()), Err(bcl::elide::Skip(reason::STORE_READ)));
}

/// A new batch that can't be saved, with the conversation's earlier stubs in memory: the original goes, not those.
#[test]
fn a_failed_save_with_earlier_stubs_sends_the_original() {
    let db = common::tmp_db("busy");
    let cfg = ElideCfg { keep_turns: 2, ..small_cfg() };
    let e = Elider::new(cfg, Some(db.clone()), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 23);
    for _ in 0..5 {
        s.exchange_with(5000, false);
    }
    let (o, _) = run(&e, Fmt::Anthropic, &s.body(), "g");
    assert!(o.new > 0);
    for _ in 0..3 {
        s.exchange_with(5000, false);
    }
    // another writer holds the store: the save times out (busy), after the earlier stubs were found
    let other = rusqlite::Connection::open(&db).unwrap();
    other.execute_batch("BEGIN IMMEDIATE; INSERT INTO meta VALUES ('lock', 1);").unwrap();
    let bytes = s.bytes();
    let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
    let conv = conversation_key(Some("g"), &c);
    assert_eq!(e.apply(&mut c, "g", &conv, bytes.len()), Err(bcl::elide::Skip(reason::STORE_WRITE)));
    other.execute_batch("ROLLBACK;").unwrap();
    // free again: the batch goes through
    let (o, _) = run(&e, Fmt::Anthropic, &serde_json::from_slice(&bytes).unwrap(), "g");
    assert!(o.new > 0 && o.sticky > 0, "{o:?}");
}

#[test]
fn no_session_no_folds() {
    let e = Elider::new(small_cfg(), Some(common::tmp_db("nosession")), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 29);
    for _ in 0..6 {
        s.exchange_with(5000, false);
    }
    let bytes = s.bytes();
    let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
    assert_eq!(e.apply(&mut c, "", "x", bytes.len()), Err(bcl::elide::Skip(reason::NO_SESSION)));
    assert!(!e.store_exists());
}

/// A token model for the simulation: text at 3 bytes a token, a screenshot ~1,600 tokens whatever its base64 size.
fn model_tokens(turn: &Value) -> f64 {
    let s = turn.to_string();
    let images = s.matches("\"type\":\"image\"").count();
    let image_bytes: usize = images * "iVBORw0KGgo".len() * 12_000;
    (s.len() - image_bytes) as f64 / 3.0 + images as f64 * 1600.0
}

/// A realistic long G.A.R.T.H. session (sizes from data/bcl/requests.jsonl: ~1,200 tokens an exchange, a
/// screenshot now and then), one request per exchange, with the default settings. Prints what is sent with and
/// without elision, the batches, and the prompt cache's read share in each case.
/// `cargo test --release --test elide -- --ignored --nocapture tokens_saved`
#[test]
#[ignore]
fn tokens_saved_on_a_long_session() {
    let cfg = ElideCfg::default();
    let e = Elider::new(cfg.clone(), Some(common::tmp_db("sim")), 1 << 32);
    let mut s = Synth::new(Fmt::Anthropic, 2026);
    s.image_chance = 0.03;
    let (mut prev_plain, mut prev_sent): (Vec<Value>, Vec<Value>) = (vec![], vec![]);
    let mut batches = vec![];
    let (mut read_plain, mut total_plain, mut read_sent, mut total_sent) = (0.0, 0.0, 0.0, 0.0);
    let mut rebuild = 0.0;
    let mut rows = vec![];
    let mut max_sent: f64 = 0.0;
    for k in 1..=760usize {
        s.exchange();
        if k.is_multiple_of(25) {
            s.user_says("next thing, please");
        }
        let body = s.body();
        let (out, sent) = run(&e, Fmt::Anthropic, &body, "general");
        let plain: Vec<Value> = body["messages"].as_array().unwrap().clone();
        let sentm: Vec<Value> = sent["messages"].as_array().unwrap().clone();
        let tok = |ms: &[Value]| ms.iter().map(model_tokens).sum::<f64>();
        let (tp, ts) = (tok(&plain) + 3000.0, tok(&sentm) + 3000.0); // + system and tools
                                                                     // the API's usage, for calibration, as bcl would read it
        e.calibrate("general/x", out.bytes_after as u64, ts as u64);
        let conv = conversation_key(Some("general"), &Conversation::decode_bytes(Format::Anthropic, &serde_json::to_vec(&body).unwrap()).unwrap());
        e.calibrate(&conv, out.bytes_after as u64, ts as u64);
        // the cache reads the prefix identical to the last request's (minus its newest turn, which carried the marker)
        let same = |a: &[Value], b: &[Value]| a.iter().zip(b).take(a.len().saturating_sub(1)).take_while(|(x, y)| x == y).count();
        let (np, ns) = (same(&prev_plain, &plain), same(&prev_sent, &sentm));
        read_plain += tok(&plain[..np]) + 3000.0;
        total_plain += tp;
        read_sent += tok(&sentm[..ns]) + 3000.0;
        total_sent += ts;
        if out.new > 0 {
            batches.push((k, out.new, ts as u64));
            rebuild += tok(&sentm[ns..]);
        }
        max_sent = max_sent.max(ts);
        if k.is_multiple_of(100) || out.new > 0 && batches.len() <= 3 {
            rows.push(format!(
                "exchange {k:>4}: without bcl {:>7.0} tokens | with elision {:>7.0} tokens | elided {:>4} (new {:>3})",
                tp,
                ts,
                out.new + out.sticky,
                out.new
            ));
        }
        prev_plain = plain;
        prev_sent = sentm;
    }
    for r in &rows {
        println!("{r}");
    }
    println!("batches: {} {:?}", batches.len(), batches.iter().map(|b| b.0).collect::<Vec<_>>());
    println!("largest request with elision: {max_sent:.0} tokens");
    println!(
        "cache-read share over the session: without {:.3}, with elision {:.3}; tokens sent: without {:.1} M, with {:.1} M ({:.0}% less); rebuilt by batches {:.2} M",
        read_plain / total_plain,
        read_sent / total_sent,
        total_plain / 1e6,
        total_sent / 1e6,
        100.0 * (1.0 - total_sent / total_plain),
        rebuild / 1e6
    );
}

/// Two engines on one store (as two requests of one conversation at once would be): the second reuses the first's
/// elisions, numbers and stubs, instead of numbering the same results again.
#[test]
fn a_second_request_at_once_reuses_the_first_ones_elisions() {
    let db = common::tmp_db("race");
    let a = Elider::new(small_cfg(), Some(db.clone()), 1 << 30);
    let b = Elider::new(small_cfg(), Some(db), 1 << 30);
    let mut s = Synth::new(Fmt::Anthropic, 4);
    for _ in 0..8 {
        s.exchange_with(5000, false);
    }
    let body = s.body();
    let bytes = serde_json::to_vec(&body).unwrap();
    let conv = conversation_key(Some("g"), &Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap());
    // b has looked (under the soft limit): it remembers that the conversation had no elisions
    let early = b.apply(&mut Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap(), "g", &conv, 1).unwrap();
    assert_eq!(early.held, Some("under_soft_limit"));
    let (oa, sa) = run(&a, Fmt::Anthropic, &body, "g");
    let mut c = Conversation::decode_bytes(Format::Anthropic, &bytes).unwrap();
    let ob = b.apply(&mut c, "g", &conv, bytes.len()).unwrap();
    assert_eq!((oa.new, ob.new, ob.sticky), (6, 0, 6), "{oa:?} {ob:?}");
    assert_eq!(serde_json::from_slice::<Value>(ob.body.as_ref().unwrap()).unwrap(), sa, "the same bytes from both");
}

fn try_run(e: &Elider, fmt: Fmt, body: &Value, session: &str) -> Result<(Outcome, Value), bcl::elide::Skip> {
    let bytes = serde_json::to_vec(body).unwrap();
    let mut c = Conversation::decode_bytes(format(fmt), &bytes).unwrap();
    let conv = conversation_key(Some(session), &c);
    let out = e.apply(&mut c, session, &conv, bytes.len())?;
    let sent = match &out.body {
        Some(b) => serde_json::from_slice(b).expect("the elided body is JSON"),
        None => body.clone(),
    };
    Ok((out, sent))
}

/// Every fold number named by a stub in a body.
fn stub_ids(body: &Value) -> Vec<i64> {
    let s = body.to_string();
    s.split("recall id F").skip(1).map(|t| t.chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap()).collect()
}

/// Golden, per format: a multi-block result whose text blocks carry `cache_control` or unknown fields. Each text
/// block's `text` (and only that) is replaced; every field, the block count and order, and key order stay.
#[test]
fn text_blocks_with_extra_fields_are_shortened_in_place() {
    let big = |tag: &str| (0..120).map(|i| format!("{tag} row {i} {}\n", "q".repeat(30))).collect::<String>();
    let (a, b, c) = (big("alpha"), big("beta"), big("gamma"));
    let eph = json!({ "type": "ephemeral" });
    for fmt in [Fmt::Anthropic, Fmt::Responses, Fmt::Chat] {
        let content = match fmt {
            Fmt::Anthropic => json!([
                { "type": "text", "text": a, "cache_control": eph },
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo" } },
                { "cache_control": eph, "type": "text", "text": b, "x_unknown": [1, 2] },
                { "type": "text", "text": c }
            ]),
            Fmt::Responses => json!([
                { "type": "input_text", "text": a, "cache_control": eph },
                { "type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo", "detail": "auto" },
                { "type": "input_text", "x_unknown": "k", "text": b },
                { "type": "input_text", "text": c, "cache_control": eph }
            ]),
            Fmt::Chat => json!([
                { "type": "text", "text": a, "cache_control": eph },
                { "type": "text", "text": b },
                { "x_unknown": true, "type": "text", "text": c, "cache_control": eph }
            ]),
        };
        let e = Elider::new(small_cfg(), Some(common::tmp_db("extra")), 1 << 30);
        let mut s = Synth::new(fmt, 31);
        s.exchange_with(10, false);
        *last_result(&mut s) = content.clone();
        for _ in 0..3 {
            s.exchange_with(100, false);
        }
        let body = s.body();
        let (out, sent) = run(&e, fmt, &body, "general");
        assert_eq!(out.new, 1, "{fmt:?}: {out:?}");
        only_results_changed(fmt, &body, &sent);
        let ti = turns(fmt, &body).iter().position(|t| t.to_string().contains("alpha row 0")).unwrap();
        let got = match fmt {
            Fmt::Anthropic => &turns(fmt, &sent)[ti]["content"][0]["content"],
            Fmt::Responses => &turns(fmt, &sent)[ti]["output"],
            Fmt::Chat => &turns(fmt, &sent)[ti]["content"],
        };
        let joined = [a.as_str(), b.as_str(), c.as_str()].join("\n");
        let st = stub(&joined, 1, ti, &small_cfg());
        let mut expect = content.clone();
        let mut first = true;
        for blk in expect.as_array_mut().unwrap() {
            if blk.get("text").is_some() {
                blk["text"] = Value::String(if first { st.clone() } else { MORE_MARKER.to_string() });
                first = false;
            }
        }
        // byte for byte, so the key order is held too
        assert_eq!(serde_json::to_string(got).unwrap(), serde_json::to_string(&expect).unwrap(), "{fmt:?}");
        let (r, err) = recall::recall(&e, "general", &json!({ "id": "F1" }));
        assert!(!err && r.ends_with(&joined), "{fmt:?}");
        // the marker moved off the block (as a client moves it): the same fold, the same stub
        let mut moved = body.clone();
        let res = match fmt {
            Fmt::Anthropic => &mut moved["messages"][ti]["content"][0]["content"],
            Fmt::Responses => &mut moved["input"][ti]["output"],
            Fmt::Chat => &mut moved["messages"][ti]["content"],
        };
        for blk in res.as_array_mut().unwrap() {
            blk.as_object_mut().unwrap().shift_remove("cache_control");
        }
        let (o2, sent2) = run(&e, fmt, &moved, "general");
        assert_eq!((o2.new, o2.sticky), (0, 1), "{fmt:?}: {o2:?}");
        assert!(sent2.to_string().contains("recall id F1/"), "{fmt:?}");
    }
}

/// A fold larger than the store's cap: refused, so the request goes as it came (store_write_failed), and nothing is
/// left in the store to name.
#[test]
fn an_oversize_fold_fails_open() {
    let cap = 64 * 1024;
    let e = Elider::new(small_cfg(), Some(common::tmp_db("oversize")), cap);
    let mut s = Synth::new(Fmt::Anthropic, 37);
    s.exchange_with(10, false);
    *last_result(&mut s) = Value::String("huge line of output\n".repeat(5000));
    for _ in 0..3 {
        s.exchange_with(100, false);
    }
    let r = try_run(&e, Fmt::Anthropic, &s.body(), "g");
    assert_eq!(r.err(), Some(bcl::elide::Skip(reason::STORE_WRITE)));
    let (got, err) = recall::recall(&e, "g", &json!({ "id": "F1" }));
    assert!(err && got.contains("No fold"), "{got}");
    // and again on the next request: never a partly elided one
    assert_eq!(try_run(&e, Fmt::Anthropic, &s.body(), "g").err(), Some(bcl::elide::Skip(reason::STORE_WRITE)));
}

/// The store's cap far below what a growing conversation elides: batches prune older folds that the same request (or
/// another conversation's) still names. Every elided request that goes names only folds that are in the store; the
/// others fail open with a fixed code; the file never passes the cap.
#[test]
fn an_oversized_batch_fails_open_never_dangling() {
    let db = common::tmp_db("dangling");
    let cap = 160 * 1024;
    // no grace window: any fold not in this batch may go (so a stub from memory can dangle, and is caught)
    let e = Elider::new(small_cfg(), Some(db.clone()), cap).with_grace_ms(0);
    let disk = |p: &std::path::Path| {
        let len = |x: std::path::PathBuf| std::fs::metadata(x).map(|m| m.len()).unwrap_or(0);
        let mut w = p.as_os_str().to_owned();
        w.push("-wal");
        len(p.to_path_buf()) + len(w.into())
    };
    let (mut a, mut b) = (Synth::new(Fmt::Anthropic, 41), Synth::new(Fmt::Anthropic, 43));
    let (mut sent_elided, mut failed_open) = (0, HashMap::<&str, usize>::new());
    for k in 0..60 {
        a.exchange_with(6000, false);
        if k % 2 == 0 {
            b.exchange_with(6000, false);
        }
        for (sess, synth) in [("a", &mut a), ("b", &mut b)] {
            match try_run(&e, Fmt::Anthropic, &synth.body(), sess) {
                Ok((out, sent)) => {
                    if out.body.is_some() {
                        sent_elided += 1;
                        for no in stub_ids(&sent) {
                            let (got, err) = recall::recall(&e, sess, &json!({ "id": format!("F{no}") }));
                            assert!(!err, "request {k} of {sess}: F{no} dangles: {}", &got[..got.len().min(120)]);
                        }
                    }
                }
                Err(bcl::elide::Skip(code)) => {
                    assert!([reason::UNRESOLVED, reason::STORE_WRITE].contains(&code), "{code}");
                    *failed_open.entry(code).or_default() += 1;
                }
            }
            assert!(disk(&db) <= cap, "request {k}: {} bytes on disk", disk(&db));
        }
    }
    assert!(sent_elided > 5, "elision worked while it fit: {sent_elided}");
    assert!(failed_open.get(reason::UNRESOLVED).copied().unwrap_or(0) > 0, "a pruned stub was caught: {failed_open:?}");
}

/// Another conversation's batch prunes this one's folds: its next request (earlier stubs only) fails open, and the one
/// after elides those results afresh under new numbers.
#[test]
fn a_stub_pruned_by_another_conversation_fails_open_then_recovers() {
    let db = common::tmp_db("recover");
    let cap = 72 * 1024;
    // no grace window, as if a's folds were held long ago: b's batch may prune them
    let e = Elider::new(small_cfg(), Some(db), cap).with_grace_ms(0);
    let mut a = Synth::new(Fmt::Anthropic, 47);
    for _ in 0..6 {
        a.exchange_with(3000, false);
    }
    let (oa, sa) = try_run(&e, Fmt::Anthropic, &a.body(), "a").unwrap();
    assert!(oa.new > 0);
    let first_ids = stub_ids(&sa);
    // b elides enough to push a's folds out
    let mut b = Synth::new(Fmt::Anthropic, 53);
    for _ in 0..10 {
        b.exchange_with(3000, false);
    }
    let (ob, _) = try_run(&e, Fmt::Anthropic, &b.body(), "b").unwrap();
    assert!(ob.new > 0);
    assert!(first_ids.iter().any(|no| recall::recall(&e, "a", &json!({ "id": format!("F{no}") })).1), "some of a's folds were pruned");
    // a's same request: its stubs are from memory, one is gone, so the original goes
    assert_eq!(try_run(&e, Fmt::Anthropic, &a.body(), "a").err(), Some(bcl::elide::Skip(reason::UNRESOLVED)));
    // then it reloads, elides afresh, and every id it sends is there
    let (o2, s2) = try_run(&e, Fmt::Anthropic, &a.body(), "a").unwrap();
    assert!(o2.new > 0, "{o2:?}");
    for no in stub_ids(&s2) {
        assert!(!recall::recall(&e, "a", &json!({ "id": format!("F{no}") })).1, "F{no}");
    }
}

/// Every fold in the store made and held an hour earlier, as if its requests were long done.
fn age_all(db: &std::path::Path) {
    let c = rusqlite::Connection::open(db).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    c.execute("UPDATE folds SET created = created - 3600000, used = used - 3600000", []).unwrap();
}

fn recalls(e: &Elider, sess: &str, ids: &[i64]) -> Vec<i64> {
    ids.iter().copied().filter(|no| recall::recall(e, sess, &json!({ "id": format!("F{no}") })).1).collect()
}

/// Finding 3, the race: request A is checked (its stubs all name folds in the store) and goes upstream; before the
/// model recalls one, request B's batch needs room. A's folds were made long ago, but A holds them now: B may not prune
/// them, so B's batch is refused (it goes as it came) and every id A sent still recalls. With no grace window (the
/// old behaviour) the same steps leave A with dangling ids: the test would catch the race.
#[test]
fn a_batch_never_prunes_the_folds_of_a_request_in_flight() {
    for grace in [None, Some(0)] {
        let db = common::tmp_db("inflight");
        let cap = 72 * 1024;
        let mut e = Elider::new(small_cfg(), Some(db.clone()), cap);
        if let Some(g) = grace {
            e = e.with_grace_ms(g);
        }
        let mut a = Synth::new(Fmt::Anthropic, 47);
        for _ in 0..6 {
            a.exchange_with(3000, false);
        }
        let (oa, _) = try_run(&e, Fmt::Anthropic, &a.body(), "a").unwrap();
        assert!(oa.new > 0);
        age_all(&db);
        // A again: earlier stubs only, checked and held; this is the body in flight
        let (oa2, in_flight) = try_run(&e, Fmt::Anthropic, &a.body(), "a").unwrap();
        assert_eq!((oa2.new, oa2.sticky), (0, oa.new));
        let ids = stub_ids(&in_flight);
        assert!(!ids.is_empty());
        // B, meanwhile: a batch that only fits by pruning A's folds
        let mut b = Synth::new(Fmt::Anthropic, 53);
        for _ in 0..10 {
            b.exchange_with(3000, false);
        }
        let rb = try_run(&e, Fmt::Anthropic, &b.body(), "b");
        let dangling = recalls(&e, "a", &ids);
        match grace {
            None => {
                assert_eq!(rb.err(), Some(bcl::elide::Skip(reason::STORE_WRITE)), "B's new batch is refused instead");
                assert!(dangling.is_empty(), "A's in-flight ids dangle: {dangling:?}");
            }
            Some(_) => {
                assert!(rb.is_ok());
                assert!(!dangling.is_empty(), "without the window the race is real (the test can see it)");
            }
        }
    }
}

/// The race with real threads: two conversations on one engine, each request checked and then (after the other's
/// request has run, as if in flight meanwhile) every id it sent recalled. The store's cap is small, so batches press
/// on it the whole time; no id ever dangles, and the file never passes the cap.
#[test]
fn two_requests_at_once_never_leave_dangling_ids() {
    let db = common::tmp_db("threads");
    let cap = 160 * 1024;
    let e = std::sync::Arc::new(Elider::new(small_cfg(), Some(db.clone()), cap));
    let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
    let refused = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let threads: Vec<_> = [("a", 61u64), ("b", 67u64)]
        .into_iter()
        .map(|(sess, seed)| {
            let (e, gate, refused, db) = (e.clone(), gate.clone(), refused.clone(), db.clone());
            std::thread::spawn(move || {
                let mut s = Synth::new(Fmt::Anthropic, seed);
                let mut sent = 0;
                for k in 0..40 {
                    s.exchange_with(6000, false);
                    if k == 20 && sess == "a" {
                        age_all(&db); // half way: everything made so far is long done, unless held again
                    }
                    gate.wait();
                    let r = try_run(&e, Fmt::Anthropic, &s.body(), sess);
                    gate.wait(); // the other request has run too, while this one was "in flight"
                    match r {
                        Ok((out, body)) => {
                            if out.body.is_some() {
                                sent += 1;
                                let d = recalls(&e, sess, &stub_ids(&body));
                                assert!(d.is_empty(), "{sess} request {k}: dangling {d:?}");
                            }
                        }
                        Err(bcl::elide::Skip(code)) => {
                            assert!([reason::STORE_WRITE, reason::UNRESOLVED].contains(&code), "{code}");
                            refused.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        }
                    }
                }
                sent
            })
        })
        .collect();
    let sent: Vec<usize> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    assert!(sent.iter().all(|&n| n > 5), "elision worked: {sent:?}");
    assert!(refused.load(std::sync::atomic::Ordering::Relaxed) > 0, "the cap pressed");
    let len = |p: std::path::PathBuf| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let mut w = db.as_os_str().to_owned();
    w.push("-wal");
    assert!(len(db.clone()) + len(w.into()) <= cap);
}

/// Finding 1: a store that can't be brought under its cap when it opens is given up: every request goes as it came
/// with one fixed code, for the rest of the process, and recall says the store can't be read.
#[test]
fn a_store_that_cant_keep_its_cap_turns_elision_off() {
    let e = Elider::new(small_cfg(), Some(common::tmp_db("unavailable")), 1024);
    let mut a = Synth::new(Fmt::Anthropic, 71);
    for _ in 0..6 {
        a.exchange_with(3000, false);
    }
    for _ in 0..3 {
        assert_eq!(try_run(&e, Fmt::Anthropic, &a.body(), "a").err(), Some(bcl::elide::Skip(reason::STORE_UNAVAILABLE)));
        assert!(e.store_unavailable());
    }
    assert!(recall::recall(&e, "a", &json!({ "id": "F1" })).1);
}
