//! `bcl_recall`: one MCP tool, served by bcl itself at `/__bcl/mcp` (MCP's streamable HTTP transport, answered with
//! plain JSON: no server-sent events are needed for one tool). It gives back what elision took out of a request.
//!
//! A caller reads only its own session's folds. The session is the HQ channel (`x-bcl-session`): one channel is one
//! operator conversation, so a later Claude Code process of the same channel may read what an earlier one's requests
//! had folded, and no other channel can. proxy.rs checks the caller's bearer token against the channel's before
//! anything here runs; without HQ's secret, recall is off.

use crate::elide::Elider;
use crate::store::Found;
use serde_json::{json, Value};

/// The most text one call returns, in characters.
pub const PAGE_CHARS: usize = 20_000;
/// Lines of context around a matching line.
const CONTEXT: usize = 2;

const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// A fold id as the stub writes it (`F12/t57`), or just its number (`F12`, `12`).
pub fn parse_id(s: &str) -> Option<i64> {
    let s = s.trim();
    let head = s.split('/').next()?;
    let n = head.strip_prefix(['F', 'f']).unwrap_or(head);
    n.parse::<i64>().ok().filter(|n| *n > 0)
}

/// The pages of a text: at most `cap` characters each, cut at a line end when one is in the page's last fifth.
pub fn pages(text: &str, cap: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let end = rest.char_indices().nth(cap).map_or(rest.len(), |(i, _)| i);
        let mut cut = end;
        if end < rest.len() {
            if let Some(nl) = rest[..end].rfind('\n') {
                if nl + 1 >= end - end / 5 {
                    cut = nl + 1;
                }
            }
        }
        out.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    if out.is_empty() {
        out.push("");
    }
    out
}

/// The query's words: lower case, two characters or more.
fn terms(query: &str) -> Vec<String> {
    let mut t: Vec<String> = query
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}'))
        .map(|w| w.trim_matches(|c: char| matches!(c, '.' | ':' | '!' | '?')).to_lowercase())
        .filter(|w| w.chars().count() >= 2)
        .collect();
    t.sort();
    t.dedup();
    t
}

