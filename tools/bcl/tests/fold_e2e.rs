//! Phase 3 through the proxy, against a fake upstream: folding off is phase 2 exactly; on, long requests go folded
//! and valid, with their folds and images read back over MCP; a folded request the API refuses gets its 400 and is
//! never sent again (the next one goes unfolded); and HQ hands bcl a summariser on loopback (and only there), whose summaries the folds then carry.

mod common;

use bcl::config::Config;
use bcl::log::Logger;
use bcl::session::session_key;
use bytes::Bytes;
use common::{Fmt, Synth};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

const SECRET: &str = "0123456789abcdef0123456789abcdef-test-secret";

#[derive(Default, Clone)]
struct Seen {
    path: String,
    body: Vec<u8>,
    auth: Option<String>,
}

/// Answers a model request with JSON usage in proportion to its size (3 bytes a token), or 400 when `refuse_folds` and
/// the body is folded; a summariser request with a fixed summary. Keeps everything it got.
async fn upstream(seen: Arc<Mutex<Vec<Seen>>>, refuse_folds: bool) -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (s, _) = l.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let seen = seen.clone();
                    async move {
                        let path = req.uri().path().to_string();
                        let auth = req.headers().get("authorization").map(|v| v.to_str().unwrap().to_string());
                        let body = req.into_body().collect().await.unwrap().to_bytes().to_vec();
                        let text = String::from_utf8_lossy(&body).to_string();
                        seen.lock().unwrap().push(Seen { path: path.clone(), body: body.clone(), auth });
                        let (status, answer) = if path.ends_with("/chat/completions") && text.contains("You compress an old part") {
                            (
                                200,
                                json!({ "choices": [{ "message": { "role": "assistant", "content": "<think>hmm</think>Decisions:\n- the fake model's summary, kept verbatim" } }] }),
                            )
                        } else if refuse_folds && text.contains("[bcl fold F") {
                            (400, json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "no" } }))
                        } else {
                            (200, json!({ "id": "m", "usage": { "input_tokens": body.len() / 3, "output_tokens": 5 } }))
                        };
                        let r: Response<Full<Bytes>> = Response::builder()
                            .status(status)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(answer.to_string())))
                            .unwrap();
                        Ok::<_, Infallible>(r)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(s), svc).await;
            });
        }
    });
    addr
}

async fn bcl_at(up: SocketAddr, more: &[&str]) -> (SocketAddr, std::sync::mpsc::Receiver<Value>) {
    let mut args: Vec<String> = vec!["--listen".into(), "127.0.0.1:0".into(), "--route".into(), format!("anthropic=http://{up}")];
    args.extend(more.iter().map(|s| s.to_string()));
    let cfg = Config::from_args(args, |k| (k == "BCL_SECRET").then(|| SECRET.to_string())).unwrap();
    let (log, lines) = Logger::channel();
    let (addr, _) = bcl::proxy::start(cfg, log).await.unwrap();
    (addr, lines)
}

async fn post(url: String, headers: &[(&str, String)], body: Vec<u8>) -> (u16, Vec<u8>) {
    let client: Client<HttpConnector, Full<Bytes>> = Client::builder(TokioExecutor::new()).build(HttpConnector::new());
    let mut b = Request::post(url).header("content-type", "application/json");
    for (k, v) in headers {
        b = b.header(*k, v.as_str());
    }
    let r = client.request(b.body(Full::new(Bytes::from(body))).unwrap()).await.unwrap();
    let status = r.status().as_u16();
    (status, r.into_body().collect().await.unwrap().to_bytes().to_vec())
}

/// The model requests' lines (not MCP, not control), in order.
fn model_line(lines: &std::sync::mpsc::Receiver<Value>) -> Value {
    loop {
        let l = lines.recv_timeout(Duration::from_secs(10)).expect("a log line");
        if l.get("kind").is_none() {
            return l;
        }
    }
}

fn db_args(name: &str, extra: &[&str]) -> Vec<String> {
    let db = common::tmp_db(name);
    let mut a: Vec<String> =
        ["--fold-db", db.to_str().unwrap(), "--elide", "--keep-turns", "4", "--soft-limit-tokens", "100000000"].iter().map(|s| s.to_string()).collect();
    a.extend(extra.iter().map(|s| s.to_string()));
    a
}

const FOLD: [&str; 6] = ["--fold", "--fold-soft-limit-tokens", "10000", "--fold-chunk-tokens", "2000", "--image-batch"];

