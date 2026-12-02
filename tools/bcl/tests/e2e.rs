//! bcl between a client and a fake upstream on loopback: bodies byte-identical both ways, SSE relayed chunk by chunk
//! with no buffering, headers and status codes passed on, usage read from the stream, nothing secret in the log.

use bcl::config::Config;
use bcl::log::Logger;
use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::Value;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Notify};

/// A response body fed from a channel, so the fake upstream decides when each chunk goes.
struct ChanBody(mpsc::Receiver<Bytes>);

impl Body for ChanBody {
    type Data = Bytes;
    type Error = Infallible;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.0.poll_recv(cx).map(|o| o.map(|b| Ok(Frame::data(b))))
    }
}

type UpBody = http_body_util::combinators::BoxBody<Bytes, Infallible>;

#[derive(Default)]
struct Seen {
    body: Vec<u8>,
    headers: Vec<(String, String)>,
    path: String,
    trailers: Vec<(String, String)>,
    method: String,
}

/// One WebSocket frame: masked as a client sends it, or not, as a server does.
fn ws_frame(op: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
    let mut f = vec![0x80 | op];
    let m = if mask.is_some() { 0x80 } else { 0 };
    if payload.len() < 126 {
        f.push(m | payload.len() as u8);
    } else {
        f.push(m | 126);
        f.extend_from_slice(&(payload.len() as u16).to_be_bytes());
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

/// What the fake upstream answers on a WebSocket once it has the client's first frame: Responses events.
fn ws_server_stream() -> Vec<u8> {
    let mut v = ws_frame(1, br#"{"type":"response.created","response":{"id":"resp_1"}}"#, None);
    v.extend(ws_frame(1, br#"{"type":"response.output_text.delta","delta":"ok"}"#, None));
    v.extend(ws_frame(1, br#"{"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":30,"input_tokens_details":{"cached_tokens":12},"output_tokens":3}}}"#, None));
    v
}

/// A client frame's full length, once its header is in.
fn frame_len(b: &[u8]) -> Option<usize> {
    if b.len() < 2 {
        return None;
    }
    let mask = if b[1] & 0x80 != 0 { 4 } else { 0 };
    match b[1] & 0x7f {
        126 if b.len() >= 4 => Some(4 + mask + u16::from_be_bytes([b[2], b[3]]) as usize),
        126 | 127 => None,
        n => Some(2 + mask + n as usize),
    }
}

const SSE: [&str; 4] = [
    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":\"claude-x\",\"usage\":{\"input_tokens\":21,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":1800,\"output_tokens\":1}}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"o\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"k \\u00e9\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":4}",
    "}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
];

/// The fake upstream: /v1/messages streams SSE, waiting after the first chunk until the client says it has it;
/// /v1/chat/completions answers JSON; /limited answers 429; /fast answers a tiny body (the overhead runs).
async fn upstream(seen: Arc<Mutex<Seen>>, got_first: Arc<Notify>) -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (s, _) = l.accept().await.unwrap();
            let (seen, got_first) = (seen.clone(), got_first.clone());
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |mut req: Request<Incoming>| {
                    let (seen, got_first) = (seen.clone(), got_first.clone());
                    async move {
                        let path = req.uri().path_and_query().unwrap().to_string();
                        if req.headers().contains_key("upgrade") {
                            // a WebSocket: 101; then, once the client's first frame is in, Responses events; everything
                            // the client sent is kept until it closes
                            let headers = req.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
                            *seen.lock().unwrap() = Seen { body: vec![], headers, path, trailers: vec![], method: req.method().to_string() };
                            let on = hyper::upgrade::on(&mut req);
                            let seen = seen.clone();
                            tokio::spawn(async move {
                                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                                let mut io = TokioIo::new(on.await.unwrap());
                                let mut got = Vec::new();
                                let mut answered = false;
                                let mut buf = [0u8; 256];
                                while let Ok(n) = io.read(&mut buf).await {
                                    if n == 0 {
                                        break;
                                    }
                                    got.extend_from_slice(&buf[..n]);
                                    seen.lock().unwrap().body = got.clone();
                                    if !answered && frame_len(&got).is_some_and(|l| got.len() >= l) {
                                        answered = true;
                                        io.write_all(&ws_server_stream()).await.unwrap();
                                    }
                                }
                            });
                            let r: Response<UpBody> = Response::builder()
                                .status(101)
                                .header("connection", "upgrade")
                                .header("upgrade", "websocket")
                                .header("sec-websocket-accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
                                .body(Full::new(Bytes::new()).boxed())
                                .unwrap();
                            return Ok::<_, Infallible>(r);
                        }
                        let headers = req.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
                        let method = req.method().to_string();
                        let collected = req.into_body().collect().await.unwrap();
                        let trailers = collected
                            .trailers()
                            .map(|t| t.iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect())
                            .unwrap_or_default();
                        let body = collected.to_bytes().to_vec();
                        if !path.starts_with("/fast") {
                            *seen.lock().unwrap() = Seen { body, headers, path: path.clone(), trailers, method };
                        }
                        let r: Response<UpBody> = if path.starts_with("/v1/messages") {
                            let (tx, rx) = mpsc::channel(8);
                            tokio::spawn(async move {
                                tx.send(Bytes::from_static(SSE[0].as_bytes())).await.unwrap();
                                // the rest only once the client has the first chunk (or after 5 s, and the test fails)
                                let _ = tokio::time::timeout(Duration::from_secs(5), got_first.notified()).await;
                                for c in &SSE[1..] {
                                    tokio::time::sleep(Duration::from_millis(5)).await;
                                    let _ = tx.send(Bytes::from_static(c.as_bytes())).await;
                                }
                            });
                            Response::builder()
                                .header("content-type", "text/event-stream; charset=utf-8")
                                .header("request-id", "req_123")
                                .header("x-up", "1")
                                .body(ChanBody(rx).boxed())
                                .unwrap()
                        } else if path.starts_with("/v1/chat/completions") {
                            Response::builder()
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from_static(br#"{"id":"c1","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}"#)).boxed())
                                .unwrap()
                        } else if path.starts_with("/limited") {
                            Response::builder()
                                .status(429)
                                .header("retry-after", "7")
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from_static(br#"{"type":"error","error":{"type":"rate_limit_error"}}"#)).boxed())
                                .unwrap()
                        } else {
                            Response::builder()
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)).boxed())
                                .unwrap()
                        };
                        Ok::<_, Infallible>(r)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(s), svc).with_upgrades().await;
            });
        }
    });
    addr
}

async fn bcl(up: SocketAddr) -> (SocketAddr, std::sync::mpsc::Receiver<Value>) {
    bcl_with(up, &[]).await
}

async fn bcl_with(up: SocketAddr, more: &[&str]) -> (SocketAddr, std::sync::mpsc::Receiver<Value>) {
    let mut args: Vec<String> =
        vec!["--listen".into(), "127.0.0.1:0".into(), "--route".into(), format!("anthropic=http://{up}"), "--route".into(), format!("local=http://{up}/")];
    args.extend(more.iter().map(|s| s.to_string()));
    let cfg = Config::from_args(args, |_| None).unwrap();
    let (log, lines) = Logger::channel();
    let (addr, _) = bcl::proxy::start(cfg, log).await.unwrap();
    (addr, lines)
}

fn client() -> Client<HttpConnector, Full<Bytes>> {
    Client::builder(TokioExecutor::new()).build(HttpConnector::new())
}

fn next_line(lines: &std::sync::mpsc::Receiver<Value>) -> Value {
    lines.recv_timeout(Duration::from_secs(5)).expect("a log line")
}

// deliberately not canonical JSON: whitespace, an escape serde would rewrite, key order. It must arrive as sent.
const REQUEST: &str = "{ \"model\" : \"claude-x\",\n  \"system\":[{\"type\":\"text\",\"text\":\"You are G.\",\"cache_control\":{\"type\":\"ephemeral\"}}],\n  \"messages\": [ {\"role\":\"user\",\"content\":\"say ok \\u00e9\\/\"} ],\n  \"max_tokens\": 1e2, \"stream\": true }";

#[tokio::test]
async fn sse_passes_byte_for_byte_without_buffering() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let got_first = Arc::new(Notify::new());
    let up = upstream(seen.clone(), got_first.clone()).await;
    let (bcl, lines) = bcl(up).await;

    let req = Request::post(format!("http://{bcl}/anthropic/v1/messages?beta=true"))
        .header("content-type", "application/json")
        .header("x-api-key", "sk-ant-secret-key-never-logged")
        .header("authorization", "Bearer oauth-secret-token-never-logged")
        .header("cookie", "session=secret-cookie")
        .header("anthropic-beta", "oauth-2025-04-20,interleaved-thinking-2025-05-14")
        .header("x-bcl-session", "general")
        .header("connection", "keep-alive, x-drop-me")
        .header("x-drop-me", "hop")
        .body(Full::new(Bytes::from_static(REQUEST.as_bytes())))
        .unwrap();
    let t0 = Instant::now();
    let resp = client().request(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "text/event-stream; charset=utf-8");
    assert_eq!(resp.headers()["request-id"], "req_123");
    let mut body = resp.into_body();
    let mut got = Vec::new();
    let mut first_at = None;
    while let Some(f) = body.frame().await {
        if let Ok(d) = f.unwrap().into_data() {
            if first_at.is_none() {
                first_at = Some(t0.elapsed());
                got_first.notify_one();
            }
            got.extend_from_slice(&d);
        }
    }
    assert_eq!(String::from_utf8(got).unwrap(), SSE.concat(), "the response body changed");
    assert!(first_at.unwrap() < Duration::from_secs(2), "the first chunk waited for the rest: buffered");

    let s = seen.lock().unwrap();
    assert_eq!(s.body, REQUEST.as_bytes(), "the request body changed");
    assert_eq!(s.path, "/v1/messages?beta=true");
    let h = |k: &str| s.headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    assert_eq!(h("x-api-key"), Some("sk-ant-secret-key-never-logged"));
    assert_eq!(h("authorization"), Some("Bearer oauth-secret-token-never-logged"));
    assert_eq!(h("cookie"), Some("session=secret-cookie"));
    assert_eq!(h("anthropic-beta"), Some("oauth-2025-04-20,interleaved-thinking-2025-05-14"));
    assert_eq!(h("host"), Some(up.to_string().as_str()));
    assert_eq!(h("x-bcl-session"), None, "bcl's own header is for bcl");
    assert_eq!(h("x-drop-me"), None, "named by Connection: hop-by-hop");

    let line = next_line(&lines);
    let text = line.to_string();
    for secret in ["sk-ant-secret", "oauth-secret", "secret-cookie", "say ok"] {
        assert!(!text.contains(secret), "the log has {secret:?}: {text}");
    }
    assert_eq!(line["route"], "anthropic");
    assert_eq!(line["path"], "/v1/messages");
    assert_eq!(line["format"], "anthropic");
    assert!(line["model"].is_null(), "no body-derived model name in the log");
    assert_eq!(line["stream"], true);
    assert_eq!(line["status"], 200);
    assert_eq!(line["complete"], true);
    assert_eq!(line["req_bytes"], REQUEST.len());
    assert_eq!(line["resp_bytes"], SSE.concat().len());
    assert!(line["conv"].as_str().unwrap().starts_with("general/"));
    assert_eq!(line["usage"], serde_json::json!({ "input_tokens": 21, "output_tokens": 4, "cache_read_tokens": 1800, "cache_creation_tokens": 0 }));
    assert!(line["overhead_ms"].as_f64().unwrap() < 50.0);
}

