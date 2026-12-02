//! The usage an API reports, read from a response as it passes (SSE or a plain JSON body), without changing it.

use serde_json::{Map, Value};
use std::io::Write;
use std::sync::{Arc, Mutex};

/// Token counts, normalised across formats. None = not reported.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_creation_tokens: Option<u64>,
}

impl Usage {
    pub fn is_empty(&self) -> bool {
        *self == Usage::default()
    }

    /// Merge a usage object of any of the three formats; later reports overwrite earlier ones field by field.
    pub fn absorb(&mut self, u: &Map<String, Value>) {
        let n = |k: &str| u.get(k).and_then(Value::as_u64);
        let nested = |o: &str, k: &str| u.get(o).and_then(|d| d.get(k)).and_then(Value::as_u64);
        // anthropic: input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens
        // responses: input_tokens, output_tokens, input_tokens_details.cached_tokens
        // chat: prompt_tokens, completion_tokens, prompt_tokens_details.cached_tokens
        if let Some(v) = n("input_tokens").or(n("prompt_tokens")) {
            self.input_tokens = Some(v);
        }
        if let Some(v) = n("output_tokens").or(n("completion_tokens")) {
            self.output_tokens = Some(v);
        }
        if let Some(v) = n("cache_read_input_tokens").or(nested("input_tokens_details", "cached_tokens")).or(nested("prompt_tokens_details", "cached_tokens")) {
            self.cache_read_tokens = Some(v);
        }
        if let Some(v) = n("cache_creation_input_tokens") {
            self.cache_creation_tokens = Some(v);
        }
    }

    /// Everything the request cost on the way in, cached or not. Anthropic reports cache reads and writes beside
    /// `input_tokens`; the OpenAI formats count cached tokens inside it.
    pub fn total_input(&self, anthropic: bool) -> Option<u64> {
        let i = self.input_tokens?;
        Some(if anthropic { i + self.cache_read_tokens.unwrap_or(0) + self.cache_creation_tokens.unwrap_or(0) } else { i })
    }

    /// The share of the input read from the provider's prompt cache (0 to 1, 3 decimals).
    pub fn cache_read_share(&self, anthropic: bool) -> Option<f64> {
        let total = self.total_input(anthropic)?;
        (total > 0).then(|| (self.cache_read_tokens.unwrap_or(0) as f64 / total as f64 * 1000.0).round() / 1000.0)
    }

    pub fn to_json(&self) -> Value {
        let mut o = Map::new();
        for (k, v) in [
            ("input_tokens", self.input_tokens),
            ("output_tokens", self.output_tokens),
            ("cache_read_tokens", self.cache_read_tokens),
            ("cache_creation_tokens", self.cache_creation_tokens),
        ] {
            if let Some(v) = v {
                o.insert(k.into(), Value::from(v));
            }
        }
        Value::Object(o)
    }
}

/// Find the usage in one event or body: top-level `usage`, `message.usage` (Anthropic's message_start), or
/// `response.usage` (Responses' response.completed).
pub fn absorb_event(usage: &mut Usage, v: &Value) {
    for u in [v.get("usage"), v.get("message").and_then(|m| m.get("usage")), v.get("response").and_then(|r| r.get("usage"))].into_iter().flatten() {
        if let Value::Object(o) = u {
            usage.absorb(o);
        }
    }
}

/// The longest SSE line or JSON body kept for reading usage; anything longer is skipped (and still forwarded whole).
const MAX_LINE: usize = 8 << 20;

/// Where a decoder writes: shared, so the scanner can take what came out after each chunk.
#[derive(Clone, Default)]
struct Shared(Arc<Mutex<Vec<u8>>>);

impl Write for Shared {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().map_err(|_| std::io::Error::other("poisoned"))?.extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A compressed response (Anthropic gzips its SSE when asked): a decompressed copy for the scanner. The client
/// still gets the compressed bytes, untouched.
pub(crate) struct Decoder {
    out: Shared,
    w: Box<dyn Write + Send + Sync>,
}

impl Decoder {
    /// None for an encoding bcl can't read (usage is then not reported).
    pub(crate) fn new(encoding: &str) -> Option<Decoder> {
        let out = Shared::default();
        let w: Box<dyn Write + Send + Sync> = match encoding.trim().to_ascii_lowercase().as_str() {
            "gzip" | "x-gzip" => Box::new(flate2::write::MultiGzDecoder::new(out.clone())),
            "deflate" => Box::new(flate2::write::ZlibDecoder::new(out.clone())),
            "br" => Box::new(brotli_decompressor::DecompressorWriter::new(out.clone(), 4096)),
            _ => return None,
        };
        Some(Decoder { out, w })
    }

