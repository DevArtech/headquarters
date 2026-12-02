//! Phase 2 through the proxy, against a fake upstream: elision off is still byte-identical (whatever headers come);
//! on, a request with its session's key goes elided, valid and correctly framed; bcl_recall over MCP gives the
//! originals back to that session alone; HQ's control switch; and fail-open on malformed input or a broken store.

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
    body: Vec<u8>,
    headers: Vec<(String, String)>,
}

/// Answers every request with a JSON body carrying usage, and keeps what it got.
async fn upstream(seen: Arc<Mutex<Vec<Seen>>>) -> SocketAddr {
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
                        let headers = req.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
                        let body = req.into_body().collect().await.unwrap().to_bytes().to_vec();
                        seen.lock().unwrap().push(Seen { body, headers });
                        let r: Response<Full<Bytes>> = Response::builder()
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from_static(br#"{"id":"m","usage":{"input_tokens":12,"cache_read_input_tokens":90000,"cache_creation_input_tokens":3000,"output_tokens":5}}"#)))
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

async fn bcl_at(up: SocketAddr, more: &[&str], secret: Option<&str>) -> (SocketAddr, std::sync::mpsc::Receiver<Value>) {
    let mut args: Vec<String> =
        vec!["--listen".into(), "127.0.0.1:0".into(), "--route".into(), format!("anthropic=http://{up}"), "--route".into(), format!("local=http://{up}/")];
    args.extend(more.iter().map(|s| s.to_string()));
    let secret = secret.map(String::from);
    let cfg = Config::from_args(args, move |k| if k == "BCL_SECRET" { secret.clone() } else { None }).unwrap();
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

async fn post(url: String, headers: &[(&str, String)], body: Vec<u8>) -> (u16, Vec<u8>) {
    let mut b = Request::post(url).header("content-type", "application/json");
    for (k, v) in headers {
        b = b.header(*k, v.as_str());
    }
    let r = client().request(b.body(Full::new(Bytes::from(body))).unwrap()).await.unwrap();
    let status = r.status().as_u16();
    (status, r.into_body().collect().await.unwrap().to_bytes().to_vec())
}

/// A long synthetic Claude Code conversation, well over a small soft limit.
fn long_conversation() -> Vec<u8> {
    let mut s = Synth::new(Fmt::Anthropic, 21);
    for _ in 0..40 {
        s.exchange_with(6000, false);
    }
    s.bytes()
}

const SMALL: [&str; 8] = ["--soft-limit-tokens", "2000", "--keep-turns", "4", "--batch-tokens", "1000", "--elide-min-bytes", "2048"];

fn with(extra: &[&str]) -> Vec<String> {
    SMALL.iter().chain(extra).map(|s| s.to_string()).collect()
}

#[tokio::test]
async fn elision_off_is_an_exact_pass_through() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone()).await;
    let db = common::tmp_db("off");
    let db_s = db.to_str().unwrap().to_string();
    // the flag off, a fold store named, a secret, and a request that even carries a key: nothing changes
    let args = with(&["--fold-db", &db_s]);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>(), Some(SECRET)).await;
    let body = long_conversation();
    let key = session_key(SECRET, "general");
    let (st, _) = post(format!("http://{bcl}/anthropic/v1/messages"), &[("x-bcl-session", "general".into()), ("x-bcl-key", key)], body.clone()).await;
    assert_eq!(st, 200);
    let s = seen.lock().unwrap()[0].clone();
    assert_eq!(s.body, body, "byte-identical with elision off");
    assert!(s.headers.iter().all(|(k, _)| k != "x-bcl-key" && k != "x-bcl-session"), "bcl's own headers never go upstream");
    let line = next_line(&lines);
    assert!(line.get("elide").is_none(), "{line}");
    assert_eq!(line["cache_read_share"], 0.968);
    assert!(!db.exists(), "no store made while off");
}

