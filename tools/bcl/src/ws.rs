//! Reading a WebSocket tunnel as it passes, without changing a byte: RFC 6455 frames (masked from the client, maybe
//! fragmented, maybe compressed with permessage-deflate, RFC 7692) back into messages, for the log.
//!
//! Codex's Responses WebSocket carries one model request per client message (`{"type":"response.create", ...the
//! Responses request...}`) and answers with the same events the HTTP API streams as SSE, one per server message,
//! ending in `response.completed` (with its usage), `response.failed`, `response.incomplete` or `error`. Each request
//! is given the id of the next `response.created`, and its end event is found by that id: one log record per exchange.
//! A prewarm (`"generate": false`, sent ahead of the real request, which then names it as `previous_response_id`) gets
//! only `response.created`, and its record ends there.

use crate::adapters::{Conversation, Format};
use crate::log::{now_rfc3339, Logger};
use crate::session::conversation_key;
use crate::usage::{absorb_event, Usage};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// The largest message kept for reading; a larger one is skipped (still forwarded whole).
const MAX_MESSAGE: usize = 64 << 20;

/// permessage-deflate as the handshake's response agreed it, for one direction.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Deflate {
    pub on: bool,
    /// the sender resets its compressor after each message, so the reader must too
    pub no_context_takeover: bool,
}

/// What `Sec-WebSocket-Extensions` in the 101 says, for (client to server, server to client).
pub fn negotiated(extensions: Option<&str>) -> (Deflate, Deflate) {
    let Some(ext) = extensions else { return Default::default() };
    for e in ext.split(',') {
        let mut params = e.split(';').map(|p| p.trim().to_ascii_lowercase());
        if params.next().as_deref() != Some("permessage-deflate") {
            continue;
        }
        let params: Vec<String> = params.collect();
        let has = |k: &str| params.iter().any(|p| p.split('=').next().map(str::trim) == Some(k));
        return (
            Deflate { on: true, no_context_takeover: has("client_no_context_takeover") },
            Deflate { on: true, no_context_takeover: has("server_no_context_takeover") },
        );
    }
    Default::default()
}

/// Frames in, whole messages out, for one direction.
pub struct FrameReader {
    buf: Vec<u8>,
    /// payload bytes of an oversized frame still to pass by unread, and whether that frame ends its message
    skip: u64,
    pending_fin: bool,
    msg: Vec<u8>,
    msg_op: Option<u8>,
    msg_compressed: bool,
    msg_over: bool,
    deflate: Deflate,
    inflater: Option<flate2::Decompress>,
    pub broken: bool,
}

/// A message: its opcode (1 text, 2 binary, 8 close...) and its payload, decompressed.
pub type OnMessage<'a> = dyn FnMut(u8, &[u8]) + 'a;

impl FrameReader {
    pub fn new(deflate: Deflate) -> FrameReader {
        FrameReader {
            buf: Vec::new(),
            skip: 0,
            pending_fin: false,
            msg: Vec::new(),
            msg_op: None,
            msg_compressed: false,
            msg_over: false,
            deflate,
            inflater: deflate.on.then(|| flate2::Decompress::new(false)),
            broken: false,
        }
    }

    pub fn feed(&mut self, mut bytes: &[u8], on: &mut OnMessage) {
        if self.broken {
            return;
        }
        if self.skip > 0 {
            let n = (self.skip as usize).min(bytes.len());
            self.skip -= n as u64;
            bytes = &bytes[n..];
            if self.skip == 0 {
                self.frame_done(self.pending_fin, &[], on);
            }
        }
        self.buf.extend_from_slice(bytes);
        while !self.broken && self.skip == 0 {
            let Some(used) = self.one_frame(on) else { break };
            self.buf.drain(..used);
        }
    }