    pub(crate) fn feed(&mut self, chunk: &[u8]) -> Option<Vec<u8>> {
        self.w.write_all(chunk).ok()?;
        let mut g = self.out.0.lock().ok()?;
        Some(std::mem::take(&mut *g))
    }
}

/// A whole compressed body (a request: Codex zstd-compresses its own), decompressed for reading, up to 64 MB. None if
/// bcl can't read it.
pub fn decode_all(encoding: &str, body: &[u8]) -> Option<Vec<u8>> {
    use std::io::Read;
    const MAX: u64 = 64 << 20;
    let mut out = Vec::new();
    let enc = encoding.trim().to_ascii_lowercase();
    let r: Box<dyn Read + '_> = match enc.as_str() {
        "identity" => return Some(body.to_vec()),
        "zstd" => Box::new(ruzstd::decoding::StreamingDecoder::new(body).ok()?),
        "gzip" | "x-gzip" => Box::new(flate2::read::MultiGzDecoder::new(body)),
        "deflate" => Box::new(flate2::read::ZlibDecoder::new(body)),
        "br" => Box::new(brotli_decompressor::Decompressor::new(body, 4096)),
        _ => return None,
    };
    r.take(MAX + 1).read_to_end(&mut out).ok()?;
    (out.len() as u64 <= MAX).then_some(out)
}

/// Server-sent events, framed as the spec says (WHATWG HTML, "event stream interpretation"): lines end at CRLF, LF or
/// a lone CR (a CRLF split across chunks counts once); a line starting with ':' is a comment; `field:value` drops one
/// space after the colon; each `data` line is appended to the event's data with a '\n'; a blank line ends the event,
/// which is dispatched (without its last '\n') if it had any data; a leading BOM is skipped; an event the stream ends
/// in the middle of is dropped. Lines or events longer than the cap are skipped whole, never cut.
#[derive(Default)]
pub struct SseParser {
    line: Vec<u8>,
    line_over: bool,
    after_cr: bool,
    first_line: bool,
    data: Vec<u8>,
    has_data: bool,
    data_over: bool,
    event: String,
}

impl SseParser {
    pub fn new() -> SseParser {
        SseParser { first_line: true, ..Default::default() }
    }

    /// Feed bytes; `on_event(event_type, data)` is called for each event they complete.
    pub fn feed(&mut self, chunk: &[u8], on_event: &mut dyn FnMut(&str, &[u8])) {
        let mut start = 0;
        for (i, &b) in chunk.iter().enumerate() {
            if self.after_cr {
                self.after_cr = false;
                if b == b'\n' {
                    start = i + 1; // the LF of a CRLF whose CR ended the line already
                    continue;
                }
            }
            if b == b'\n' || b == b'\r' {
                self.push(&chunk[start..i]);
                self.line_done(on_event);
                self.after_cr = b == b'\r';
                start = i + 1;
            }
        }
        self.push(&chunk[start..]);
    }

    fn push(&mut self, b: &[u8]) {
        if self.line_over || b.is_empty() {
            return;
        }
        if self.line.len() + b.len() > MAX_LINE {
            self.line_over = true;
            self.line = Vec::new();
        } else {
            self.line.extend_from_slice(b);
        }
    }

