//! The conversation key of a request too big to buffer (over `--max-inspect-bytes`), read as it streams through.
//!
//! The key (session.rs) is a hash of the system prompt and the first user turn, which sit near the start of a
//! conversation however long it has grown. So bcl keeps only those values as the body goes by, wherever they are in
//! it: a small resumable JSON scanner walks the bytes, and copies out the top-level `system` / `instructions` value
//! and the `messages` / `input` items up to and including the first user turn. Everything else is passed over, not
//! kept. The scanner stops as soon as it has all it needs (for chat completions, at the first user message; for the
//! others, once the system field has also been seen, or at the end of the body).
//!
//! The bound: at most `CAPTURE_LIMIT` (8 MiB) of copied values per request. A system prompt and first user turn
//! larger than that together (or, for a compressed body, not within its first `ENCODED_PREFIX_LIMIT` bytes) leave
//! the key made from what was complete, and the log line says `"conv_partial": true`. The key is then still stable
//! across one conversation's requests, just not equal to the key a buffered request of it gets.
//!
//! The same conversation gives the same key whether it was buffered or streamed: the copied values are put back
//! together as a JSON object and hashed by the same code.

use crate::adapters::{Conversation, Format};
use crate::session::conversation_key;
use crate::usage::Decoder;
use serde_json::{Map, Value};

/// The most bytes of a top-level member name kept as written. The names that matter ("instructions" the longest, 12
/// characters) take at most 72 bytes even with every character escaped as `\uXXXX`; a longer name is none of them.
const RAW_KEY_LIMIT: usize = 128;

/// The most bytes of copied values kept for one request.
pub const CAPTURE_LIMIT: usize = 8 << 20;
/// For a body in an encoding bcl can't decode as it streams (zstd), the compressed prefix it keeps and decodes at the
/// end, and the most it decodes from that.
pub const ENCODED_PREFIX_LIMIT: usize = 8 << 20;
const DECODED_LIMIT: u64 = 64 << 20;

/// What the scanner is copying, if anything.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Want {
    /// a value kept whole (`system`, `instructions`, or a non-list `input`)
    Whole,
    /// a list whose items are kept one by one until the first user turn
    Items,
    Skip,
}

pub struct KeyScan {
    format: Format,
    session: Option<String>,
    decoder: Option<Decoder>,
    /// zstd and the like: the compressed prefix, decoded at the end
    encoded: Option<(String, Vec<u8>)>,
    // the scanner
    started: bool,
    broken: bool,
    done: bool,
    depth: u32,
    in_string: bool,
    escape: bool,
    /// at depth 1, between `{`/`,` and `:`: reading a key
    in_key: bool,
    /// the key as written, escapes and all (decoded per JSON's rules at its `:`)
    key: Vec<u8>,
    key_over: bool,
    want: Want,
    /// bytes of the value or item being copied
    buf: Vec<u8>,
    /// copying the current list item (Items, at depth 2)
    in_item: bool,
    // what was found
    fields: Map<String, Value>,
    items: Vec<Value>,
    list_key: Option<String>,
    found_user: bool,
    saw_system: bool,
    kept: usize,
    partial: bool,
}

impl KeyScan {
    /// None when there's no model endpoint to read, or an encoding bcl can't read at all.
    pub fn new(format: Option<Format>, session: Option<String>, encoding: Option<&str>) -> Option<KeyScan> {
        let format = format?;
        let (decoder, encoded) = match encoding.map(|e| e.trim().to_ascii_lowercase()) {
            None => (None, None),
            Some(e) if e == "identity" => (None, None),
            Some(e) if e == "zstd" => (None, Some((e, Vec::new()))),
            Some(e) => (Some(Decoder::new(&e)?), None),
        };
        Some(KeyScan {
            format,
            session,
            decoder,
            encoded,
            started: false,
            broken: false,
            done: false,
            depth: 0,
            in_string: false,
            escape: false,
            in_key: false,
            key: Vec::new(),
            key_over: false,
            want: Want::Skip,
            buf: Vec::new(),
            in_item: false,
            fields: Map::new(),
            items: Vec::new(),
            list_key: None,
            found_user: false,
            saw_system: false,
            kept: 0,
            partial: false,
        })
    }