fn keyed() -> [(&'static str, String); 2] {
    [("x-bcl-session", "general".into()), ("x-bcl-key", session_key(SECRET, "general"))]
}

/// Hand bcl the fake upstream as its summariser, as HQ does with the local model's proxy (folds need one).
async fn give_model(bcl: SocketAddr, up: SocketAddr) {
    let msg = json!({ "summariser": { "url": format!("http://{up}/v1/chat/completions"), "model": "local-model" } });
    let (st, _) = post(format!("http://{bcl}/__bcl/control"), &[("x-bcl-secret", SECRET.to_string())], msg.to_string().into_bytes()).await;
    assert_eq!(st, 200);
}

/// The control line give_model logged, out of the way of the model lines.
fn control_line(lines: &std::sync::mpsc::Receiver<Value>) {
    assert_eq!(lines.recv_timeout(Duration::from_secs(5)).unwrap()["kind"], "control");
}

async fn recall(bcl: SocketAddr, id: &str) -> Value {
    let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "bcl_recall", "arguments": { "id": id } } });
    let h = [("x-bcl-session", "general".to_string()), ("authorization", format!("Bearer {}", session_key(SECRET, "general")))];
    let (_, r) = post(format!("http://{bcl}/__bcl/mcp"), &h, msg.to_string().into_bytes()).await;
    serde_json::from_slice::<Value>(&r).unwrap()["result"].clone()
}

#[tokio::test]
async fn folding_off_is_phase_2_exactly() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone(), false).await;
    let args = db_args("fe-off", &[]);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>()).await;
    let mut s = Synth::new(Fmt::Anthropic, 41);
    s.image_chance = 0.2;
    for _ in 0..60 {
        s.exchange();
    }
    let body = s.bytes();
    let (st, _) = post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), body.clone()).await;
    assert_eq!(st, 200);
    assert_eq!(seen.lock().unwrap()[0].body, body, "phase 2 with nothing due: the original bytes");
    let l = model_line(&lines);
    assert!(l.get("fold").is_none(), "{l}");
    assert!(l.get("elide").is_some(), "{l}");
}

#[tokio::test]
async fn folded_through_the_proxy_with_folds_and_images_read_back() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone(), false).await;
    let mut extra = FOLD.to_vec();
    extra.push("2");
    let args = db_args("fe-on", &extra);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>()).await;
    give_model(bcl, up).await;
    control_line(&lines);
    let mut s = Synth::new(Fmt::Anthropic, 43);
    s.image_chance = 0.15;
    let mut folded = 0;
    for _ in 0..50 {
        s.exchange();
        let body = s.bytes();
        let (st, _) = post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), body.clone()).await;
        assert_eq!(st, 200);
        let l = model_line(&lines);
        let f = &l["fold"];
        assert!(f.get("error").is_none(), "{l}");
        if f["new"].as_u64().unwrap() > 0 {
            folded += 1;
        }
        // nothing from the body in the log, not even a fold id
        assert!(!l.to_string().contains("bcl fold") && !l.to_string().contains("F1/"), "{l}");
        tokio::time::sleep(Duration::from_millis(10)).await; // the summary writer runs in the background
    }
    assert!(folded > 0);
    let last = seen.lock().unwrap().last().unwrap().clone();
    let sent: Value = serde_json::from_slice(&last.body).unwrap();
    let text = sent["messages"][1]["content"][0]["text"].as_str().unwrap().to_string();
    assert!(text.starts_with("[bcl fold F"), "{text}");
    // the fold's turns and an old image, back over MCP
    let id = text["[bcl fold ".len()..].split(':').next().unwrap();
    let r = recall(bcl, id).await;
    assert_eq!(r["isError"], false, "{r}");
    assert!(r["content"][0]["text"].as_str().unwrap().contains("=== turn ") || r["content"][0]["text"].as_str().unwrap().contains("an index of"));
    // here, old images leave the last exchanges and are folded at once (their ids are in the folds' transcripts); a
    // shorter conversation of the same channel, under the fold limit, has them stubbed in place
    let mut short = Synth::new(Fmt::Anthropic, 44);
    for _ in 0..2 {
        short.exchange_with(400, true);
    }
    for _ in 0..5 {
        short.exchange_with(300, false);
    }
    let mut b = short.body();
    b["messages"][0]["content"][0]["text"] = json!("Another conversation of the same channel.");
    post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), serde_json::to_vec(&b).unwrap()).await;
    let l = model_line(&lines);
    assert_eq!(l["fold"]["images_new"], 2, "{l}");
    let all = String::from_utf8_lossy(&seen.lock().unwrap().last().unwrap().body).to_string();
    let stub = all.split("[bcl: image elided").nth(1).expect("an old image stubbed");
    let img = stub.split("recall id ").nth(1).unwrap().split(' ').next().unwrap();
    let r = recall(bcl, img).await;
    assert_eq!(r["content"][1]["type"], "image", "{}", r.to_string().chars().take(300).collect::<String>());
    assert_eq!(r["content"][1]["data"], "iVBORw0KGgo".repeat(12_000));
    // calibrated against the usage, and still well under the client's size
    assert!(last.body.len() * 2 < s.bytes().len());
}