    fn line_done(&mut self, on_event: &mut dyn FnMut(&str, &[u8])) {
        let over = std::mem::take(&mut self.line_over);
        let mut line = std::mem::take(&mut self.line);
        if std::mem::take(&mut self.first_line) && line.starts_with(b"\xEF\xBB\xBF") {
            line.drain(..3);
        }
        if over {
            self.data_over = true; // a line too long to keep: its event can't be read whole
            return;
        }
        if line.is_empty() {
            if self.has_data && !self.data_over {
                if self.data.last() == Some(&b'\n') {
                    self.data.pop();
                }
                on_event(&self.event, &self.data);
            }
            self.data.clear();
            self.has_data = false;
            self.data_over = false;
            self.event.clear();
            return;
        }
        if line[0] == b':' {
            return; // a comment
        }
        let (field, value) = match line.iter().position(|&b| b == b':') {
            Some(i) => {
                let v = &line[i + 1..];
                (&line[..i], v.strip_prefix(b" ").unwrap_or(v))
            }
            None => (&line[..], &b""[..]),
        };
        match field {
            b"data" => {
                self.has_data = true;
                if self.data.len() + value.len() + 1 > MAX_LINE {
                    self.data_over = true;
                    self.data.clear();
                } else if !self.data_over {
                    self.data.extend_from_slice(value);
                    self.data.push(b'\n');
                }
            }
            b"event" => self.event = String::from_utf8_lossy(value).chars().take(64).collect(),
            _ => {} // id, retry, anything else
        }
    }
}

/// Reads usage from a response body chunk by chunk. A copy of the bytes it needs is kept, never the body itself.
pub struct Scanner {
    sse: Option<SseParser>,
    /// a plain JSON body, kept (up to the cap) and read at the end
    body: Vec<u8>,
    overflow: bool,
    decoder: Option<Decoder>,
    off: bool,
    pub usage: Usage,
}

impl Scanner {
    /// For a response's content-type and content-encoding (None or "identity": plain).
    pub fn new(content_type: &str, content_encoding: Option<&str>) -> Scanner {
        let (decoder, off) = match content_encoding.map(str::trim).filter(|e| !e.is_empty() && !e.eq_ignore_ascii_case("identity")) {
            None => (None, false),
            Some(e) => match Decoder::new(e) {
                Some(d) => (Some(d), false),
                None => (None, true),
            },
        };
        let sse = content_type.to_ascii_lowercase().contains("text/event-stream").then(SseParser::new);
        Scanner { sse, body: Vec::new(), overflow: false, decoder, off, usage: Usage::default() }
    }

    pub fn feed(&mut self, chunk: &[u8]) {
        if self.off {
            return;
        }
        match self.decoder.as_mut().map(|d| d.feed(chunk)) {
            None => self.feed_plain(chunk),
            Some(Some(plain)) => self.feed_plain(&plain),
            Some(None) => self.off = true, // a corrupt stream: stop reading it (it's forwarded all the same)
        }
    }

    fn feed_plain(&mut self, chunk: &[u8]) {
        let usage = &mut self.usage;
        if let Some(p) = self.sse.as_mut() {
            p.feed(chunk, &mut |_, data| {
                // most events carry no usage: don't parse those
                if contains(data, b"\"usage\"") {
                    if let Ok(v) = serde_json::from_slice::<Value>(data) {
                        absorb_event(usage, &v);
                    }
                }
            });
            return;
        }
        if !self.overflow && self.body.len() + chunk.len() <= MAX_LINE {
            self.body.extend_from_slice(chunk);
        } else {
            self.overflow = true;
            self.body = Vec::new();
        }
    }