    /// True once nothing more is needed: the rest of the body can go by unread.
    pub fn satisfied(&self) -> bool {
        self.done || self.broken
    }

    /// Some of the body, as it was sent (still compressed, if it is).
    pub fn feed(&mut self, chunk: &[u8]) {
        if self.satisfied() {
            return;
        }
        if let Some((_, prefix)) = self.encoded.as_mut() {
            let room = ENCODED_PREFIX_LIMIT.saturating_sub(prefix.len());
            prefix.extend_from_slice(&chunk[..chunk.len().min(room)]);
            if room < chunk.len() {
                self.partial = true;
            }
            return;
        }
        match self.decoder.as_mut() {
            Some(d) => match d.feed(chunk) {
                Some(plain) => self.scan(&plain),
                None => self.broken = true,
            },
            None => self.scan(chunk),
        }
    }

    /// The key from what was read, and whether it was made from less than the system prompt and first user turn
    /// (`partial`). None if nothing usable was found (not a JSON object, say): then the session alone is the key.
    pub fn key(&mut self) -> Option<(String, bool)> {
        if let Some((enc, prefix)) = self.encoded.take() {
            let plain = decode_prefix(&enc, &prefix);
            self.scan(&plain);
        }
        if !self.started || (self.fields.is_empty() && self.items.is_empty()) {
            return None;
        }
        let mut body = self.fields.clone();
        if let Some(k) = &self.list_key {
            body.insert(k.clone(), Value::Array(self.items.clone()));
        }
        // the adapters want their list there, even if it never came
        let list = if self.format == Format::OpenAiResponses { "input" } else { "messages" };
        body.entry(list).or_insert_with(|| Value::Array(Vec::new()));
        let conv = Conversation::decode(self.format, &Value::Object(body)).ok()?;
        let partial = self.partial || self.broken || !self.found_user;
        Some((conversation_key(self.session.as_deref(), &conv), partial))
    }