#[tokio::test]
async fn json_usage_status_codes_and_errors() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let up = upstream(seen.clone(), Arc::new(Notify::new())).await;
    let (bcl, lines) = bcl(up).await;
    let c = client();

    // chat completions through /local, JSON body: usage read at the end
    let body = r#"{"model":"q","messages":[{"role":"system","content":"s"},{"role":"user","content":"u"}]}"#;
    let r = c
        .request(Request::post(format!("http://{bcl}/local/v1/chat/completions")).body(Full::new(Bytes::from_static(body.as_bytes()))).unwrap())
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let got = r.into_body().collect().await.unwrap().to_bytes();
    assert!(got.starts_with(br#"{"id":"c1""#));
    assert_eq!(seen.lock().unwrap().body, body.as_bytes());
    let line = next_line(&lines);
    assert_eq!(line["format"], "openai-chat");
    assert_eq!(line["usage"], serde_json::json!({ "input_tokens": 11, "output_tokens": 2 }));
    assert_eq!(line["conv"].as_str().unwrap().len(), 12, "no session header: the hash alone");

    // a status and its headers pass through
    let r = c.request(Request::get(format!("http://{bcl}/anthropic/limited")).body(Full::new(Bytes::new())).unwrap()).await.unwrap();
    assert_eq!(r.status(), 429);
    assert_eq!(r.headers()["retry-after"], "7");
    let _ = next_line(&lines);

    // a body that isn't JSON still goes through untouched (fail open), noted in the log
    let r =
        c.request(Request::post(format!("http://{bcl}/anthropic/x/v1/messages")).body(Full::new(Bytes::from_static(b"\x00not json{"))).unwrap()).await.unwrap();
    let _ = r.into_body().collect().await;
    assert_eq!(seen.lock().unwrap().body, b"\x00not json{");
    assert!(next_line(&lines)["parse_error"].is_string());

    // health; an unknown route; an upstream that isn't there
    let r = c.request(Request::get(format!("http://{bcl}/__bcl/health")).body(Full::new(Bytes::new())).unwrap()).await.unwrap();
    assert_eq!(r.status(), 200);
    let h: Value = serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(h["ok"], true);
    let r = c.request(Request::get(format!("http://{bcl}/nope/v1")).body(Full::new(Bytes::new())).unwrap()).await.unwrap();
    assert_eq!(r.status(), 404);

    let dead = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap(); // bound, then closed
    let cfg = Config::from_args(["--listen".into(), "127.0.0.1:0".into(), "--route".into(), format!("anthropic=http://{dead}")], |_| None).unwrap();
    let (log, lines2) = Logger::channel();
    let (b2, _) = bcl::proxy::start(cfg, log).await.unwrap();
    let r = c.request(Request::post(format!("http://{b2}/anthropic/v1/messages")).body(Full::new(Bytes::from_static(b"{}"))).unwrap()).await.unwrap();
    assert_eq!(r.status(), 502);
    assert_eq!(next_line(&lines2)["status"], 502);
}

// multi-threaded: the test blocks on the log line while the tunnel closes on another thread
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_is_tunnelled_and_each_exchange_logged() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let seen = Arc::new(Mutex::new(Seen::default()));
    let up = upstream(seen.clone(), Arc::new(Notify::new())).await;
    let (bcl, lines) = bcl(up).await;
    let req = Request::get(format!("http://{bcl}/anthropic@codex-chan/responses"))
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .header("sec-websocket-version", "13")
        .header("authorization", "Bearer chatgpt-secret")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let resp = client().request(req).await.unwrap();
    assert_eq!(resp.status(), 101);
    assert_eq!(resp.headers()["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    {
        let s = seen.lock().unwrap();
        let h = |k: &str| s.headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert_eq!(s.path, "/responses", "the session in the path is bcl's, not the API's");
        assert_eq!(h("upgrade").as_deref(), Some("websocket"));
        assert_eq!(h("sec-websocket-key").as_deref(), Some("dGhlIHNhbXBsZSBub25jZQ=="));
        assert_eq!(h("authorization").as_deref(), Some("Bearer chatgpt-secret"));
    }
    let mut io = TokioIo::new(hyper::upgrade::on(resp).await.unwrap());
    let request = br#"{"type":"response.create","model":"gpt-x","instructions":"You are Codex.","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"say ok secretly"}]}],"stream":true}"#;
    let sent = ws_frame(1, request, Some([7, 1, 9, 3]));
    // written in two pieces, to be read across a boundary
    io.write_all(&sent[..9]).await.unwrap();
    io.flush().await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    io.write_all(&sent[9..]).await.unwrap();
    let want = ws_server_stream();
    let mut got = vec![0u8; want.len()];
    io.read_exact(&mut got).await.unwrap();
    assert_eq!(got, want, "the server's frames changed");
    drop(io);
    let exchange = next_line(&lines);
    let tunnel = next_line(&lines);
    assert_eq!(seen.lock().unwrap().body, sent, "the client's frames changed");
    // one record for the model request inside the tunnel...
    assert_eq!(exchange["transport"], "websocket");
    assert_eq!(exchange["format"], "openai-responses");
    assert!(exchange["model"].is_null(), "no body-derived model name in the log");
    assert!(exchange["conv"].as_str().unwrap().starts_with("codex-chan/"));
    assert_eq!(exchange["req_bytes"], request.len());
    assert_eq!(exchange["est_tokens"], request.len().div_ceil(4));
    assert_eq!(exchange["usage"], serde_json::json!({ "input_tokens": 30, "output_tokens": 3, "cache_read_tokens": 12 }));
    assert_eq!(exchange["status"], "response.completed");
    assert!(exchange["upstream_ms"].as_f64().is_some() && exchange["upstream_first_byte_ms"].as_f64().is_some());
    assert_eq!(exchange["complete"], true);
    assert!(exchange["overhead_ms"].as_f64().is_some());
    // ...and one for the tunnel
    assert_eq!(tunnel["kind"], "tunnel");
    assert_eq!(tunnel["status"], 101);
    assert_eq!(tunnel["session"], "codex-chan");
    assert_eq!(tunnel["req_bytes"], sent.len());
    assert_eq!(tunnel["resp_bytes"], want.len());
    assert_eq!(tunnel["exchanges"], 1);
    assert!(tunnel["overhead_ms"].as_f64().is_some());
    for l in [&exchange, &tunnel] {
        let t = l.to_string();
        assert!(!t.contains("chatgpt-secret") && !t.contains("secretly"), "{t}");
    }
}

/// A request body with trailers: chunked, a Trailer header naming them.
struct WithTrailers(Option<Bytes>, Option<hyper::HeaderMap>);

impl Body for WithTrailers {
    type Data = Bytes;
    type Error = Infallible;
    fn poll_frame(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if let Some(d) = self.0.take() {
            return Poll::Ready(Some(Ok(Frame::data(d))));
        }
        Poll::Ready(self.1.take().map(|t| Ok(Frame::trailers(t))))
    }
}

#[tokio::test]
async fn trailers_and_the_inspection_cap() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let up = upstream(seen.clone(), Arc::new(Notify::new())).await;
    // a 1000-byte cap: the small request is inspected, the big ones stream through unread
    let (bcl, lines) = bcl_with(up, &["--max-inspect-bytes", "1000"]).await;
    let small = br#"{"model":"q","messages":[{"role":"user","content":"u"}]}"#.to_vec();
    let big = serde_json::to_vec(&serde_json::json!({ "model": "q", "messages": [{ "role": "user", "content": "x".repeat(5000) }] })).unwrap();
    let tclient: Client<HttpConnector, WithTrailers> = Client::builder(TokioExecutor::new()).build(HttpConnector::new());

    for (body, inspected) in [(small.clone(), true), (big.clone(), false)] {
        // chunked with trailers
        let mut t = hyper::HeaderMap::new();
        t.insert("x-checksum", "abc123".parse().unwrap());
        let req = Request::post(format!("http://{bcl}/local/v1/chat/completions"))
            .header("trailer", "x-checksum")
            .header("x-bcl-session", "chan")
            .header("x-bcl-trace", "keep-me")
            .body(WithTrailers(Some(Bytes::from(body.clone())), Some(t)))
            .unwrap();
        let r = tclient.request(req).await.unwrap();
        assert_eq!(r.status(), 200);
        let _ = r.into_body().collect().await.unwrap();
        {
            let s = seen.lock().unwrap();
            assert_eq!(s.body, body, "the body changed (inspected: {inspected})");
            assert_eq!(s.trailers, vec![("x-checksum".to_string(), "abc123".to_string())], "trailers lost (inspected: {inspected})");
            let h = |k: &str| s.headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
            assert_eq!(h("x-bcl-trace").as_deref(), Some("keep-me"), "only x-bcl-session is bcl's");
            assert_eq!(h("x-bcl-session"), None);
        }
        let line = next_line(&lines);
        assert_eq!(line["req_bytes"], body.len());
        assert_eq!(line["est_tokens"], body.len().div_ceil(4));
        if inspected {
            assert!(line["conv"].as_str().unwrap().starts_with("chan/"));
            assert_eq!(line["turns"], 1);
            assert!(line.get("inspected").is_none());
        } else {
            assert_eq!(line["inspected"], false);
            // streamed, not buffered: the key is still read from the bytes as they went (keyscan.rs)
            assert!(line["conv"].as_str().unwrap().starts_with("chan/"), "{line}");
            assert!(line.get("conv_partial").is_none());
        }
        assert_eq!(line["usage"], serde_json::json!({ "input_tokens": 11, "output_tokens": 2 }), "the response is still read");
    }

    // a Content-Length over the cap: not even started on, streamed through, identical
    let r =
        client().request(Request::post(format!("http://{bcl}/local/v1/chat/completions")).body(Full::new(Bytes::from(big.clone()))).unwrap()).await.unwrap();
    let _ = r.into_body().collect().await.unwrap();
    assert_eq!(seen.lock().unwrap().body, big);
    assert!(seen.lock().unwrap().headers.iter().any(|(k, v)| k == "content-length" && *v == big.len().to_string()), "the client's framing kept");
    let line = next_line(&lines);
    assert_eq!((line["inspected"].clone(), line["req_bytes"].clone()), (Value::Bool(false), Value::from(big.len())));
    assert_eq!(line["conv"].as_str().unwrap().len(), 12, "no session header: the hash alone, not nothing");
}