    /// Parse one frame from the buffer if it's all there; how many bytes it took.
    fn one_frame(&mut self, on: &mut OnMessage) -> Option<usize> {
        let b = &self.buf;
        if b.len() < 2 {
            return None;
        }
        let (fin, rsv1, op) = (b[0] & 0x80 != 0, b[0] & 0x40 != 0, b[0] & 0x0f);
        let masked = b[1] & 0x80 != 0;
        let (len, mut at) = match b[1] & 0x7f {
            126 if b.len() >= 4 => (u16::from_be_bytes([b[2], b[3]]) as u64, 4),
            127 if b.len() >= 10 => (u64::from_be_bytes(b[2..10].try_into().ok()?), 10),
            126 | 127 => return None,
            n => (n as u64, 2),
        };
        let mask = if masked {
            if b.len() < at + 4 {
                return None;
            }
            at += 4;
            Some([b[at - 4], b[at - 3], b[at - 2], b[at - 1]])
        } else {
            None
        };
        if op >= 8 {
            // control frames: small, never fragmented, never compressed; only close matters
            if len > 125 {
                self.broken = true;
                return None;
            }
        } else if op == 0 && self.msg_op.is_none() || op != 0 && self.msg_op.is_some() || op > 2 {
            self.broken = true; // not a stream this reader understands: stop reading it (it's forwarded all the same)
            return None;
        }
        let room = MAX_MESSAGE.saturating_sub(if op == 0 { self.msg.len() } else { 0 }) as u64;
        let oversized = op < 8 && len > room;
        if !oversized && ((self.buf.len() - at) as u64) < len {
            return None; // wait for the rest of the frame; nothing changes until it's all here
        }
        if op == 1 || op == 2 {
            self.msg_op = Some(op);
            self.msg_compressed = rsv1 && self.deflate.on;
            self.msg_over = false;
            self.msg.clear();
        }
        if oversized {
            // too big to keep: let the rest of this frame (and the message) pass unread
            self.msg_over = true;
            self.msg = Vec::new();
            let here = (self.buf.len() - at) as u64;
            if len > here {
                self.skip = len - here;
                self.pending_fin = fin;
                return Some(self.buf.len());
            }
            self.frame_done(fin, &[], on);
            return Some(at + len as usize);
        }
        let end = at + len as usize;
        let mut payload = self.buf[at..end].to_vec();
        if let Some(m) = mask {
            for (i, x) in payload.iter_mut().enumerate() {
                *x ^= m[i % 4];
            }
        }
        if op >= 8 {
            on(op, &payload);
        } else {
            self.frame_done(fin, &payload, on);
        }
        Some(end)
    }

    fn frame_done(&mut self, fin: bool, payload: &[u8], on: &mut OnMessage) {
        if !self.msg_over {
            self.msg.extend_from_slice(payload);
        }
        if !fin {
            return;
        }
        let op = self.msg_op.take().unwrap_or(1);
        let msg = std::mem::take(&mut self.msg);
        if self.msg_compressed {
            // the compressor's state carries on between messages unless it was agreed not to; a skipped message
            // leaves it unknown, and nothing after can be read
            if self.msg_over {
                if !self.deflate.no_context_takeover {
                    self.broken = true;
                }
                return;
            }
            match self.inflate(&msg) {
                Some(plain) => on(op, &plain),
                None => self.broken = true,
            }
        } else if !self.msg_over {
            on(op, &msg);
        }
    }

    fn inflate(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        let d = self.inflater.as_mut()?;
        let mut input = data.to_vec();
        input.extend_from_slice(&[0, 0, 0xff, 0xff]);
        let mut out = Vec::with_capacity(data.len() * 4 + 64);
        let start_in = d.total_in();
        loop {
            let used = (d.total_in() - start_in) as usize;
            if used >= input.len() {
                break;
            }
            if out.len() == out.capacity() {
                if out.len() >= MAX_MESSAGE {
                    return None;
                }
                out.reserve(out.len().max(4096));
            }
            let before = (d.total_in(), d.total_out());
            d.decompress_vec(&input[used..], &mut out, flate2::FlushDecompress::Sync).ok()?;
            if (d.total_in(), d.total_out()) == before && out.len() < out.capacity() {
                return None; // no progress with room to spare: corrupt
            }
        }
        if self.deflate.no_context_takeover {
            d.reset(false);
        }
        Some(out)
    }
}

/// One model request carried in the tunnel, until its end event.
struct Exchange {
    line: Map<String, Value>,
    sent: Instant,
    first: Option<Instant>,
    usage: Usage,
    /// the response id, from its response.created
    id: Option<String>,
    prewarm: bool,
    /// bcl's time on this exchange: reading its request and its events
    own: Duration,
}