    /// The end of the body: read a JSON body. (An SSE event the stream ended in the middle of is dropped, as the spec says.)
    pub fn finish(&mut self) -> &Usage {
        if !self.off && self.sse.is_none() && !self.overflow && contains(&self.body, b"\"usage\"") {
            if let Ok(v) = serde_json::from_slice::<Value>(&self.body) {
                absorb_event(&mut self.usage, &v);
            }
        }
        self.body = Vec::new();
        &self.usage
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_stream_split_anywhere() {
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m\",\"usage\":{\"input_tokens\":12,\"cache_creation_input_tokens\":3,\"cache_read_input_tokens\":400,\"output_tokens\":1}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n";
        for cut in 1..s.len() {
            let mut sc = Scanner::new("text/event-stream; charset=utf-8", None);
            sc.feed(&s.as_bytes()[..cut]);
            sc.feed(&s.as_bytes()[cut..]);
            let u = sc.finish().clone();
            assert_eq!(
                u,
                Usage { input_tokens: Some(12), output_tokens: Some(5), cache_read_tokens: Some(400), cache_creation_tokens: Some(3) },
                "cut at {cut}"
            );
        }
    }

    #[test]
    fn responses_and_chat() {
        let mut sc = Scanner::new("text/event-stream", None);
        sc.feed(b"event: response.completed\r\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":9,\"input_tokens_details\":{\"cached_tokens\":4},\"output_tokens\":2}}}\r\n\r\n");
        assert_eq!(sc.finish().clone(), Usage { input_tokens: Some(9), output_tokens: Some(2), cache_read_tokens: Some(4), cache_creation_tokens: None });
        let mut sc = Scanner::new("application/json", Some("identity"));
        sc.feed(br#"{"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":0}}}"#);
        assert_eq!(sc.finish().clone(), Usage { input_tokens: Some(7), output_tokens: Some(1), cache_read_tokens: Some(0), cache_creation_tokens: None });
    }

    #[test]
    fn gzipped_stream_read_from_a_copy() {
        use std::io::Write;
        let sse = "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\nevent: message_delta\ndata: {\"usage\":{\"output_tokens\":9}}\n\n";
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(sse.as_bytes()).unwrap();
        let z = gz.finish().unwrap();
        let mut sc = Scanner::new("text/event-stream", Some("gzip"));
        for c in z.chunks(7) {
            sc.feed(c);
        }
        assert_eq!(sc.finish().clone(), Usage { input_tokens: Some(3), output_tokens: Some(9), ..Default::default() });
        let mut unknown = Scanner::new("text/event-stream", Some("zstd"));
        unknown.feed(sse.as_bytes());
        assert!(unknown.finish().is_empty());
    }

    #[test]
    fn whole_bodies_decompress() {
        let body = br#"{"model":"m","input":"hi"}"#;
        let z = ruzstd::encoding::compress_to_vec(&body[..], ruzstd::encoding::CompressionLevel::Fastest);
        assert_eq!(decode_all("zstd", &z).unwrap(), body);
        assert_eq!(decode_all("identity", body).unwrap(), body);
        assert!(decode_all("zstd", b"garbage").is_none());
        assert!(decode_all("compress", body).is_none());
    }

    fn events(stream: &[u8], cuts: &[usize]) -> Vec<(String, String)> {
        let mut p = SseParser::new();
        let mut out = Vec::new();
        let mut last = 0;
        for &c in cuts.iter().chain(std::iter::once(&stream.len())) {
            p.feed(&stream[last..c], &mut |e, d| out.push((e.to_string(), String::from_utf8(d.to_vec()).unwrap())));
            last = c;
        }
        out
    }

    #[test]
    fn sse_framing_per_spec() {
        let s = "\u{feff}: a comment\r\nevent: one\r\ndata: {\"a\":\r\ndata:1}\r\n\r\ndata\ndata:  two spaces\nid: 3\nretry: 5\n\n:only a comment\n\nevent: none\n\ndata: lone cr\r\rdata: unterminated";
        let want = vec![("one".to_string(), "{\"a\":\n1}".to_string()), (String::new(), "\n two spaces".to_string()), (String::new(), "lone cr".to_string())];
        assert_eq!(events(s.as_bytes(), &[]), want);
        // split anywhere, once and twice: the same events
        let b = s.as_bytes();
        for i in 0..=b.len() {
            assert_eq!(events(b, &[i]), want, "cut at {i}");
            for j in i..=b.len().min(i + 9) {
                assert_eq!(events(b, &[i, j]), want, "cut at {i} and {j}");
            }
        }
    }

    #[test]
    fn multi_line_event_usage_is_read() {
        // one event whose JSON is spread over three data lines, CRLF, cut at every byte
        let s = "event: message_delta\r\ndata: {\"type\":\"message_delta\",\r\ndata: \"usage\":\r\ndata: {\"output_tokens\":42}}\r\n\r\n";
        for cut in 0..=s.len() {
            let mut sc = Scanner::new("Text/Event-Stream", None);
            sc.feed(&s.as_bytes()[..cut]);
            sc.feed(&s.as_bytes()[cut..]);
            assert_eq!(sc.finish().output_tokens, Some(42), "cut at {cut}");
        }
        // an event cut off by the end of the stream is dropped
        let mut sc = Scanner::new("text/event-stream", None);
        sc.feed(b"data: {\"usage\":{\"output_tokens\":1}}");
        assert!(sc.finish().is_empty());
    }
}