#[tokio::test]
async fn elision_on_through_the_proxy_and_recall_over_mcp() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone()).await;
    let db = common::tmp_db("on");
    let db_s = db.to_str().unwrap().to_string();
    let args = with(&["--elide", "--fold-db", &db_s]);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>(), Some(SECRET)).await;
    let body = long_conversation();
    let url = format!("http://{bcl}/anthropic/v1/messages?beta=true");

    // no key, a wrong key, another session's key: not elided
    for key in [None, Some("nope".to_string()), Some(session_key(SECRET, "car"))] {
        let mut h = vec![("x-bcl-session", "general".to_string())];
        if let Some(k) = key {
            h.push(("x-bcl-key", k));
        }
        post(url.clone(), &h, body.clone()).await;
        assert_eq!(seen.lock().unwrap().last().unwrap().body, body);
        assert!(next_line(&lines).get("elide").is_none());
    }

    // its own key: elided
    let h = [("x-bcl-session", "general".to_string()), ("x-bcl-key", session_key(SECRET, "general"))];
    let (st, _) = post(url.clone(), &h, body.clone()).await;
    assert_eq!(st, 200);
    let s = seen.lock().unwrap().last().unwrap().clone();
    assert!(s.body.len() < body.len() / 2, "{} -> {}", body.len(), s.body.len());
    let cl: usize = s.headers.iter().find(|(k, _)| k == "content-length").unwrap().1.parse().unwrap();
    assert_eq!(cl, s.body.len(), "framed by its new length");
    let sent: Value = serde_json::from_slice(&s.body).unwrap();
    assert_eq!(sent["messages"].as_array().unwrap().len(), 81);
    let line = next_line(&lines);
    let el = &line["elide"];
    assert_eq!(el["bytes_before"], body.len());
    assert_eq!(el["bytes_after"], s.body.len());
    assert_eq!(el["new"], 36, "{line}");
    assert_eq!(el["sticky"], 0);
    assert!(el["est_tokens_saved"].as_u64().unwrap() > 60_000);
    assert_eq!(line["req_bytes"], body.len(), "req_bytes is still the client's");
    let text = line.to_string();
    assert!(!text.contains("printer") && !text.contains("nozzle"), "no content in the log");

    // the same request again: the identical body (sticky), and the estimate now calibrated against the usage
    post(url.clone(), &h, body.clone()).await;
    let again = seen.lock().unwrap().last().unwrap().body.clone();
    assert_eq!(again, s.body, "sticky: byte for byte the same");
    let line2 = next_line(&lines);
    assert_eq!((line2["elide"]["new"].as_u64(), line2["elide"]["sticky"].as_u64()), (Some(0), Some(36)));
    assert_ne!(line2["elide"]["bytes_per_token"], line["elide"]["bytes_per_token"], "calibrated");

    // bcl_recall over MCP, as Claude Code calls it
    let mcp = format!("http://{bcl}/__bcl/mcp");
    let stub = sent["messages"][2]["content"][0]["content"].as_str().unwrap().to_string();
    let id = stub.split("recall id ").nth(1).unwrap().split(' ').next().unwrap().to_string();
    let call = |id: &str| {
        serde_json::to_vec(
            &json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "bcl_recall", "arguments": { "id": id, "page": 1 } } }),
        )
        .unwrap()
    };
    let (st, r) = post(mcp.clone(), &h, call(&id)).await;
    assert_eq!(st, 200);
    let r: Value = serde_json::from_slice(&r).unwrap();
    assert_eq!(r["result"]["isError"], false, "{r}");
    let original: Value = serde_json::from_slice(&body).unwrap();
    let orig_text = original["messages"][2]["content"][0]["content"].as_str().unwrap();
    assert!(r["result"]["content"][0]["text"].as_str().unwrap().ends_with(orig_text));
    let rl = next_line(&lines);
    assert_eq!((rl["kind"].as_str(), rl["recall"].as_bool()), (Some("mcp"), Some(true)));
    assert!(!rl.to_string().contains(&id), "not even the id in the log");

    // another session's key reads nothing of general's; no key or a wrong one is refused
    let car = [("x-bcl-session", "car".to_string()), ("x-bcl-key", session_key(SECRET, "car"))];
    let (st, r) = post(mcp.clone(), &car, call(&id)).await;
    assert_eq!(st, 200);
    let r: Value = serde_json::from_slice(&r).unwrap();
    assert_eq!(r["result"]["isError"], true);
    assert!(r["result"]["content"][0]["text"].as_str().unwrap().contains("No fold"));
    for bad in [vec![("x-bcl-session", "general".to_string())], vec![("x-bcl-session", "general".to_string()), ("x-bcl-key", session_key(SECRET, "car"))]] {
        let (st, _) = post(mcp.clone(), &bad, call(&id)).await;
        assert_eq!(st, 403);
    }
    // the bearer form, as the MCP config sends it: its own channel's token reads, another channel's or none is refused
    let bearer = |ch: &str, tok: String| vec![("x-bcl-session", ch.to_string()), ("authorization", format!("Bearer {tok}"))];
    let (st, r) = post(mcp.clone(), &bearer("general", session_key(SECRET, "general")), call(&id)).await;
    assert_eq!(st, 200);
    assert_eq!(serde_json::from_slice::<Value>(&r).unwrap()["result"]["isError"], false, "a later process of the same channel reads it");
    for bad in [
        bearer("general", session_key(SECRET, "car")),
        bearer("car", session_key(SECRET, "general")),
        bearer("general", "".into()),
        vec![("authorization", format!("Bearer {}", session_key(SECRET, "general")))], // no channel named
        vec![("x-bcl-session", "general".to_string()), ("authorization", format!("Basic {}", session_key(SECRET, "general")))],
    ] {
        let (st, _) = post(mcp.clone(), &bad, call(&id)).await;
        assert_eq!(st, 403, "{bad:?}");
    }
    let (st, _) = post(mcp.clone(), &h, br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.to_vec()).await;
    assert_eq!(st, 202);
    let g = client().request(Request::get(&mcp).body(Full::new(Bytes::new())).unwrap()).await.unwrap();
    assert_eq!(g.status(), 405);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&db).unwrap().permissions().mode() & 0o777, 0o600);
    }
}

