//! The one retry upstream: a connection that breaks before any answer (as a stale pooled TLS connection does, with
//! BadRecordMac) is tried again once, on a new connection, with the same bytes; never after the answer has begun,
//! never twice, never for a body that streamed through unbuffered.

use bcl::config::Config;
use bcl::log::Logger;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde_json::Value;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// How the fake upstream treats each connection, by its number (0 = the first).
#[derive(Clone, Copy, PartialEq)]
enum Fate {
    /// read part of the request, then close (unread data: the kernel sends a reset)
    Kill,
    /// read part of the request, then close with SO_LINGER 0 (a reset at once)
    Reset,
    /// read the request, answer the headers and a little of the body, then close
    HeadersThenClose,
    /// answer properly: 200 with a small JSON body
    Serve,
    /// read the whole request, then close without one byte of an answer
    SilentClose,
    /// read the whole request, send these bytes of an answer (part of a status line or of the headers), then close
    Partial(&'static [u8]),
    /// serve one request properly (so the connection goes back to the pool, having read bytes), then treat the
    /// next request on it as the inner fate says (SilentClose or Partial)
    ServeThen(&'static Fate),
}

/// Answer one request properly.
async fn serve_one(s: &mut TcpStream, b: &Arc<Mutex<Vec<Vec<u8>>>>) -> bool {
    let Some(body) = read_request(s).await else { return false };
    b.lock().unwrap().push(body);
    let answer = br#"{"id":"m","usage":{"input_tokens":12,"output_tokens":5}}"#;
    let head = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n", answer.len());
    s.write_all(head.as_bytes()).await.is_ok() && s.write_all(answer).await.is_ok()
}

/// The fates that end a connection after reading a whole request.
async fn end(s: &mut TcpStream, fate: Fate) {
    let _ = read_request(s).await;
    if let Fate::Partial(bytes) = fate {
        let _ = s.write_all(bytes).await;
        let _ = s.flush().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

struct Up {
    addr: SocketAddr,
    conns: Arc<AtomicUsize>,
    /// the bodies of the requests that were served
    bodies: Arc<Mutex<Vec<Vec<u8>>>>,
}

/// Read a whole HTTP/1.1 request with a Content-Length body; None if the peer went.
async fn read_request(s: &mut TcpStream) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let head_end = loop {
        let n = s.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_lowercase();
    let len: usize = head.lines().find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
    while buf.len() < head_end + len {
        let n = s.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Some(buf[head_end..head_end + len].to_vec())
}

async fn upstream(fates: Vec<Fate>) -> Up {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let conns = Arc::new(AtomicUsize::new(0));
    let bodies = Arc::new(Mutex::new(vec![]));
    let (c, b) = (conns.clone(), bodies.clone());
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            let i = c.fetch_add(1, Ordering::SeqCst);
            let fate = *fates.get(i).unwrap_or(fates.last().unwrap());
            let b = b.clone();
            tokio::spawn(async move {
                match fate {
                    Fate::Kill | Fate::Reset => {
                        let mut first = vec![0u8; 4096];
                        let _ = s.read(&mut first).await;
                        if fate == Fate::Reset {
                            #[allow(deprecated)] // blocking on drop is the point: a reset at once
                            let _ = s.set_linger(Some(Duration::ZERO));
                        }
                        drop(s);
                    }
                    Fate::HeadersThenClose => {
                        let _ = read_request(&mut s).await;
                        let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{\"id\":\"m\",").await;
                        let _ = s.flush().await;
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        drop(s);
                    }
                    Fate::Serve => {
                        // keep-alive: serve every request on this connection
                        while serve_one(&mut s, &b).await {}
                    }
                    Fate::SilentClose | Fate::Partial(_) => end(&mut s, fate).await,
                    Fate::ServeThen(next) => {
                        if serve_one(&mut s, &b).await {
                            end(&mut s, *next).await;
                        }
                    }
                }
            });
        }
    });
    Up { addr, conns, bodies }
}

async fn bcl(up: SocketAddr, more: &[&str]) -> (SocketAddr, std::sync::mpsc::Receiver<Value>) {
    let mut args: Vec<String> = vec!["--listen".into(), "127.0.0.1:0".into(), "--route".into(), format!("anthropic=http://{up}")];
    args.extend(more.iter().map(|s| s.to_string()));
    let cfg = Config::from_args(args, |_| None).unwrap();
    let (log, lines) = Logger::channel();
    let (addr, _) = bcl::proxy::start(cfg, log).await.unwrap();
    (addr, lines)
}

/// A request of about `n` bytes, as JSON (a Claude Code request in shape).
fn body(n: usize) -> Vec<u8> {
    let text = "x".repeat(n);
    serde_json::to_vec(&serde_json::json!({ "model": "claude-x", "messages": [{ "role": "user", "content": text }], "stream": false })).unwrap()
}

async fn post(bcl: SocketAddr, body: Vec<u8>) -> (u16, Result<Vec<u8>, String>) {
    let client: Client<HttpConnector, Full<Bytes>> = Client::builder(TokioExecutor::new()).build(HttpConnector::new());
    let req =
        Request::post(format!("http://{bcl}/anthropic/v1/messages")).header("content-type", "application/json").body(Full::new(Bytes::from(body))).unwrap();
    let r = client.request(req).await.unwrap();
    let status = r.status().as_u16();
    (status, r.into_body().collect().await.map(|b| b.to_bytes().to_vec()).map_err(|e| e.to_string()))
}

fn line(lines: &std::sync::mpsc::Receiver<Value>) -> Value {
    lines.recv_timeout(Duration::from_secs(10)).expect("a log line")
}

#[tokio::test]
async fn a_connection_killed_under_the_request_is_retried_once_on_a_new_one() {
    for fate in [Fate::Kill, Fate::Reset] {
        let up = upstream(vec![fate, Fate::Serve]).await;
        let (bcl, lines) = bcl(up.addr, &[]).await;
        let b = body(3 << 20); // large, as the failures were (2 to 8 MB)
        let (st, got) = post(bcl, b.clone()).await;
        assert_eq!(st, 200);
        assert!(got.unwrap().starts_with(br#"{"id":"m""#));
        assert_eq!(up.conns.load(Ordering::SeqCst), 2, "one retry, on a new connection");
        assert_eq!(up.bodies.lock().unwrap().as_slice(), &[b], "the same bytes, whole");
        let l = line(&lines);
        assert_eq!(l["status"], 200, "{l}");
        let why = l["retried"].as_str().expect("the retry is logged");
        assert!(["connection_reset", "broken_pipe", "closed_before_answer", "connection_closed", "io_error"].contains(&why), "{why}");
        assert!(l["retry_after_ms"].as_f64().is_some());
        assert_eq!(l["usage"]["input_tokens"], 12, "the answer read as usual: {l}");
    }
}

#[tokio::test]
async fn a_small_request_on_a_killed_connection_is_retried_too() {
    let up = upstream(vec![Fate::Kill, Fate::Serve]).await;
    let (bcl, lines) = bcl(up.addr, &[]).await;
    let (st, _) = post(bcl, body(100)).await;
    assert_eq!(st, 200);
    assert_eq!(up.conns.load(Ordering::SeqCst), 2);
    assert!(line(&lines)["retried"].is_string());
}

#[tokio::test]
async fn never_more_than_once() {
    let up = upstream(vec![Fate::Kill]).await; // every connection dies
    let (bcl, lines) = bcl(up.addr, &[]).await;
    let (st, got) = post(bcl, body(1 << 20)).await;
    assert_eq!(st, 502);
    assert!(String::from_utf8_lossy(&got.unwrap()).contains("can't be reached"));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(up.conns.load(Ordering::SeqCst), 2, "the first try and one retry, no more");
    let l = line(&lines);
    assert_eq!(l["status"], 502);
    assert!(l["retried"].is_string(), "{l}");
}

#[tokio::test]
async fn never_after_the_answer_has_begun() {
    let up = upstream(vec![Fate::HeadersThenClose, Fate::Serve]).await;
    let (bcl, lines) = bcl(up.addr, &[]).await;
    let (st, got) = post(bcl, body(1 << 20)).await;
    assert_eq!(st, 200, "the client has the upstream's headers");
    assert!(got.is_err(), "and a body cut off, as the upstream cut it");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(up.conns.load(Ordering::SeqCst), 1, "no second try once an answer has begun");
    let l = line(&lines);
    assert!(l.get("retried").is_none(), "{l}");
    assert_eq!(l["complete"], false);
}

#[tokio::test]
async fn never_for_a_body_that_streamed_through_unbuffered() {
    let up = upstream(vec![Fate::Kill, Fate::Serve]).await;
    let (bcl, lines) = bcl(up.addr, &["--max-inspect-bytes", "1024"]).await;
    let (st, _) = post(bcl, body(1 << 20)).await;
    assert_eq!(st, 502, "its bytes have gone: it can't be sent again");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(up.conns.load(Ordering::SeqCst), 1);
    let l = line(&lines);
    assert!(l.get("retried").is_none(), "{l}");
}

#[tokio::test]
async fn a_refused_connection_is_retried_once() {
    // nothing listens here: both tries are refused, and the answer is the usual 502
    let free = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
    let (bcl, lines) = bcl(free, &[]).await;
    let (st, _) = post(bcl, body(100)).await;
    assert_eq!(st, 502);
    assert_eq!(line(&lines)["retried"], "connect");
}

/// The boundary of the retry rule: a close after the whole request with not one byte of an answer is retried; a close
/// after any byte of one (part of the status line, part of the headers) never is, and the client gets a 502.
#[tokio::test]
async fn retried_only_before_any_byte_of_an_answer() {
    // zero bytes of an answer: retried
    let up = upstream(vec![Fate::SilentClose, Fate::Serve]).await;
    let (bcl1, lines) = bcl(up.addr, &[]).await;
    let b = body(64 << 10);
    let (st, _) = post(bcl1, b.clone()).await;
    assert_eq!(st, 200);
    assert_eq!(up.conns.load(Ordering::SeqCst), 2);
    assert_eq!(up.bodies.lock().unwrap().as_slice(), &[b]);
    assert!(line(&lines)["retried"].is_string());

    // one byte, part of a status line, then part of the headers: never retried
    for partial in [&b"H"[..], b"HTTP/1.1 2", b"HTTP/1.1 200 OK\r\ncontent-type: appl", b"HTTP/1.1 400 Bad Request\r\ncontent-length: 50\r\n"] {
        let up = upstream(vec![Fate::Partial(partial), Fate::Serve]).await;
        let (bcl2, lines) = bcl(up.addr, &[]).await;
        let (st, _) = post(bcl2, body(64 << 10)).await;
        assert_eq!(st, 502, "{:?}", String::from_utf8_lossy(partial));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(up.conns.load(Ordering::SeqCst), 1, "no second try after {:?}", String::from_utf8_lossy(partial));
        assert!(up.bodies.lock().unwrap().is_empty());
        let l = line(&lines);
        assert!(l.get("retried").is_none(), "{l}");
        assert_eq!(l["status"], 502);
    }
}

/// The same boundary on a pooled connection, which read a whole answer before: its earlier bytes don't count
/// against the next request, and the next request's own bytes do.
#[tokio::test]
async fn on_a_reused_connection_only_this_requests_answer_counts() {
    static SILENT: Fate = Fate::SilentClose;
    static PARTIAL: Fate = Fate::Partial(b"HTTP/1.1 200 OK\r\ncontent-le");
    for (then, retried) in [(&SILENT, true), (&PARTIAL, false)] {
        let up = upstream(vec![Fate::ServeThen(then), Fate::Serve]).await;
        let (bcl, lines) = bcl(up.addr, &[]).await;
        // bcl's second request reuses its pooled connection to the upstream
        let (st, _) = post(bcl, body(1000)).await;
        assert_eq!(st, 200);
        assert!(line(&lines).get("retried").is_none());
        let (st, _) = post(bcl, body(2000)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let l = line(&lines);
        if retried {
            assert_eq!(st, 200, "{l}");
            assert!(l["retried"].is_string(), "{l}");
            assert_eq!(up.conns.load(Ordering::SeqCst), 2, "the retry on a new connection");
            assert_eq!(up.bodies.lock().unwrap().len(), 2);
        } else {
            assert_eq!(st, 502, "{l}");
            assert!(l.get("retried").is_none(), "{l}");
            assert_eq!(up.conns.load(Ordering::SeqCst), 1, "the reused connection only");
        }
    }
}

/// The classifier on its own: a broken connection is retried only when nothing of an answer was read.
#[tokio::test]
async fn the_classifier_needs_nothing_read() {
    let up = upstream(vec![Fate::SilentClose]).await;
    let client: Client<HttpConnector, Full<Bytes>> = Client::builder(TokioExecutor::new()).build(HttpConnector::new());
    let req = Request::post(format!("http://{}/x", up.addr)).header("content-length", "2").body(Full::new(Bytes::from_static(b"{}"))).unwrap();
    let e = client.request(req).await.expect_err("the upstream closed");
    assert!(bcl::proxy::retry_reason(&e, true).is_some());
    assert!(bcl::proxy::retry_reason(&e, false).is_none(), "after any byte of an answer: never");
}