/// The passages of `text` that match the query: the best lines first, each with a little context, until the cap, then
/// shown in their order with line numbers (overlapping ones joined). A line scores by the query's words it holds,
/// rarer words counting for more (a word on most lines says little), and the whole phrase for most. Returns the
/// passages and how many places match at all.
pub fn search(text: &str, query: &str, cap: usize) -> (String, usize) {
    let words = terms(query);
    let phrase = query.trim().to_lowercase();
    if words.is_empty() {
        return (String::new(), 0);
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let lower: Vec<String> = lines.iter().map(|l| l.to_lowercase()).collect();
    let n_lines = lines.len() as f64;
    let df: Vec<f64> = words.iter().map(|w| lower.iter().filter(|l| l.contains(w.as_str())).count() as f64).collect();
    let weight: Vec<f64> = df.iter().map(|&d| if d == 0.0 { 0.0 } else { (1.0 + n_lines / d).ln() }).collect();
    let top = weight.iter().sum::<f64>();
    let mut scored: Vec<(usize, f64)> = lower
        .iter()
        .enumerate()
        .filter_map(|(i, l)| {
            let s: f64 = words.iter().zip(&weight).filter(|(w, _)| l.contains(w.as_str())).map(|(_, x)| x).sum();
            let whole = phrase.contains(' ') && l.contains(&phrase);
            (s > 0.0).then_some((i, s + if whole { top } else { 0.0 }))
        })
        .collect();
    // how many places match: matching lines, those that touch counted once
    let n = scored.iter().enumerate().filter(|(k, (i, _))| *k == 0 || scored[k - 1].0 + 2 * CONTEXT + 1 < *i).count();
    scored.sort_by(|x, y| y.1.total_cmp(&x.1).then(x.0.cmp(&y.0)));
    let span = |i: usize| (i.saturating_sub(CONTEXT), (i + CONTEXT).min(lines.len() - 1));
    let len = |(a, b): (usize, usize)| lines[a..=b].iter().map(|l| l.chars().count() + 1).sum::<usize>() + 24;
    let mut wins: Vec<(usize, usize)> = Vec::new();
    let mut used = 0usize;
    for (i, _) in scored {
        let w = span(i);
        if wins.iter().any(|&(a, b)| w.0 <= b && a <= w.1) {
            // overlaps one already chosen: join them (it costs only the new lines)
            let k = wins.iter().position(|&(a, b)| w.0 <= b && a <= w.1).expect("an overlap");
            let joined = (wins[k].0.min(w.0), wins[k].1.max(w.1));
            let extra = len(joined).saturating_sub(len(wins[k]));
            if used + extra > cap {
                continue;
            }
            used += extra;
            wins[k] = joined;
            continue;
        }
        let l = len(w);
        if used + l > cap {
            if wins.is_empty() {
                wins.push(w); // one passage, cut below, rather than nothing
            }
            continue;
        }
        used += l;
        wins.push(w);
    }
    wins.sort();
    // a join may have reached a neighbour: shown once
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for w in wins {
        match merged.last_mut() {
            Some(m) if w.0 <= m.1 + 1 => m.1 = m.1.max(w.1),
            _ => merged.push(w),
        }
    }
    let mut out = String::new();
    for (a, b) in merged {
        out.push_str(&format!("--- lines {}-{} ---\n", a + 1, b + 1));
        out.push_str(&lines[a..=b].join("\n"));
        out.push('\n');
    }
    if out.chars().count() > cap {
        out = out.chars().take(cap).collect();
    }
    (out, n)
}

/// The tool's answer to one call, as MCP content blocks: an elided image comes back as an image (with a line of
/// text), anything else as text. And whether it is an error.
pub fn recall_content(elider: &Elider, session: &str, args: &Value) -> (Vec<Value>, bool) {
    if let Some(no) = args.get("id").and_then(Value::as_str).and_then(parse_id) {
        let image = elider
            .store_exists()
            .then(|| elider.with_store(|s| s.call_id_of(session, no)).ok().flatten())
            .flatten()
            .is_some_and(|id| id.starts_with(crate::fold::IMAGE_PREFIX));
        if image {
            if let Ok(Found::Original { turn, text }) = elider.with_store(|s| s.recall(session, no)) {
                let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if let (Some(m), Some(d)) = (v.get("media_type").and_then(Value::as_str), v.get("data").and_then(Value::as_str)) {
                    let head = format!("[bcl_recall F{no}/t{turn} · the image elided from turn {turn} ({m}, {} KB)]", d.len().div_ceil(1024));
                    return (vec![json!({ "type": "text", "text": head }), json!({ "type": "image", "data": d, "mimeType": m })], false);
                }
            }
        }
    }
    let (text, is_error) = recall(elider, session, args);
    (vec![json!({ "type": "text", "text": text })], is_error)
}

/// The tool's answer to one call: text for the model, and whether it is an error.
pub fn recall(elider: &Elider, session: &str, args: &Value) -> (String, bool) {
    let Some(raw_id) = args.get("id").and_then(Value::as_str) else {
        return ("bcl_recall needs an id, such as \"F3/t57\", from an elision note.".into(), true);
    };
    let Some(no) = parse_id(raw_id) else {
        return (format!("\"{}\" is not a fold id: they look like F3/t57.", raw_id.chars().take(40).collect::<String>()), true);
    };
    let id = format!("F{no}");
    if !elider.store_exists() {
        return (format!("No fold {id} in this session."), true);
    }
    let found = match elider.with_store(|s| s.recall(session, no)) {
        Ok(f) => f,
        Err(_) => return ("bcl's fold store can't be read just now.".into(), true),
    };
    let (turn, text) = match found {
        Found::Missing => return (format!("No fold {id} in this session."), true),
        Found::Pruned => {
            return (
                format!("The original of {id} was pruned from bcl's fold store to keep it under its size cap. Only the note in the conversation remains."),
                true,
            )
        }
        Found::Original { turn, text } => (turn, text),
    };
    let full_id = format!("{id}/t{turn}");
    // A fold of turns keeps them exactly as the client sent them (a JSON array of the turns' own bytes). `exact` gives
    // those bytes, paged; otherwise they are read through a view of every field, as plain text.
    let exact = args.get("exact").and_then(Value::as_bool).unwrap_or(false);
    let folded = elider.with_store(|s| s.call_id_of(session, no)).ok().flatten().is_some_and(|c| c.starts_with(crate::fold::FOLD_PREFIX));
    let text = match (folded && !exact).then(|| crate::fold::view(&text, turn.max(0) as usize)).flatten() {
        Some(v) => v,
        None => text,
    };
    if let Some(q) = args.get("query").and_then(Value::as_str).filter(|q| !q.trim().is_empty()) {
        let (found, n) = search(&text, q, PAGE_CHARS);
        if n == 0 {
            return (
                format!(
                    "[bcl_recall {full_id} · {} bytes] Nothing matches that query. Try other words, or call without a query for the whole text.",
                    text.len()
                ),
                false,
            );
        }
        return (format!("[bcl_recall {full_id} · {} bytes · {n} matching passage(s)]\n{found}", text.len()), false);
    }
    let ps = pages(&text, PAGE_CHARS);
    let page = args.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
    if page > ps.len() {
        return (format!("{full_id} has {} page(s).", ps.len()), true);
    }
    let mut out = format!("[bcl_recall {full_id} · {} bytes · page {page} of {}]\n{}", text.len(), ps.len(), ps[page - 1]);
    if page < ps.len() {
        out.push_str(&format!("\n[more: call bcl_recall with id \"{full_id}\" and page {}]", page + 1));
    }
    (out, false)
}

fn tool() -> Value {
    json!({
        "name": "bcl_recall",
        "description": "Read what bcl took out of earlier in this conversation to keep it small: elided tool output (notes such as [bcl: elided ... recall id F3/t57]), folded turns ([bcl fold F12: ...], whose original turns come back in full, every block as plain text) and elided images ([bcl: image elided ... F40/t9], which come back as the image). Without a query you get the original text, 20,000 characters a page (ask for the next page with page). With a query you get only the passages that contain its words, with line numbers. With exact: true, a fold gives its turns' original JSON byte for byte (images included).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": { "type": "string", "description": "The id from the elision note, such as F3/t57." },
                "query": { "type": "string", "description": "Words to look for; only the matching passages come back." },
                "page": { "type": "integer", "minimum": 1, "description": "Which page of the full text (without a query). Default 1." },
                "exact": { "type": "boolean", "description": "For a fold: its turns' original JSON, byte for byte, instead of the readable text. Default false." }
            },
            "required": ["id"],
            "additionalProperties": false
        },
        "annotations": { "readOnlyHint": true, "openWorldHint": false }
    })
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// One JSON-RPC message to the MCP endpoint. None: a notification (answered 202 with no body).
pub fn handle_rpc(elider: &Elider, session: &str, body: &[u8]) -> Option<Value> {
    let Ok(msg) = serde_json::from_slice::<Value>(body) else { return Some(error(Value::Null, -32700, "parse error")) };
    let Some(o) = msg.as_object() else { return Some(error(Value::Null, -32600, "one JSON-RPC request object, please")) };
    let method = o.get("method").and_then(Value::as_str).unwrap_or("");
    let id = o.get("id").cloned()?; // none: a notification (notifications/initialized and the like)
    if method.is_empty() {
        return Some(error(id, -32600, "no method")); // a response to us: we send no requests
    }
    let params = o.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let v = PROTOCOL_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOL_VERSIONS[1]);
            json!({
                "protocolVersion": v,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "bcl", "version": crate::proxy::VERSION },
                "instructions": "bcl keeps long conversations small by eliding old tool output and images and by folding old turns into summaries. A note such as [bcl: elided N bytes · recall id F3/t57 ...], [bcl: image elided ...] or [bcl fold F12: ...] marks each one; call bcl_recall with its id to read the original, or with a query for just the matching passages."
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": [tool()] }),
        "tools/call" => {
            if params.get("name").and_then(Value::as_str) != Some("bcl_recall") {
                return Some(error(id, -32602, "unknown tool"));
            }
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            let (content, is_error) = recall_content(elider, session, &args);
            json!({ "content": content, "isError": is_error })
        }
        _ => return Some(error(id, -32601, "method not found")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        assert_eq!(parse_id("F12/t57"), Some(12));
        assert_eq!(parse_id(" f3 "), Some(3));
        assert_eq!(parse_id("7"), Some(7));
        assert_eq!(parse_id("F0"), None);
        assert_eq!(parse_id("x"), None);
    }

    #[test]
    fn paging_covers_the_text_exactly() {
        let text: String = (0..3000).map(|i| format!("row {i}\n")).collect();
        let ps = pages(&text, 1000);
        assert_eq!(ps.concat(), text);
        assert!(ps.iter().all(|p| p.chars().count() <= 1000));
        assert!(ps[..ps.len() - 1].iter().all(|p| p.ends_with('\n')), "cut at line ends");
        let wide = "é".repeat(2500);
        let ps = pages(&wide, 1000);
        assert_eq!(ps.len(), 3);
        assert_eq!(ps.concat(), wide);
        assert_eq!(pages("", 10), vec![""]);
    }

    #[test]
    fn search_finds_passages_in_order_with_context() {
        let mut text: String = (0..1000).map(|i| format!("noise line {i}\n")).collect();
        text = text.replace("noise line 500\n", "ERROR: disk full on /dev/sdb\n").replace("noise line 900\n", "warning: disk at 91%\n");
        let (out, n) = search(&text, "disk error", 20_000);
        assert_eq!(n, 2);
        assert!(out.contains("--- lines 499-503 ---"), "{out}");
        assert!(out.find("disk full").unwrap() < out.find("disk at 91%").unwrap(), "in document order");
        assert!(out.contains("noise line 498") && !out.contains("noise line 497"));
        // the cap keeps the best passage first
        let (small, _) = search(&text, "disk error", 120);
        assert!(small.contains("disk full") && !small.contains("91%"), "{small}");
        assert_eq!(search(&text, "nothinglikethis", 1000).1, 0);
    }

    #[test]
    fn a_word_on_every_line_doesnt_bury_the_one_that_matters() {
        // "bed" and "22" (in "220") are on nearly every line, as in a long printer log; one line has them all
        let mut text: String = (0..6000).map(|i| format!("bed temp 220 ok status {i}\n")).collect();
        text = text.replace("bed temp 220 ok status 4321\n", "Decided: the bed temperature for job 22 stays at 246 C.\n");
        let (out, _) = search(&text, "bed temperature job 22", 20_000);
        assert!(out.contains("job 22 stays at 246 C"), "{}", &out[..out.len().min(300)]);
        assert!(out.chars().count() <= 20_000);
    }
}