#[tokio::test]
async fn hq_switches_elision_at_run_time() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone()).await;
    let db = common::tmp_db("control");
    let db_s = db.to_str().unwrap().to_string();
    let args = with(&["--fold-db", &db_s]);
    let (bcl, lines) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>(), Some(SECRET)).await;
    let ctl = format!("http://{bcl}/__bcl/control");
    let health = || async move {
        let r = client().request(Request::get(format!("http://{bcl}/__bcl/health")).body(Full::new(Bytes::new())).unwrap()).await.unwrap();
        serde_json::from_slice::<Value>(&r.into_body().collect().await.unwrap().to_bytes()).unwrap()
    };
    assert_eq!(health().await["elide"], false);
    assert_eq!(health().await["phase"], 3);
    assert_eq!((health().await["fold"].clone(), health().await["summariser"].clone()), (Value::Bool(false), Value::Bool(false)), "phase 3 is off unless asked");
    let (st, _) = post(ctl.clone(), &[("x-bcl-secret", "wrong".into())], br#"{"elide":true}"#.to_vec()).await;
    assert_eq!(st, 403);
    let (st, _) = post(ctl.clone(), &[], br#"{"elide":true}"#.to_vec()).await;
    assert_eq!(st, 403);
    let (st, r) = post(ctl.clone(), &[("x-bcl-secret", SECRET.into())], br#"{"elide":true}"#.to_vec()).await;
    assert_eq!(st, 200);
    assert_eq!(serde_json::from_slice::<Value>(&r).unwrap()["elide"], true);
    assert_eq!(next_line(&lines)["kind"], "control");
    let body = long_conversation();
    let h = [("x-bcl-session", "general".to_string()), ("x-bcl-key", session_key(SECRET, "general"))];
    post(format!("http://{bcl}/anthropic/v1/messages"), &h, body.clone()).await;
    assert!(seen.lock().unwrap().last().unwrap().body.len() < body.len());
    assert!(next_line(&lines)["elide"]["new"].as_u64().unwrap() > 0);
    // off again: the original bytes, and the folds stay readable
    post(ctl.clone(), &[("x-bcl-secret", SECRET.into())], br#"{"elide":false}"#.to_vec()).await;
    let _ = next_line(&lines);
    post(format!("http://{bcl}/anthropic/v1/messages"), &h, body.clone()).await;
    assert_eq!(seen.lock().unwrap().last().unwrap().body, body);
    let (_, r) = post(
        format!("http://{bcl}/__bcl/mcp"),
        &h,
        br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bcl_recall","arguments":{"id":"F1"}}}"#.to_vec(),
    )
    .await;
    assert_eq!(serde_json::from_slice::<Value>(&r).unwrap()["result"]["isError"], false);
    // with no secret configured (standalone, on the same store), there is no control and no recall at all
    let (bcl2, _) = bcl_at(up, &args.iter().map(String::as_str).collect::<Vec<_>>(), None).await;
    let (st, _) = post(format!("http://{bcl2}/__bcl/control"), &[("x-bcl-secret", "".into())], br#"{"elide":true}"#.to_vec()).await;
    assert_eq!(st, 403);
    let recall = br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bcl_recall","arguments":{"id":"F1"}}}"#.to_vec();
    for hs in [vec![], vec![("x-bcl-session", "general".to_string())], h.to_vec()] {
        let (st, r) = post(format!("http://{bcl2}/__bcl/mcp"), &hs, recall.clone()).await;
        assert_eq!(st, 403, "standalone: recall is off");
        assert!(!String::from_utf8_lossy(&r).contains("nominal"));
    }
    // and --elide is refused without a secret
    let mut cfg_args = vec!["--listen".to_string(), "127.0.0.1:0".into()];
    cfg_args.extend(with(&["--elide", "--fold-db", &db_s]));
    assert!(Config::from_args(cfg_args, |_| None).is_err());
}

#[tokio::test]
async fn fail_open_on_malformed_input_and_a_broken_store() {
    let seen = Arc::new(Mutex::new(vec![]));
    let up = upstream(seen.clone()).await;
    let (bcl, lines) =
        bcl_at(up, &["--elide", "--fold-db", "/dev/null/no/folds.db", "--soft-limit-tokens", "100", "--batch-tokens", "10", "--keep-turns", "1"], Some(SECRET))
            .await;
    let h = [("x-bcl-session", "g".to_string()), ("x-bcl-key", session_key(SECRET, "g"))];
    let url = format!("http://{bcl}/anthropic/v1/messages");
    for bad in [b"{\"messages\": [ {\"role\":".to_vec(), b"[1,2,3]".to_vec(), br#"{"messages":"nope"}"#.to_vec(), long_conversation()] {
        let (st, _) = post(url.clone(), &h, bad.clone()).await;
        assert_eq!(st, 200);
        assert_eq!(seen.lock().unwrap().last().unwrap().body, bad, "forwarded as it came");
        let line = next_line(&lines);
        assert!(line["elide"].get("error").is_some(), "{line}");
        assert!(!line.to_string().contains("printer"));
    }
    // the broken store's reason is a fixed code
    let (_, _) = post(url.clone(), &h, long_conversation()).await;
    assert_eq!(next_line(&lines)["elide"]["error"], "store_read_failed");
    // a compressed body isn't read for elision: forwarded as it is, no elide record
    let gz = vec![0x1f, 0x8b, 0, 0];
    post(url.clone(), &[h[0].clone(), h[1].clone(), ("content-encoding", "gzip".into())], gz.clone()).await;
    assert_eq!(seen.lock().unwrap().last().unwrap().body, gz);
    assert_eq!(next_line(&lines)["elide"]["error"], "a compressed body: forwarded as it came");
    // not a model request: nothing about elision at all
    let r = client()
        .request(Request::get(format!("http://{bcl}/anthropic/api/hello")).header("x-bcl-key", "1").body(Full::new(Bytes::new())).unwrap())
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert!(next_line(&lines).get("elide").is_none());
}

/// Bcl's own cost on a 3 MB request with elision on (decode, elide, encode): first batch and the sticky steady state.
/// `cargo test --release --test elide_e2e -- --ignored --nocapture overhead_3mb`
#[test]
#[ignore]
fn overhead_3mb() {
    use bcl::adapters::{Conversation, Format};
    use bcl::elide::{ElideCfg, Elider};
    let mut s = Synth::new(Fmt::Anthropic, 99);
    s.image_chance = 0.03;
    while s.bytes().len() < 3_000_000 {
        for _ in 0..20 {
            s.exchange();
        }
    }
    let body = s.bytes();
    let pct = |v: &mut Vec<f64>, p: f64| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[((v.len() as f64 - 1.0) * p).round() as usize]
    };
    let cfg = ElideCfg { soft_limit_tokens: 100_000, ..ElideCfg::default() };
    // pass-through reading (phase 1's cost): decode for the key only
    let mut base = vec![];
    for _ in 0..60 {
        let t = std::time::Instant::now();
        let c = Conversation::decode_bytes(Format::Anthropic, &body).unwrap();
        let _ = bcl::session::conversation_key(Some("g"), &c);
        base.push(t.elapsed().as_secs_f64() * 1e3);
    }
    let mut first = vec![];
    let mut steady = vec![];
    let mut out = None;
    for i in 0..60 {
        let e = Elider::new(cfg.clone(), Some(common::tmp_db("bench")), 1 << 32);
        let t = std::time::Instant::now();
        let mut c = Conversation::decode_bytes(Format::Anthropic, &body).unwrap();
        let conv = bcl::session::conversation_key(Some("g"), &c);
        let o = e.apply(&mut c, "g", &conv, body.len()).unwrap();
        first.push(t.elapsed().as_secs_f64() * 1e3);
        if i < 3 {
            for _ in 0..20 {
                let t = std::time::Instant::now();
                let mut c = Conversation::decode_bytes(Format::Anthropic, &body).unwrap();
                let conv = bcl::session::conversation_key(Some("g"), &c);
                let o2 = e.apply(&mut c, "g", &conv, body.len()).unwrap();
                assert_eq!(o2.new, 0);
                steady.push(t.elapsed().as_secs_f64() * 1e3);
            }
        }
        out = Some(o);
    }
    let o = out.unwrap();
    println!(
        "3 MB request ({} bytes, {} turns): {} elided, {} -> {} bytes | decode+key only p50 {:.1} p95 {:.1} ms | first batch (with SQLite writes) p50 {:.1} p95 {:.1} ms | sticky p50 {:.1} p95 {:.1} ms",
        body.len(),
        s.items.len(),
        o.new,
        o.bytes_before,
        o.bytes_after,
        pct(&mut base, 0.5),
        pct(&mut base, 0.95),
        pct(&mut first, 0.5),
        pct(&mut first, 0.95),
        pct(&mut steady, 0.5),
        pct(&mut steady, 0.95)
    );
}

/// bcl's own time per request (its log's overhead_ms) for a 3 MB conversation through the proxy, elision off and on
/// (sticky after the first). `cargo test --release --test elide_e2e -- --ignored --nocapture proxy_overhead_3mb`
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn proxy_overhead_3mb() {
    let up = upstream(Arc::new(Mutex::new(vec![]))).await;
    let mut s = Synth::new(Fmt::Anthropic, 99);
    s.image_chance = 0.03;
    while s.bytes().len() < 3_000_000 {
        for _ in 0..20 {
            s.exchange();
        }
    }
    let body = s.bytes();
    let pct = |v: &mut Vec<f64>, p: f64| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[((v.len() as f64 - 1.0) * p).round() as usize]
    };
    for elide in [false, true] {
        let db = common::tmp_db("proxybench");
        let db_s = db.to_str().unwrap().to_string();
        let mut args = vec!["--fold-db", db_s.as_str(), "--soft-limit-tokens", "100000"];
        if elide {
            args.push("--elide");
        }
        let (bcl, lines) = bcl_at(up, &args, None).await;
        let h = [("x-bcl-session", "g".to_string()), ("x-bcl-key", "1".to_string())];
        let mut own = vec![];
        for i in 0..80 {
            post(format!("http://{bcl}/anthropic/v1/messages"), &h, body.clone()).await;
            let l = next_line(&lines);
            if i >= 10 {
                own.push(l["overhead_ms"].as_f64().unwrap());
            }
        }
        println!(
            "3 MB through the proxy, elision {}: bcl's own time p50 {:.2} ms p95 {:.2} ms",
            if elide { "on (sticky)" } else { "off" },
            pct(&mut own, 0.5),
            pct(&mut own, 0.95)
        );
    }
}