    fn system_key(&self) -> &'static [&'static str] {
        match self.format {
            Format::Anthropic => &["system"],
            Format::OpenAiResponses => &["instructions"],
            Format::OpenAiChat => &[],
        }
    }

    fn list_key_name(&self) -> &'static str {
        match self.format {
            Format::OpenAiResponses => "input",
            _ => "messages",
        }
    }

    fn keep(&mut self, b: u8) {
        if self.kept >= CAPTURE_LIMIT {
            self.partial = true;
            self.done = true; // no more room: what's complete is what the key is made of
            return;
        }
        self.kept += 1;
        self.buf.push(b);
    }

    fn scan(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.satisfied() {
                return;
            }
            if !self.started {
                if b.is_ascii_whitespace() || matches!(b, 0xEF | 0xBB | 0xBF) {
                    continue; // whitespace, a BOM
                }
                if b != b'{' {
                    self.broken = true;
                    return;
                }
                self.started = true;
                self.depth = 1;
                self.in_key = true;
                continue;
            }
            self.byte(b);
        }
    }

    /// One byte inside the top-level object.
    fn byte(&mut self, b: u8) {
        let copying = match self.want {
            Want::Whole => self.depth >= 1 && !self.in_key,
            Want::Items => self.in_item,
            Want::Skip => false,
        };
        if self.in_string {
            if copying {
                self.keep(b);
            } else if self.in_key && self.depth == 1 {
                if self.key.len() < RAW_KEY_LIMIT {
                    self.key.push(b);
                } else {
                    self.key_over = true;
                }
            }
            if self.escape {
                self.escape = false;
            } else if b == b'\\' {
                self.escape = true;
            } else if b == b'"' {
                self.in_string = false;
                if self.in_key && self.depth == 1 {
                    self.key.pop(); // the closing quote
                }
            }
            return;
        }
        match b {
            b'"' => {
                self.in_string = true;
                if self.in_key && self.depth == 1 {
                    self.key.clear();
                    self.key_over = false;
                    return;
                }
                self.start_item_if_needed();
                if self.copying_now() {
                    self.keep(b);
                }
            }
            b':' if self.depth == 1 && self.in_key => {
                self.in_key = false;
                let k = if self.key_over { String::new() } else { decode_name(&self.key) };
                self.want = if self.system_key().contains(&k.as_str()) {
                    self.saw_system = true;
                    Want::Whole
                } else if k == self.list_key_name() && !self.found_user {
                    self.list_key = Some(k.clone());
                    Want::Items // a string `input` is turned into Whole when it starts (below)
                } else {
                    Want::Skip
                };
                self.key = k.into_bytes();
                self.buf.clear();
            }
            b',' | b'}' if self.depth == 1 => {
                self.end_value();
                if b == b'}' {
                    self.depth = 0;
                    self.done = true; // the end of the body
                } else {
                    self.in_key = true;
                }
            }
            b'{' | b'[' => {
                if self.depth == 1 && self.want == Want::Items && b == b'[' {
                    self.depth += 1; // the list itself: its items are copied one by one
                    return;
                }
                self.start_item_if_needed();
                if self.copying_now() {
                    self.keep(b);
                }
                self.depth += 1;
            }
            b'}' | b']' => {
                if self.depth == 2 && self.want == Want::Items && b == b']' {
                    self.end_item();
                    self.depth -= 1;
                    self.want = Want::Skip; // the list is over
                    return;
                }
                if self.copying_now() {
                    self.keep(b);
                }
                self.depth = self.depth.saturating_sub(1);
            }
            b',' if self.depth == 2 && self.want == Want::Items => self.end_item(),
            _ if b.is_ascii_whitespace() => {
                if self.copying_now() {
                    self.keep(b);
                }
            }
            _ => {
                self.start_item_if_needed();
                if self.copying_now() {
                    self.keep(b);
                }
            }
        }
    }

    fn copying_now(&self) -> bool {
        match self.want {
            Want::Whole => !self.in_key && self.depth >= 1,
            Want::Items => self.in_item,
            Want::Skip => false,
        }
    }

    /// A value starting: in a list being copied, a new item; a non-list `input` (a string) is copied whole.
    fn start_item_if_needed(&mut self) {
        if self.want != Want::Items || self.in_item {
            return;
        }
        if self.depth == 1 {
            self.want = Want::Whole; // `input` that isn't a list: kept as a field, not as items
            self.list_key = None;
            return;
        }
        if self.depth == 2 {
            self.in_item = true;
            self.buf.clear();
        }
    }

    fn end_item(&mut self) {
        if !self.in_item {
            return;
        }
        self.in_item = false;
        let item = serde_json::from_slice::<Value>(&self.buf).ok();
        self.buf.clear();
        let Some(item) = item else {
            self.broken = true;
            return;
        };
        let user = item.get("role").and_then(Value::as_str) == Some("user");
        self.items.push(item);
        if user {
            self.found_user = true;
            self.want = Want::Skip; // the rest of the list isn't needed
            if self.saw_system || self.system_key().is_empty() {
                self.done = true;
            }
        }
    }

    fn end_value(&mut self) {
        if self.want == Want::Whole {
            if let Ok(v) = serde_json::from_slice::<Value>(&self.buf) {
                let k = String::from_utf8_lossy(&self.key).into_owned();
                if k == self.list_key_name() {
                    self.found_user = true; // a string `input` is the user's turn
                }
                self.fields.insert(k, v);
            } else {
                self.broken = true;
            }
            if self.found_user && self.saw_system {
                self.done = true;
            }
        }
        self.buf.clear();
        self.want = Want::Skip;
    }
}

/// A member name as written between its quotes, decoded per JSON's rules (`\"`, `\n`, `\uXXXX` with surrogate pairs,
/// ...), so `"m\u0065ssages"` is `messages`, as serde_json reads it in a buffered request. A name that isn't valid JSON
/// (a lone surrogate, say) decodes to "", which is none of the names bcl looks for.
fn decode_name(raw: &[u8]) -> String {
    let mut quoted = Vec::with_capacity(raw.len() + 2);
    quoted.push(b'"');
    quoted.extend_from_slice(raw);
    quoted.push(b'"');
    serde_json::from_slice::<String>(&quoted).unwrap_or_default()
}