/// One request written by hand to bcl, framed exactly as given (hyper's client won't send a GET with a body), and
/// the status line it answers with.
async fn raw_request(bcl: SocketAddr, head: &str, body: &[u8]) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = tokio::net::TcpStream::connect(bcl).await.unwrap();
    s.write_all(head.as_bytes()).await.unwrap();
    s.write_all(body).await.unwrap();
    let mut got = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut got)).await;
    String::from_utf8_lossy(&got).lines().next().unwrap_or("").to_string()
}

/// `body` in HTTP/1.1 chunks of `size` bytes, with the last chunk.
fn chunked(body: &[u8], size: usize) -> Vec<u8> {
    let mut out = Vec::new();
    for c in body.chunks(size) {
        out.extend_from_slice(format!("{:x}\r\n", c.len()).as_bytes());
        out.extend_from_slice(c);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

#[tokio::test]
async fn a_bodys_framing_is_kept_for_any_method_over_the_cap_or_not() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let up = upstream(seen.clone(), Arc::new(Notify::new())).await;
    let (bcl, lines) = bcl_with(up, &["--max-inspect-bytes", "1000"]).await;
    let big = serde_json::to_vec(&serde_json::json!({ "model": "q", "messages": [{ "role": "user", "content": "z\u{e9}".repeat(3000) }] })).unwrap();
    let small = br#"{"model":"q","messages":[{"role":"user","content":"u"}]}"#.to_vec();
    for method in ["POST", "GET", "PUT", "DELETE"] {
        for (body, inspected) in [(&big, false), (&small, true)] {
            for framing in ["chunked", "length"] {
                let what = format!("{method} {framing} inspected={inspected}");
                let mut head = format!("{method} /local/v1/chat/completions HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-type: application/json\r\n");
                let wire = if framing == "chunked" {
                    head.push_str("transfer-encoding: chunked\r\n\r\n");
                    chunked(body, 777)
                } else {
                    head.push_str(&format!("content-length: {}\r\n\r\n", body.len()));
                    body.to_vec()
                };
                *seen.lock().unwrap() = Seen::default();
                let status = raw_request(bcl, &head, &wire).await;
                assert!(status.starts_with("HTTP/1.1 200"), "{what}: {status}");
                let s = seen.lock().unwrap();
                assert_eq!(s.method, method, "{what}");
                assert!(s.body == *body, "{what}: the body upstream differs ({} bytes, sent {})", s.body.len(), body.len());
                let h = |k: &str| s.headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
                if framing == "chunked" {
                    assert_eq!(h("transfer-encoding").as_deref(), Some("chunked"), "{what}: kept chunked");
                    assert_eq!(h("content-length"), None, "{what}");
                } else {
                    assert_eq!(h("content-length"), Some(body.len().to_string()), "{what}: the client's Content-Length");
                    assert_eq!(h("transfer-encoding"), None, "{what}");
                }
                drop(s);
                let line = next_line(&lines);
                assert_eq!(line["req_bytes"], body.len(), "{what}");
                assert_eq!(line.get("inspected").is_none(), inspected, "{what}: {line}");
            }
        }
    }
    // a GET with no body at all still goes with none
    *seen.lock().unwrap() = Seen::default();
    let status = raw_request(bcl, "GET /local/v1/models HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n", b"").await;
    assert!(status.starts_with("HTTP/1.1 200"), "{status}");
    let s = seen.lock().unwrap();
    assert!(s.body.is_empty());
    assert!(!s.headers.iter().any(|(k, _)| k == "transfer-encoding"), "no body: not made chunked");
}

/// The key of a conversation's request: as bcl logs it, sent with a session or not.
async fn logged_key(
    c: &Client<HttpConnector, Full<Bytes>>,
    bcl: SocketAddr,
    lines: &std::sync::mpsc::Receiver<Value>,
    body: &[u8],
    session: Option<&str>,
) -> Value {
    let mut req = Request::post(format!("http://{bcl}/anthropic/v1/messages"));
    if let Some(s) = session {
        req = req.header("x-bcl-session", s);
    }
    let r = c.request(req.body(Full::new(Bytes::from(body.to_vec()))).unwrap()).await.unwrap();
    let _ = r.into_body().collect().await.unwrap();
    next_line(lines)
}

#[tokio::test]
async fn requests_over_the_cap_still_get_their_own_conversation_key() {
    let up = upstream(Arc::new(Mutex::new(Seen::default())), Arc::new(got_first_never())).await;
    let (small_cap, small_lines) = bcl_with(up, &["--max-inspect-bytes", "1000"]).await;
    let (big_cap, big_lines) = bcl(up).await;
    let c = client();
    // two conversations in one session, each long enough to go over the cap; messages before the system prompt,
    // as Claude Code orders them, so the scanner has to find the system prompt after a long list
    let conv = |first: &str| {
        let mut msgs = vec![serde_json::json!({"role": "user", "content": first})];
        for i in 0..40 {
            msgs.push(serde_json::json!({"role": if i % 2 == 0 {"assistant"} else {"user"}, "content": "z".repeat(200)}));
        }
        serde_json::to_vec(&serde_json::json!({"model": "m", "messages": msgs, "system": [{"type": "text", "text": "You are G."}], "stream": true})).unwrap()
    };
    let (a, b) = (conv("the first conversation"), conv("a sub-agent's task"));
    assert!(a.len() > 1000 && b.len() > 1000);

    for session in [Some("general"), None] {
        let ka = logged_key(&c, small_cap, &small_lines, &a, session).await;
        let kb = logged_key(&c, small_cap, &small_lines, &b, session).await;
        assert_eq!((ka["inspected"].clone(), kb["inspected"].clone()), (Value::Bool(false), Value::Bool(false)));
        assert_ne!(ka["conv"], kb["conv"], "two conversations in one session collapsed into one key");
        match session {
            Some(s) => assert!(ka["conv"].as_str().unwrap().starts_with(&format!("{s}/"))),
            None => assert_eq!(ka["conv"].as_str().unwrap().len(), 12, "no session: the hash alone"),
        }
        // the same conversation buffered and inspected gets the same key
        let full = logged_key(&c, big_cap, &big_lines, &a, session).await;
        assert!(full.get("inspected").is_none());
        assert_eq!(full["conv"], ka["conv"], "streamed and buffered keys differ");
    }
}

fn got_first_never() -> Notify {
    Notify::new()
}

/// A model value carrying a secret is never logged; nor anything else from a body.
#[tokio::test]
async fn body_strings_never_reach_the_log() {
    let up = upstream(Arc::new(Mutex::new(Seen::default())), Arc::new(Notify::new())).await;
    let (bcl, lines) = bcl(up).await;
    let c = client();
    let key = format!("sk-ant-api03-{}", "Q".repeat(95));
    for model in [format!("claude-x {key}"), key.clone(), r#"claude"}, {"leak": "x"#.into(), "x".repeat(65)] {
        let body = serde_json::to_vec(&serde_json::json!({"model": model, "messages": [{"role": "user", "content": "private words"}]})).unwrap();
        let line = logged_key(&c, bcl, &lines, &body, None).await;
        assert!(line["model"].is_null(), "{line}");
        let text = line.to_string();
        assert!(!text.contains("sk-ant") && !text.contains("QQQQ") && !text.contains("leak") && !text.contains("private"), "{text}");
    }
    // the model name is never logged at all (any body-derived string could carry a credential)
    let line = logged_key(&c, bcl, &lines, br#"{"model":"claude-opus-5-5","messages":[]}"#, None).await;
    assert!(line["model"].is_null());
    let line = logged_key(&c, bcl, &lines, br#"{"model":{"secret":"sk-ant-zzz"},"messages":[]}"#, None).await;
    assert!(line["model"].is_null());
    assert!(!line.to_string().contains("sk-ant"));
    // a body that isn't JSON: the parse error names the kind and the position, never the text
    let line = logged_key(&c, bcl, &lines, br#"{"model": sk-ant-unquoted-secret}"#, None).await;
    let e = line["parse_error"].as_str().unwrap();
    assert!(e.starts_with("not JSON (syntax error at line 1"), "{e}");
    assert!(!line.to_string().contains("sk-ant"));
}

/// The client sees exactly the upstream's headers minus hop-by-hop ones: no Date of hyper's own when the upstream
/// sends none. The upstream here writes its response by hand, so nothing adds headers on its side either.
#[tokio::test]
async fn the_client_gets_exactly_the_upstreams_headers() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up = l.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            tokio::spawn(async move {
                let mut got = Vec::new();
                let mut buf = [0u8; 4096];
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = s.read(&mut buf).await.unwrap();
                    if n == 0 {
                        return;
                    }
                    got.extend_from_slice(&buf[..n]);
                }
                let resp = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-up-one: 1\r\nrequest-id: req_9\r\nconnection: keep-alive, x-hop\r\nx-hop: gone\r\nkeep-alive: timeout=5\r\ncontent-length: 2\r\n\r\n{}";
                s.write_all(resp.as_bytes()).await.unwrap();
                let _ = s.shutdown().await;
            });
        }
    });
    let (bcl, _lines) = bcl(up).await;
    // the client side by hand too, to see every header line bcl wrote
    let mut s = tokio::net::TcpStream::connect(bcl).await.unwrap();
    s.write_all(b"GET /anthropic/v1/models HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").await.unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8(raw).unwrap();
    let head = text.split("\r\n\r\n").next().unwrap();
    let mut names: Vec<String> = head.lines().skip(1).map(|l| l.split(':').next().unwrap().trim().to_ascii_lowercase()).collect();
    names.retain(|n| !["connection", "keep-alive", "transfer-encoding", "proxy-connection", "te", "upgrade", "trailer"].contains(&n.as_str()));
    names.sort();
    assert_eq!(names, ["content-length", "content-type", "request-id", "x-up-one"], "{head}");
    assert!(text.ends_with("{}"));
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// 200 requests direct to the fake upstream and 200 through bcl: the difference is bcl's cost. Run with
/// `cargo test --release --test e2e -- --ignored --nocapture overhead`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn overhead() {
    let up = upstream(Arc::new(Mutex::new(Seen::default())), Arc::new(Notify::new())).await;
    let (bcl, lines) = bcl(up).await;
    let c = client();
    // a realistic request size: a 300 KB conversation
    let big = Bytes::from(serde_json::to_vec(&serde_json::json!({ "model": "m", "messages": (0..300).map(|i| serde_json::json!({"role": if i % 2 == 0 {"user"} else {"assistant"}, "content": "x".repeat(1000)})).collect::<Vec<_>>() })).unwrap());
    for (label, body) in [("tiny", Bytes::from_static(br#"{"model":"m","messages":[{"role":"user","content":"hi"}]}"#)), ("300KB", big)] {
        let run = |base: String| {
            let (c, body) = (c.clone(), body.clone());
            async move {
                let mut t = Vec::new();
                for i in 0..220 {
                    let s = Instant::now();
                    let r = c.request(Request::post(format!("{base}/fast/v1/messages")).body(Full::new(body.clone())).unwrap()).await.unwrap();
                    let _ = r.into_body().collect().await.unwrap();
                    if i >= 20 {
                        t.push(s.elapsed().as_secs_f64() * 1e3); // after 20 warm-ups
                    }
                }
                t
            }
        };
        let mut direct = run(format!("http://{up}")).await;
        let mut via = run(format!("http://{bcl}/anthropic")).await;
        let mut own: Vec<f64> = (0..220).map(|_| next_line(&lines)["overhead_ms"].as_f64().unwrap()).skip(20).collect();
        let (d50, d95, v50, v95) = (pct(&mut direct, 0.5), pct(&mut direct, 0.95), pct(&mut via, 0.5), pct(&mut via, 0.95));
        println!("{label}: direct p50 {d50:.3} ms p95 {d95:.3} ms | via bcl p50 {v50:.3} ms p95 {v95:.3} ms | added p50 {:.3} ms p95 {:.3} ms | bcl's own time p50 {:.3} ms p95 {:.3} ms", v50 - d50, v95 - d95, pct(&mut own, 0.5), pct(&mut own, 0.95));
    }
}