/// A folded request the API refuses (400): its headers have come, so it is never sent again. The client gets the
/// 400 as the API sent it, and its next request goes unfolded, as it sent it.
#[tokio::test]
async fn a_refused_folded_request_gets_its_400_and_is_never_sent_again() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone(), true).await;
    let mut extra = FOLD.to_vec();
    extra.push("100");
    let args = db_args("fe-refused", &extra);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>()).await;
    give_model(bcl, up).await;
    control_line(&lines);
    let mut s = Synth::new(Fmt::Anthropic, 47);
    let mut refused = None;
    let models = |seen: &Arc<Mutex<Vec<Seen>>>| seen.lock().unwrap().iter().filter(|x| x.path == "/v1/messages").cloned().collect::<Vec<_>>();
    for k in 0..60 {
        s.exchange();
        let body = s.bytes();
        let before = models(&seen).len();
        let (st, answer) = post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), body.clone()).await;
        let l = model_line(&lines);
        let got = models(&seen)[before..].to_vec();
        assert_eq!(got.len(), 1, "{k}: one upstream request per client request, never a second");
        if String::from_utf8_lossy(&got[0].body).contains("[bcl fold F") {
            assert_eq!(st, 400, "the client gets the API's answer");
            assert!(String::from_utf8_lossy(&answer).contains("invalid_request_error"));
            assert_eq!(l["status"], 400);
            assert_eq!(l["fold_rejected"], true, "{l}");
            assert!(l.get("retried").is_none(), "{l}");
            refused = Some(k);
            break;
        }
        assert_eq!(st, 200);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(refused.is_some(), "a fold was tried");
    // and the conversation isn't folded for a while: the client's next request goes as it sent it
    s.exchange();
    let body = s.bytes();
    let (st, _) = post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), body.clone()).await;
    assert_eq!(st, 200);
    let l = model_line(&lines);
    assert_eq!(l["fold"]["held"], "rejected", "{l}");
    assert_eq!(models(&seen).last().unwrap().body, body);
}

#[tokio::test]
async fn hq_hands_over_a_summariser_on_loopback_only() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone(), false).await;
    // phase 3 switched on at run time, as HQ does
    let args = db_args("fe-model", &["--fold-soft-limit-tokens", "10000", "--fold-chunk-tokens", "2000"]);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>()).await;
    let ctl = format!("http://{bcl}/__bcl/control");
    let sec = [("x-bcl-secret", SECRET.to_string())];
    // anywhere but loopback is refused: the summariser sees conversation text
    let (st, _) = post(ctl.clone(), &sec, br#"{"summariser":{"url":"http://100.78.76.2:8301/v1/chat/completions","model":"m"}}"#.to_vec()).await;
    assert_eq!(st, 400);
    let (st, _) = post(ctl.clone(), &[], br#"{"fold":true}"#.to_vec()).await;
    assert_eq!(st, 403, "control needs the secret");
    let msg = json!({ "fold": true, "summariser": { "url": format!("http://{up}/v1/chat/completions"), "model": "local-model", "key": "proxy-key-123" } });
    let (st, h) = post(ctl.clone(), &sec, msg.to_string().into_bytes()).await;
    assert_eq!(st, 200);
    let h: Value = serde_json::from_slice(&h).unwrap();
    assert_eq!((h["fold"].clone(), h["summariser"].clone()), (json!(true), json!(true)));
    let c = lines.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(c["kind"], "control");
    assert!(!c.to_string().contains("proxy-key-123") && !c.to_string().contains(&up.to_string()), "neither the key nor the address is logged");
    let mut s = Synth::new(Fmt::Anthropic, 53);
    let mut by_model = 0;
    for _ in 0..80 {
        s.exchange();
        post(format!("http://{bcl}/anthropic/v1/messages"), &keyed(), s.bytes()).await;
        let l = model_line(&lines);
        by_model += l["fold"]["by_model"].as_u64().unwrap_or(0);
        if by_model > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await; // the writer runs in the background
    }
    assert!(by_model > 0, "a fold carried the model's summary");
    let got = seen.lock().unwrap().clone();
    let asks: Vec<&Seen> = got.iter().filter(|x| x.path == "/v1/chat/completions").collect();
    assert!(!asks.is_empty());
    assert_eq!(asks[0].auth.as_deref(), Some("Bearer proxy-key-123"), "the proxy's key goes with it");
    let ask: Value = serde_json::from_slice(&asks[0].body).unwrap();
    assert_eq!(ask["model"], "local-model");
    let last: Value = serde_json::from_slice(&got.iter().rev().find(|x| x.path == "/v1/messages").unwrap().body).unwrap();
    let text = last["messages"][1]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("summary by the local model") && text.contains("the fake model's summary, kept verbatim") && !text.contains("<think>"), "{text}");
    // and taken away again
    let (_, h) = post(ctl, &sec, br#"{"summariser":null}"#.to_vec()).await;
    assert_eq!(serde_json::from_slice::<Value>(&h).unwrap()["summariser"], false);
}