/// As much of a compressed prefix as decodes (a cut-off stream decodes up to the cut).
fn decode_prefix(enc: &str, prefix: &[u8]) -> Vec<u8> {
    use std::io::Read;
    let mut out = Vec::new();
    if enc == "zstd" {
        if let Ok(d) = ruzstd::decoding::StreamingDecoder::new(prefix) {
            let _ = d.take(DECODED_LIMIT).read_to_end(&mut out);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::Conversation;

    fn full_key(format: Format, session: Option<&str>, body: &str) -> String {
        conversation_key(session, &Conversation::decode_bytes(format, body.as_bytes()).unwrap())
    }

    fn streamed(format: Format, session: Option<&str>, body: &[u8], chunk: usize) -> (String, bool) {
        let mut k = KeyScan::new(Some(format), session.map(String::from), None).unwrap();
        for c in body.chunks(chunk.max(1)) {
            k.feed(c);
        }
        k.key().expect("a key")
    }

    #[test]
    fn same_key_as_a_buffered_request_at_any_chunking() {
        let cases = [
            (
                Format::Anthropic,
                r#"{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"hi \"q\" ]}","cache_control":{"type":"ephemeral"}}]},{"role":"assistant","content":"a"},{"role":"user","content":"more"}],"system":[{"type":"text","text":"You are G. {[,"}],"stream":true}"#,
            ),
            (Format::Anthropic, r#"{ "system" : "S" , "messages" : [ { "role" : "user" , "content" : "x" } ] }"#),
            (Format::Anthropic, r#"{"messages":[{"role":"user","content":"only"}]}"#),
            (
                Format::OpenAiChat,
                r#"{"model":"q","messages":[{"role":"system","content":"S"},{"role":"user","content":"u\\n"},{"role":"assistant","content":"z"}]}"#,
            ),
            (
                Format::OpenAiResponses,
                r#"{"model":"g","instructions":"I","input":[{"type":"message","role":"developer","content":"d"},{"type":"message","role":"user","content":[{"type":"input_text","text":"t"}]},{"type":"function_call","name":"f"}]}"#,
            ),
            (Format::OpenAiResponses, r#"{"input":"just text","instructions":"I"}"#),
        ];
        for (f, body) in cases {
            for session in [None, Some("chan")] {
                let want = full_key(f, session, body);
                for chunk in [1, 2, 3, 7, 64, 10_000] {
                    let (got, partial) = streamed(f, session, body.as_bytes(), chunk);
                    assert_eq!(got, want, "{body} at chunk {chunk}");
                    assert!(!partial, "{body}");
                }
            }
        }
    }

    #[test]
    fn different_conversations_differ_and_no_session_is_the_hash_alone() {
        let a = r#"{"system":"S","messages":[{"role":"user","content":"one"}]}"#;
        let b = r#"{"system":"S","messages":[{"role":"user","content":"two"}]}"#;
        let (ka, _) = streamed(Format::Anthropic, Some("s"), a.as_bytes(), 5);
        let (kb, _) = streamed(Format::Anthropic, Some("s"), b.as_bytes(), 5);
        assert_ne!(ka, kb);
        let (bare, _) = streamed(Format::Anthropic, None, a.as_bytes(), 5);
        assert_eq!(bare.len(), 12);
        assert!(!bare.contains('/'));
    }

    #[test]
    fn stops_reading_once_it_has_what_it_needs() {
        let mut k = KeyScan::new(Some(Format::Anthropic), None, None).unwrap();
        k.feed(br#"{"system":"S","messages":[{"role":"user","content":"x"},"#);
        assert!(k.satisfied());
        let mut k = KeyScan::new(Some(Format::Anthropic), None, None).unwrap();
        k.feed(br#"{"messages":[{"role":"user","content":"x"},"#);
        assert!(!k.satisfied(), "the system prompt may still come");
    }

    #[test]
    fn over_the_bound_is_partial_but_stable() {
        let big = "y".repeat(CAPTURE_LIMIT + 10);
        let body = format!(r#"{{"system":"S","messages":[{{"role":"user","content":"{big}"}}]}}"#);
        let (k1, partial) = streamed(Format::Anthropic, Some("s"), body.as_bytes(), 1 << 16);
        assert!(partial);
        let (k2, _) = streamed(Format::Anthropic, Some("s"), body.as_bytes(), 4096);
        assert_eq!(k1, k2);
    }

    #[test]
    fn escaped_member_names_are_decoded_before_they_are_compared() {
        let cases = [
            // \u escapes, mixed case hex, and a plain escape that means the same character
            (Format::Anthropic, r#"{"m\u0065ssages":[{"role":"user","content":"x"}],"\u0073\u0079\u0073\u0074\u0065\u006D":"S"}"#),
            (Format::Anthropic, r#"{"\u006d\u0065\u0073\u0073\u0061\u0067\u0065\u0073":[{"role":"user","content":"x"}],"sys\/tem":"S"}"#),
            (Format::OpenAiChat, r#"{"model":"q","mess\u0061ges":[{"role":"system","content":"S"},{"role":"user","content":"u"}]}"#),
            (
                Format::OpenAiResponses,
                r#"{"\u0069\u006e\u0073\u0074\u0072\u0075\u0063\u0074\u0069\u006f\u006e\u0073":"I","inp\u0075t":[{"type":"message","role":"user","content":"t"}]}"#,
            ),
            (Format::OpenAiResponses, r#"{"\u0069nput":"just text","instructions":"I"}"#),
        ];
        for (f, body) in cases {
            let want = full_key(f, Some("s"), body);
            for chunk in [1, 2, 5, 10_000] {
                let (got, partial) = streamed(f, Some("s"), body.as_bytes(), chunk);
                assert_eq!(got, want, "{body} at chunk {chunk}");
                assert!(!partial, "{body}: found as if unescaped");
            }
        }
        // the escaped spelling is the same key as the plain one, and differs from a conversation without that system
        let plain = streamed(Format::Anthropic, Some("s"), br#"{"system":"S","messages":[{"role":"user","content":"x"}]}"#, 3).0;
        assert_eq!(streamed(Format::Anthropic, Some("s"), cases[0].1.as_bytes(), 3).0, plain);
        let no_system = streamed(Format::Anthropic, Some("s"), br#"{"messages":[{"role":"user","content":"x"}]}"#, 3).0;
        assert_ne!(plain, no_system);
        // a surrogate pair decodes to its one character, which is no name bcl looks for; a lone surrogate isn't valid
        assert_eq!(decode_name(br"\ud83d\ude00"), "\u{1F600}");
        assert_eq!(decode_name(br"\ud83d"), "");
        assert_eq!(decode_name(br#"a\"b\\c\n"#), "a\"b\\c\n");
        // a name that isn't one of them, even escaped, is skipped
        let (k, _) = streamed(
            Format::Anthropic,
            Some("s"),
            br#"{"messages_x":[{"role":"user","content":"no"}],"messages":[{"role":"user","content":"x"}],"system":"S"}"#,
            4,
        );
        assert_eq!(k, plain);
    }

    #[test]
    fn not_json_gives_no_key() {
        let mut k = KeyScan::new(Some(Format::Anthropic), Some("s".into()), None).unwrap();
        k.feed(b"[1,2]");
        assert!(k.key().is_none());
        assert!(KeyScan::new(None, None, None).is_none());
    }

    #[test]
    fn compressed_bodies() {
        use std::io::Write;
        let body = r#"{"system":"S","messages":[{"role":"user","content":"z"}]}"#;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(body.as_bytes()).unwrap();
        let gz = gz.finish().unwrap();
        let mut k = KeyScan::new(Some(Format::Anthropic), None, Some("gzip")).unwrap();
        gz.chunks(3).for_each(|c| k.feed(c));
        assert_eq!(k.key().unwrap().0, full_key(Format::Anthropic, None, body));
    }

    /// How fast a body with no system prompt (read to its end) goes by. `cargo test --release --lib -- --ignored
    /// --nocapture scan_speed`.
    #[test]
    #[ignore]
    fn scan_speed() {
        let msgs: Vec<Value> =
            (0..20_000).map(|i| serde_json::json!({"role": if i % 2 == 0 {"user"} else {"assistant"}, "content": "w \"q\" ".repeat(500)})).collect();
        let body = serde_json::to_vec(&serde_json::json!({"model": "m", "messages": msgs})).unwrap();
        let t = std::time::Instant::now();
        let (k, _) = streamed(Format::Anthropic, Some("s"), &body, 64 << 10);
        let secs = t.elapsed().as_secs_f64();
        println!("{} MB in {:.1} ms: {:.0} MB/s ({k})", body.len() >> 20, secs * 1e3, body.len() as f64 / secs / 1e6);
    }
}