/// The log for one tunnel: one record per exchange, and one for the tunnel itself when it closes.
pub struct WsLog {
    log: Logger,
    base: Map<String, Value>,
    session: Option<String>,
    pending: VecDeque<Exchange>,
    pub own: Duration,
    pub messages_up: u64,
    pub messages_down: u64,
    pub exchanges: u64,
}

const END_EVENTS: [&str; 5] = ["response.completed", "response.failed", "response.incomplete", "response.done", "error"];

impl WsLog {
    /// `base` holds what every record shares (ts is set per record): route, path, session.
    pub fn new(log: Logger, base: Map<String, Value>, session: Option<String>) -> WsLog {
        WsLog { log, base, session, pending: VecDeque::new(), own: Duration::ZERO, messages_up: 0, messages_down: 0, exchanges: 0 }
    }

    /// A whole message from the client.
    pub fn client_message(&mut self, op: u8, payload: &[u8]) {
        if op != 1 && op != 2 {
            return;
        }
        let t = Instant::now();
        self.messages_up += 1;
        if let Ok(Value::Object(m)) = serde_json::from_slice::<Value>(payload) {
            if m.get("type").and_then(Value::as_str) == Some("response.create") {
                self.start(m, payload.len());
                if let Some(x) = self.pending.back_mut() {
                    x.own += t.elapsed();
                }
            }
        }
        self.own += t.elapsed();
    }

    fn start(&mut self, m: Map<String, Value>, bytes: usize) {
        // the request's fields sit beside "type" (or, in some versions, under "response")
        let req: Value = match m.get("response") {
            Some(Value::Object(r)) => Value::Object(r.clone()),
            _ => Value::Object(m),
        };
        let mut line = self.base.clone();
        line.insert("ts".into(), now_rfc3339().into());
        line.insert("format".into(), Format::OpenAiResponses.name().into());
        match Conversation::decode(Format::OpenAiResponses, &req) {
            Ok(c) => {
                line.insert("conv".into(), conversation_key(self.session.as_deref(), &c).into());
                line.insert("turns".into(), c.turns.len().into());
                if c.field("previous_response_id").is_some_and(|v| !v.is_null()) {
                    line.insert("previous_response_id".into(), true.into());
                }
            }
            Err(e) => {
                line.insert("conv".into(), self.session.clone().into());
                line.insert("parse_error".into(), e.0.chars().take(120).collect::<String>().into());
            }
        }
        line.insert("req_bytes".into(), bytes.into());
        line.insert("est_tokens".into(), bytes.div_ceil(4).into());
        let prewarm = req.get("generate").and_then(Value::as_bool) == Some(false);
        if prewarm {
            line.insert("generate".into(), false.into());
        }
        self.exchanges += 1;
        self.pending.push_back(Exchange { line, sent: Instant::now(), first: None, usage: Usage::default(), id: None, prewarm, own: Duration::ZERO });
    }

    /// A whole message from the server.
    pub fn server_message(&mut self, op: u8, payload: &[u8]) {
        if op != 1 && op != 2 {
            return;
        }
        let t = Instant::now();
        self.messages_down += 1;
        // only these are worth parsing; the rest are deltas
        let worth = contains(payload, b"response.created") || END_EVENTS.iter().any(|e| contains(payload, e.as_bytes())) || contains(payload, b"\"usage\"");
        if !self.pending.is_empty() && worth {
            if let Ok(v) = serde_json::from_slice::<Value>(payload) {
                self.event(&v, t);
            }
        }
        self.own += t.elapsed();
    }

    fn event(&mut self, v: &Value, t: Instant) {
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        let id = v.get("response").and_then(|r| r.get("id")).and_then(Value::as_str);
        if ty == "response.created" {
            // the oldest request still without a response is this one's
            let Some(i) = self.pending.iter().position(|x| x.id.is_none()) else { return };
            let x = &mut self.pending[i];
            x.id = id.map(String::from);
            x.first.get_or_insert(t);
            x.own += t.elapsed();
            if x.prewarm {
                let mut x = self.pending.remove(i).expect("index");
                x.line.insert("status".into(), ty.into());
                self.write(x, true);
            }
            return;
        }
        // an end event: by its response id; an error without one ends the oldest
        let i = match id {
            Some(id) => self.pending.iter().position(|x| x.id.as_deref() == Some(id)),
            None => (ty == "error").then_some(0),
        };
        let Some(i) = i else { return };
        let x = &mut self.pending[i];
        absorb_event(&mut x.usage, v);
        x.own += t.elapsed();
        if END_EVENTS.contains(&ty) {
            let mut x = self.pending.remove(i).expect("index");
            x.line.insert("status".into(), ty.into());
            self.write(x, true);
        }
    }

    fn write(&mut self, mut x: Exchange, complete: bool) {
        let now = Instant::now();
        if let Some(f) = x.first {
            x.line.insert("upstream_first_byte_ms".into(), crate::proxy::ms(f.duration_since(x.sent)).into());
        }
        x.line.insert("upstream_ms".into(), crate::proxy::ms(now.duration_since(x.sent)).into());
        if !x.usage.is_empty() {
            x.line.insert("usage".into(), x.usage.to_json());
        }
        // reading this request and its events; decoding the frames themselves is in the tunnel's record
        x.line.insert("overhead_ms".into(), crate::proxy::ms(x.own).into());
        x.line.insert("complete".into(), complete.into());
        self.log.write(Value::Object(x.line));
    }

    /// The tunnel closed: exchanges still open are logged as incomplete.
    pub fn close(&mut self) {
        while let Some(x) = self.pending.pop_front() {
            self.write(x, false);
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One frame as a client (masked) or server (unmasked) writes it.
    pub fn frame(fin: bool, rsv1: bool, op: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
        let mut f = vec![(if fin { 0x80 } else { 0 }) | (if rsv1 { 0x40 } else { 0 }) | op];
        let m = if mask.is_some() { 0x80 } else { 0 };
        match payload.len() {
            n if n < 126 => f.push(m | n as u8),
            n if n < 65536 => {
                f.push(m | 126);
                f.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                f.push(m | 127);
                f.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        match mask {
            Some(k) => {
                f.extend_from_slice(&k);
                f.extend(payload.iter().enumerate().map(|(i, b)| b ^ k[i % 4]));
            }
            None => f.extend_from_slice(payload),
        }
        f
    }

    fn deflate_raw(data: &[u8], c: &mut flate2::Compress) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len() + 64);
        c.compress_vec(data, &mut out, flate2::FlushCompress::Sync).unwrap();
        out.truncate(out.len() - 4); // RFC 7692: drop the 00 00 ff ff tail
        out
    }

    fn read_all(r: &mut FrameReader, stream: &[u8], cut: usize) -> Vec<(u8, Vec<u8>)> {
        let mut got = Vec::new();
        r.feed(&stream[..cut], &mut |op, p| got.push((op, p.to_vec())));
        r.feed(&stream[cut..], &mut |op, p| got.push((op, p.to_vec())));
        got
    }

    #[test]
    fn masked_fragmented_and_control_frames() {
        let big = vec![b'x'; 70_000];
        let mut s = frame(false, false, 1, b"{\"a\":", Some([1, 2, 3, 4]));
        s.extend(frame(true, false, 9, b"ping", Some([5, 6, 7, 8]))); // a control frame between fragments
        s.extend(frame(true, false, 0, b"1}", Some([9, 9, 9, 9])));
        s.extend(frame(true, false, 2, &big, None));
        for cut in [0, 1, 2, 5, 9, 12, 20, 40, s.len() - 3, s.len()] {
            let got = read_all(&mut FrameReader::new(Deflate::default()), &s, cut);
            assert_eq!(got, vec![(9, b"ping".to_vec()), (1, b"{\"a\":1}".to_vec()), (2, big.clone())], "cut at {cut}");
        }
    }

    #[test]
    fn permessage_deflate_with_and_without_context_takeover() {
        for takeover in [true, false] {
            let mut c = flate2::Compress::new(flate2::Compression::default(), false);
            let mut s = Vec::new();
            for m in [&b"{\"type\":\"response.created\"}"[..], b"{\"type\":\"response.created\"} again", b"third"] {
                if !takeover {
                    c.reset();
                }
                s.extend(frame(true, true, 1, &deflate_raw(m, &mut c), None));
            }
            for cut in 0..s.len() {
                let got = read_all(&mut FrameReader::new(Deflate { on: true, no_context_takeover: !takeover }), &s, cut);
                let texts: Vec<_> = got.iter().map(|(_, p)| String::from_utf8_lossy(p).to_string()).collect();
                assert_eq!(texts, ["{\"type\":\"response.created\"}", "{\"type\":\"response.created\"} again", "third"], "takeover {takeover}, cut {cut}");
            }
        }
        assert!(negotiated(Some("permessage-deflate; client_max_window_bits=15; server_no_context_takeover")).1.no_context_takeover);
        assert_eq!(negotiated(Some("x-webkit-deflate-frame")), Default::default());
    }

    #[test]
    fn exchanges_are_logged_one_by_one() {
        let (log, lines) = Logger::channel();
        let mut base = Map::new();
        base.insert("route".into(), "chatgpt".into());
        let mut w = WsLog::new(log, base, Some("general".into()));
        let req = br#"{"type":"response.create","model":"gpt-x","instructions":"I","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}],"stream":true}"#;
        for id in ["r1", "r2"] {
            w.client_message(1, req);
            w.server_message(1, format!(r#"{{"type":"response.created","response":{{"id":"{id}"}}}}"#).as_bytes());
            w.server_message(1, br#"{"type":"response.output_text.delta","delta":"ok"}"#);
            w.server_message(
                1,
                format!(r#"{{"type":"response.completed","response":{{"id":"{id}","usage":{{"input_tokens":10,"input_tokens_details":{{"cached_tokens":4}},"output_tokens":2}}}}}}"#).as_bytes(),
            );
        }
        w.client_message(1, req);
        w.close();
        let all: Vec<Value> = lines.try_iter().collect();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0]["conv"], all[1]["conv"]);
        assert!(all[0]["conv"].as_str().unwrap().starts_with("general/"));
        assert!(all[0].get("model").is_none(), "no body-derived model name in the log");
        assert_eq!(all[0]["req_bytes"], req.len());
        assert_eq!(all[0]["usage"], serde_json::json!({"input_tokens": 10, "output_tokens": 2, "cache_read_tokens": 4}));
        assert_eq!(all[0]["status"], "response.completed");
        assert_eq!(all[2]["complete"], false);
        assert!(!all.iter().any(|l| l.to_string().contains("\"hi\"")), "no content in the log");
    }

    /// Codex's way: a prewarm (generate: false) that only gets response.created, then the real request sent before
    /// that has finished; each end event goes to its own request by id.
    #[test]
    fn prewarm_and_overlapping_exchanges_match_by_id() {
        let (log, lines) = Logger::channel();
        let mut w = WsLog::new(log, Map::new(), None);
        w.client_message(1, br#"{"type":"response.create","model":"m","input":[],"generate":false}"#);
        w.server_message(1, br#"{"type":"codex.rate_limits"}"#);
        w.server_message(1, br#"{"type":"response.created","response":{"id":"warm"}}"#);
        w.client_message(1, br#"{"type":"response.create","model":"m","previous_response_id":"warm","input":[{"role":"user","content":"x"}]}"#);
        w.client_message(1, br#"{"type":"response.create","model":"m","input":[{"role":"user","content":"y"}]}"#);
        w.server_message(1, br#"{"type":"response.created","response":{"id":"a"}}"#);
        w.server_message(1, br#"{"type":"response.created","response":{"id":"b"}}"#);
        w.server_message(1, br#"{"type":"response.completed","response":{"id":"b","usage":{"input_tokens":2,"output_tokens":2}}}"#);
        w.server_message(1, br#"{"type":"response.completed","response":{"id":"a","usage":{"input_tokens":1,"output_tokens":1}}}"#);
        w.close();
        let all: Vec<Value> = lines.try_iter().collect();
        assert_eq!(all.len(), 3);
        assert_eq!((all[0]["generate"].clone(), all[0]["status"].clone(), all[0].get("usage").is_none()), (false.into(), "response.created".into(), true));
        assert_eq!((all[1]["turns"].clone(), all[1]["usage"]["input_tokens"].clone()), (1.into(), 2.into()), "b's usage on b");
        assert_eq!((all[2]["previous_response_id"].clone(), all[2]["usage"]["input_tokens"].clone()), (true.into(), 1.into()), "a's usage on a");
        assert!(all.iter().all(|l| l["complete"] == true && l["overhead_ms"].is_number()));
    }
}
