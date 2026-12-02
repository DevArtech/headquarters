//! The reverse proxy. Phase 1 forwards every request and response byte for byte; what bcl reads from them (the
//! conversation key, the size, the usage) goes only to the log, and if reading fails the request goes through as it is.
//! Phase 2, with elision on and a request that asks for it (`x-bcl-key`), may send a request body with stale tool
//! output elided (elide.rs); any failure in that sends the original. It also serves `bcl_recall` at `/__bcl/mcp`.

use crate::adapters::{Conversation, Format};
use crate::config::Config;
use crate::elide::{Elider, Outcome};
use crate::fold::{FoldOutcome, Folder, Measure};
use crate::keyscan::KeyScan;
use crate::log::{now_rfc3339, safe_id, safe_id_upto, Logger};
use crate::session::{clean_session, conversation_key, same_secret, session_key, KEY_HEADER, SESSION_HEADER};
use crate::usage::{decode_all, Scanner};
use crate::ws::{negotiated, FrameReader, WsLog};
use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::client::legacy::connect::{capture_connection, CaptureConnection, Connected, Connection, HttpConnector};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

type Connector = Counting<hyper_rustls::HttpsConnector<HttpConnector>>;
type Out = BoxBody<Bytes, hyper::Error>;

pub struct State {
    cfg: Config,
    client: Client<Connector, Replay>,
    /// for the one retry after a connection-level failure: keeps no idle connections, so each request is a new one
    fresh: Client<Connector, Replay>,
    log: Logger,
    started: Instant,
    /// elision on (the flag, or HQ through /__bcl/control)
    elide: AtomicBool,
    elider: Arc<Elider>,
    /// phase 3 on (the flag, or HQ): folds and image stubs, for requests elision is on for
    fold: AtomicBool,
    folder: Arc<Folder>,
}

impl State {
    pub fn new(cfg: Config, log: Logger) -> Arc<State> {
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_nodelay(true);
        let tls = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("rustls protocol versions")
            .with_root_certificates(rustls::RootCertStore { roots: webpki_roots().to_vec() })
            .with_no_client_auth();
        let https = hyper_rustls::HttpsConnectorBuilder::new().with_tls_config(tls).https_or_http().enable_http1().wrap_connector(http);
        let https = Counting(https);
        let client = Client::builder(TokioExecutor::new()).pool_idle_timeout(Duration::from_secs(90)).build(https.clone());
        let fresh = Client::builder(TokioExecutor::new()).pool_max_idle_per_host(0).build(https);
        let elider = Arc::new(Elider::new(cfg.elide_cfg.clone(), cfg.fold_db.clone(), cfg.fold_cap_bytes).with_max_rows(cfg.fold_max_rows));
        let folder = Arc::new(Folder::new(cfg.fold_cfg.clone()));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        folder.summaries.set_sender(tx);
        tokio::spawn(summary_writer(client.clone(), folder.clone(), rx));
        Arc::new(State { elide: AtomicBool::new(cfg.elide), elider, fold: AtomicBool::new(cfg.fold), folder, cfg, client, fresh, log, started: Instant::now() })
    }
}

fn webpki_roots() -> &'static [rustls::pki_types::TrustAnchor<'static>] {
    webpki_roots::TLS_SERVER_ROOTS
}

/// Accept connections until the listener fails. Each connection is served on its own task.
pub async fn serve(listener: TcpListener, state: Arc<State>) {
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(c) => c,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(50)).await; // out of file descriptors, say: don't spin
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let state = state.clone();
        tokio::spawn(async move {
            let svc = hyper::service::service_fn(move |req| handle(state.clone(), req));
            // no Date of hyper's own: the client gets the upstream's headers, and only those (minus hop-by-hop ones)
            let _ = hyper::server::conn::http1::Builder::new().auto_date_header(false).serve_connection(TokioIo::new(stream), svc).with_upgrades().await;
        });
    }
}

/// Bind and serve in the background (the binary and the tests). Returns the bound address.
pub async fn start(cfg: Config, log: Logger) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind(cfg.listen).await?;
    let addr = listener.local_addr()?;
    let state = State::new(cfg, log);
    Ok((addr, tokio::spawn(serve(listener, state))))
}

fn full(status: StatusCode, v: Value) -> Response<Out> {
    let mut r = Response::new(Full::new(Bytes::from(v.to_string())).map_err(|n: Infallible| match n {}).boxed());
    *r.status_mut() = status;
    r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
    r
}

/// Hop-by-hop headers (RFC 9110 7.6.1), which are the connection's, not the message's. `Trailer` is not one: it names
/// the trailer fields an HTTP/1.1 sender may send, and hyper sends only the trailers it names. `TE` is, but `TE:
/// trailers` is forwarded (below), as it says the client accepts response trailers.
const HOP_BY_HOP: [&str; 8] =
    ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "transfer-encoding", "upgrade"];

/// Headers minus the hop-by-hop ones (and any the Connection header names). `request` also drops Host (the client
/// sets the upstream's) and `x-bcl-session` and `x-bcl-key`, the headers bcl itself consumes. Every other header goes
/// on untouched.
fn forward_headers(h: &HeaderMap, request: bool) -> HeaderMap {
    let named: Vec<String> =
        h.get_all("connection").iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).map(|s| s.trim().to_ascii_lowercase()).collect();
    let mut out = HeaderMap::with_capacity(h.len());
    for (k, v) in h {
        let n = k.as_str();
        let te_trailers = n == "te" && v.to_str().is_ok_and(|v| v.trim().eq_ignore_ascii_case("trailers"));
        if (HOP_BY_HOP.contains(&n) && !te_trailers) || named.iter().any(|x| x == n) || (request && (n == "host" || n == SESSION_HEADER || n == KEY_HEADER)) {
            continue;
        }
        out.append(k.clone(), v.clone());
    }
    out
}

/// The client's body framing, kept upstream for any method, whether the body was buffered or streams through unread.
/// A `Content-Length` is already among the forwarded headers, and hyper's client frames the body by it. A chunked body
/// needs its `Transfer-Encoding` said again (it is hop-by-hop, so `forward_headers` drops it): without one, hyper's
/// client sends a GET, HEAD or CONNECT body of unknown length as no body at all (`Content-Length: 0`, the body
/// dropped), and other methods as chunked. With the client's own value (it ends in `chunked`, or hyper's server would
/// have refused the request), hyper chunks the body as sent, any method, trailers and all.
fn keep_framing(client: &HeaderMap, up: &mut HeaderMap) {
    let te: Vec<HeaderValue> = client.get_all("transfer-encoding").iter().cloned().collect();
    if te.is_empty() {
        return;
    }
    up.remove("content-length"); // with Transfer-Encoding, a Content-Length means nothing (RFC 9112 6.3); hyper drops it too
    for v in te {
        up.append("transfer-encoding", v);
    }
}

/// The upstream request's body: the frames bcl has already read (data and trailers, in order), then whatever of the
/// client's body is still to come, passed on frame by frame as it arrives. Counts the data bytes it sends.
pub struct Replay {
    frames: VecDeque<Frame<Bytes>>,
    rest: Option<Incoming>,
    /// the client's Content-Length, kept as the size hint so the framing upstream is the client's framing
    length: Option<u64>,
    sent: Arc<AtomicU64>,
    /// a body over the inspection cap: its conversation key, read from the bytes as they go (keyscan.rs)
    scan: Option<Arc<Mutex<KeyScan>>>,
    /// marks where this request starts on its connection, for the retry rule (see Probe)
    probe: Option<Arc<Probe>>,
}

impl Replay {
    fn empty() -> Replay {
        Replay::of(VecDeque::new(), None, Some(0))
    }

    fn of(frames: VecDeque<Frame<Bytes>>, rest: Option<Incoming>, length: Option<u64>) -> Replay {
        Replay { frames, rest, length, sent: Arc::default(), scan: None, probe: None }
    }
}

/// The response bytes a connection to an upstream has read (after TLS: HTTP bytes only), kept in the connection's
/// metadata so a request that fails can tell whether any of its answer came.
#[derive(Clone, Default)]
pub struct ReadCount(Arc<AtomicU64>);

/// A connection whose reads are counted.
pub struct Counted<S> {
    inner: S,
    read: ReadCount,
}

impl<S: hyper::rt::Read + Unpin> hyper::rt::Read for Counted<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, mut buf: hyper::rt::ReadBufCursor<'_>) -> Poll<std::io::Result<()>> {
        // read into the cursor's own memory through a ReadBuf of it, to see how much came (as hyper-util's TokioIo does)
        let n = {
            // SAFETY: the ReadBuf only writes into the cursor's unfilled memory and reports what it initialised
            let mut tbuf = hyper::rt::ReadBuf::uninit(unsafe { buf.as_mut() });
            match Pin::new(&mut self.inner).poll_read(cx, tbuf.unfilled()) {
                Poll::Ready(Ok(())) => tbuf.filled().len(),
                other => return other,
            }
        };
        // SAFETY: those n bytes were just filled (so initialised) by the inner read
        unsafe { buf.advance(n) };
        self.read.0.fetch_add(n as u64, Ordering::Relaxed);
        Poll::Ready(Ok(()))
    }
}

impl<S: hyper::rt::Write + Unpin> hyper::rt::Write for Counted<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, b)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &[std::io::IoSlice<'_>]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write_vectored(cx, b)
    }
}

impl<S: Connection> Connection for Counted<S> {
    fn connected(&self) -> Connected {
        self.inner.connected().extra(self.read.clone())
    }
}

/// A connector whose connections count their reads.
#[derive(Clone)]
pub struct Counting<C>(C);

impl<C> tower_service::Service<hyper::Uri> for Counting<C>
where
    C: tower_service::Service<hyper::Uri>,
    C::Future: Send + 'static,
{
    type Response = Counted<C::Response>;
    type Error = C::Error;
    type Future = Pin<Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.0.poll_ready(cx)
    }

    fn call(&mut self, uri: hyper::Uri) -> Self::Future {
        let f = self.0.call(uri);
        Box::pin(async move { Ok(Counted { inner: f.await?, read: ReadCount::default() }) })
    }
}

/// Where one upstream request starts on its connection. The connection is known once the client has picked it
/// (`capture_connection`); the request's first byte goes only after hyper first asks its body for data, so the
/// connection's read count at that moment is where this request's answer would start.
#[derive(Default)]
pub struct Probe {
    cap: Mutex<Option<CaptureConnection>>,
    start: Mutex<Option<(ReadCount, u64)>>,
}

impl Probe {
    fn attach(req: &mut Request<Replay>) -> Arc<Probe> {
        let p = Arc::new(Probe::default());
        if let Ok(mut g) = p.cap.lock() {
            *g = Some(capture_connection(req));
        }
        req.body_mut().probe = Some(p.clone());
        p
    }

    fn count(&self) -> Option<ReadCount> {
        let g = self.cap.lock().ok()?;
        let meta = g.as_ref()?.connection_metadata();
        let mut ext = hyper::http::Extensions::new();
        meta.as_ref()?.get_extras(&mut ext);
        ext.get::<ReadCount>().cloned()
    }

    fn mark(&self) {
        let Some(rc) = self.count() else { return };
        if let Ok(mut g) = self.start.lock() {
            if g.is_none() {
                let at = rc.0.load(Ordering::Relaxed);
                *g = Some((rc, at));
            }
        }
    }

    /// True only when it is certain that not one byte of an answer to this request was read: the connection's count
    /// hasn't moved since the request started on it, or (its body never asked for) the connection has read nothing at
    /// all. Unknown is false.
    pub fn nothing_read(&self) -> bool {
        if let Some((rc, at)) = self.start.lock().ok().and_then(|g| g.clone()) {
            return rc.0.load(Ordering::Relaxed) == at;
        }
        self.count().is_some_and(|rc| rc.0.load(Ordering::Relaxed) == 0)
    }
}

impl Body for Replay {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let this = &mut *self;
        if let Some(p) = this.probe.take() {
            p.mark(); // the first poll: nothing of this request is on the wire yet, so nothing of its answer can have come
        }
        let next = match this.frames.pop_front() {
            Some(f) => Poll::Ready(Some(Ok(f))),
            None => match this.rest.as_mut() {
                Some(r) => Pin::new(r).poll_frame(cx),
                None => Poll::Ready(None),
            },
        };
        if let Poll::Ready(Some(Ok(f))) = &next {
            if let Some(d) = f.data_ref() {
                this.sent.fetch_add(d.len() as u64, Ordering::Relaxed);
                // a copy of what has just gone; a panic in the reading stops the reading, never the request
                let failed = this
                    .scan
                    .as_ref()
                    .and_then(|s| s.lock().ok())
                    .is_some_and(|mut s| !s.satisfied() && std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.feed(d))).is_err());
                if failed {
                    this.scan = None;
                }
            }
        }
        next
    }

    fn is_end_stream(&self) -> bool {
        self.frames.is_empty() && self.rest.as_ref().is_none_or(|r| r.is_end_stream())
    }

    fn size_hint(&self) -> SizeHint {
        match self.length {
            Some(n) => SizeHint::with_exact(n),
            None => SizeHint::default(), // chunked, as the client sent it (and the only way trailers can follow)
        }
    }
}

/// Read the client's body up to the cap: everything if it fits (inspected), or the frames read so far and the rest
/// to stream (not inspected). Trailers are kept in their place either way.
async fn take_body(mut body: Incoming, length: Option<u64>, cap: u64) -> Result<(Replay, Option<Bytes>), hyper::Error> {
    let mut frames = VecDeque::new();
    let mut data: Vec<Bytes> = Vec::new();
    let mut total = 0u64;
    let mut whole = length.is_none_or(|n| n <= cap); // a declared length over the cap isn't even started on
    if whole {
        loop {
            match body.frame().await {
                None => {
                    let mut buf = Vec::with_capacity(total as usize);
                    data.iter().for_each(|d| buf.extend_from_slice(d));
                    let replay = Replay::of(frames, None, length);
                    return Ok((replay, Some(Bytes::from(buf))));
                }
                Some(Err(e)) => return Err(e),
                Some(Ok(f)) => {
                    if let Some(d) = f.data_ref() {
                        total += d.len() as u64;
                        data.push(d.clone());
                    }
                    frames.push_back(f);
                    if total > cap {
                        whole = false;
                        break;
                    }
                }
            }
        }
    }
    debug_assert!(!whole);
    Ok((Replay::of(frames, Some(body), length), None))
}

/// What bcl reads from a request, for the log. Errors and panics in here mean only that the line has less in it.
#[derive(Default)]
struct Reading {
    format: Option<Format>,
    stream: Option<bool>,
    conv: Option<String>,
    turns: Option<usize>,
    previous_response: bool,
    error: Option<String>,
}

fn read_request(path: &str, session: Option<&str>, body: &[u8]) -> Reading {
    let mut r = Reading { format: Format::from_path(path), ..Default::default() };
    let Some(format) = r.format else {
        r.conv = session.map(String::from);
        return r;
    };
    match Conversation::decode_bytes(format, body) {
        Ok(c) => {
            r.stream = c.field("stream").and_then(Value::as_bool);
            r.previous_response = c.field("previous_response_id").is_some_and(|v| !v.is_null());
            r.turns = Some(c.turns.len());
            r.conv = Some(conversation_key(session, &c));
        }
        Err(e) => {
            r.conv = session.map(String::from);
            r.error = Some(e.0.chars().take(120).collect());
        }
    }
    r
}

/// As read_request, and then elision (elide.rs) on the same decoded conversation. The outcome is None when the
/// request couldn't be read (the Reading says why); an Err is a skip, with its fixed reason.
/// What phase 3 did to a request (with phase 3 on), and what the body that went measures.
type Folded = Option<(FoldOutcome, Option<Measure>)>;

fn read_and_elide(
    elider: &Elider,
    folder: Option<&Folder>,
    path: &str,
    session: Option<&str>,
    body: &[u8],
) -> (Reading, Option<Result<Outcome, String>>, Folded) {
    let mut r = Reading { format: Format::from_path(path), ..Default::default() };
    let Some(format) = r.format else {
        r.conv = session.map(String::from);
        return (r, None, None);
    };
    match Conversation::decode_bytes(format, body) {
        Ok(mut c) => {
            r.stream = c.field("stream").and_then(Value::as_bool);
            r.previous_response = c.field("previous_response_id").is_some_and(|v| !v.is_null());
            r.turns = Some(c.turns.len());
            let conv = conversation_key(session, &c);
            r.conv = Some(conv.clone());
            let sess = session.unwrap_or("");
            match folder {
                Some(f) => {
                    let (out, fo, m) = crate::fold::rewrite(elider, f, &mut c, sess, &conv, body);
                    (r, Some(out.map_err(|e| e.0.to_string())), Some((fo, m)))
                }
                None => (r, Some(elider.apply(&mut c, sess, &conv, body.len()).map_err(|e| e.0.to_string())), None),
            }
        }
        Err(e) => {
            r.conv = session.map(String::from);
            r.error = Some(e.0.chars().take(120).collect());
            (r, None, None)
        }
    }
}

/// The session's key a request presents: `x-bcl-key`, or `Authorization: Bearer` (bcl_recall's MCP config).
fn presented_key(h: &HeaderMap) -> Option<&str> {
    if let Some(k) = h.get(KEY_HEADER).and_then(|v| v.to_str().ok()).map(str::trim).filter(|k| !k.is_empty()) {
        return Some(k);
    }
    let a = h.get("authorization").and_then(|v| v.to_str().ok())?.trim();
    let (scheme, token) = a.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim()).filter(|t| !t.is_empty())
}

/// The caller proves it speaks for `session`: bcl has HQ's secret, the session is named, and the key is the session's.
/// Without a secret nothing is proved, ever: no elision and no recall (standalone bcl is a pass-through).
fn authorized(state: &State, key: Option<&str>, session: Option<&str>) -> bool {
    match (&state.cfg.secret, session, key) {
        (Some(secret), Some(s), Some(k)) => same_secret(k, &session_key(secret, s)),
        _ => false,
    }
}

/// A request asks for elision with its session's key in `x-bcl-key`.
fn wants_elision(state: &State, h: &HeaderMap, session: Option<&str>) -> bool {
    state.elide.load(Ordering::Relaxed) && authorized(state, h.get(KEY_HEADER).and_then(|v| v.to_str().ok()).map(str::trim), session)
}

fn health(state: &State) -> Response<Out> {
    let routes: Vec<Value> = state.cfg.routes.iter().map(|r| json!({ "name": r.name, "upstream": r.url() })).collect();
    full(
        StatusCode::OK,
        json!({
            "ok": true,
            "name": "bcl",
            "version": VERSION,
            "phase": 3,
            "elide": state.elide.load(Ordering::Relaxed),
            // phase 3: folds and image stubs (only where elision is on too), and whether a model writes the summaries
            "fold": state.fold.load(Ordering::Relaxed),
            "summariser": state.folder.summaries.has_target(),
            // false once the fold store couldn't keep its cap: every request then goes as it came
            "fold_store_ok": !state.elider.store_unavailable(),
            "uptime_s": state.started.elapsed().as_secs(),
            "routes": routes
        }),
    )
}

/// Read a small body (bcl's own endpoints): None if it is over `cap` or cut off.
async fn small_body(body: Incoming, cap: usize) -> Option<Bytes> {
    let b = http_body_util::Limited::new(body, cap).collect().await.ok()?;
    Some(b.to_bytes())
}

/// `POST /__bcl/control {"elide": bool}`: HQ switching elision at run time, with `x-bcl-secret`. Only with a secret.
async fn control(state: Arc<State>, req: Request<Incoming>) -> Response<Out> {
    let given = req.headers().get("x-bcl-secret").and_then(|v| v.to_str().ok()).unwrap_or("");
    let ok = state.cfg.secret.as_deref().is_some_and(|s| same_secret(given, s));
    if !ok || req.method() != hyper::Method::POST {
        return full(StatusCode::FORBIDDEN, json!({ "ok": false, "error": "bcl: control needs POST and bcl's secret" }));
    }
    let Some(body) = small_body(req.into_body(), 4096).await else { return full(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "bcl: bad body" })) };
    let msg = serde_json::from_slice::<Value>(&body).ok().filter(Value::is_object).unwrap_or(Value::Null);
    let (elide, fold) = (msg.get("elide").and_then(Value::as_bool), msg.get("fold").and_then(Value::as_bool));
    // the summariser: HQ's loopback proxy to the local model while it is up, or null when it isn't
    let summariser = match msg.get("summariser") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => match crate::fold::Targets::parse(v) {
            Ok(t) => Some(Some(t)),
            Err(e) => return full(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": format!("bcl: {e}") })),
        },
    };
    if elide.is_none() && fold.is_none() && summariser.is_none() {
        return full(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "bcl: {\"elide\": true|false, \"fold\": true|false, \"summariser\": {url, model, key}|null}" }),
        );
    }
    if (elide == Some(true) || fold == Some(true)) && state.cfg.fold_db.is_none() {
        return full(StatusCode::CONFLICT, json!({ "ok": false, "error": "bcl: no --fold-db, so no elision" }));
    }
    let mut line = Map::new();
    if let Some(on) = elide {
        if state.elide.swap(on, Ordering::Relaxed) != on {
            line.insert("elide".into(), on.into());
        }
    }
    if let Some(on) = fold {
        if state.fold.swap(on, Ordering::Relaxed) != on {
            line.insert("fold".into(), on.into());
        }
    }
    if let Some(t) = summariser {
        let t = t.unwrap_or_default();
        if state.folder.summaries.targets() != t {
            line.insert("summariser".into(), t.any().into()); // never its address or key
            state.folder.summaries.set_targets(t);
        }
    }
    if !line.is_empty() {
        line.insert("ts".into(), now_rfc3339().into());
        line.insert("kind".into(), "control".into());
        state.log.write(Value::Object(line));
    }
    health(&state)
}

/// The background writer of model summaries: one at a time, from HQ's loopback proxy to the local model, each with a
/// time limit. A failure of any kind marks that summary failed: a request that needs it then goes as the client sent
/// it, and the chunk is asked for again after fold::SUMMARY_RETRY. Nothing of the text or the answer is
/// logged.
async fn summary_writer(client: Client<Connector, Replay>, folder: Arc<Folder>, mut rx: tokio::sync::mpsc::UnboundedReceiver<crate::fold::Job>) {
    while let Some(job) = rx.recv().await {
        let Some(t) = folder.summaries.target_for(job.family) else {
            folder.summaries.put(job.key, None);
            continue;
        };
        let body = json!({
            "model": t.model,
            "messages": [{ "role": "system", "content": crate::fold::SUMMARY_SYSTEM }, { "role": "user", "content": job.prompt }],
            "max_tokens": 2000,
            "temperature": 0.2,
            "stream": false,
            "chat_template_kwargs": { "enable_thinking": false }
        })
        .to_string();
        let mut req = Request::new(Replay::of(VecDeque::from([Frame::data(Bytes::from(body.clone()))]), None, Some(body.len() as u64)));
        *req.method_mut() = hyper::Method::POST;
        *req.uri_mut() = t.url.clone();
        req.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
        if let Some(k) = t.key.as_deref().and_then(|k| HeaderValue::from_str(&format!("Bearer {k}")).ok()) {
            req.headers_mut().insert("authorization", k);
        }
        let answer = tokio::time::timeout(Duration::from_secs(180), async {
            let r = client.request(req).await.ok()?;
            if !r.status().is_success() {
                return None;
            }
            let b = http_body_util::Limited::new(r.into_body(), 1 << 20).collect().await.ok()?.to_bytes();
            let v: Value = serde_json::from_slice(&b).ok()?;
            v.pointer("/choices/0/message/content").and_then(Value::as_str).map(clean_summary)
        })
        .await
        .ok()
        .flatten()
        .filter(|s| s.len() >= 40);
        folder.summaries.put(job.key, answer.map(|s| s.chars().take(folder.cfg.summary_chars).collect()));
    }
}

/// A model's answer without its thinking, if it wrote any inline.
fn clean_summary(s: &str) -> String {
    let s = match s.rfind("</think>") {
        Some(i) => &s[i + "</think>".len()..],
        None => s,
    };
    s.trim().to_string()
}

/// `bcl_recall` over MCP's streamable HTTP transport: POST one JSON-RPC message, get one JSON answer (or 202 for a
/// notification). The caller's session is `x-bcl-session` (the HQ channel), proved by its bearer token
/// (`Authorization: Bearer <key>`, or `x-bcl-key`): HMAC(secret, channel), so it opens that channel's folds only.
/// Without HQ's secret, recall is off: every call is refused.
async fn mcp(state: Arc<State>, req: Request<Incoming>) -> Response<Out> {
    if req.method() != hyper::Method::POST {
        let mut r = full(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "bcl: POST JSON-RPC messages here; no event stream" }));
        r.headers_mut().insert("allow", HeaderValue::from_static("POST"));
        return r;
    }
    let session = req.headers().get(SESSION_HEADER).and_then(|v| v.to_str().ok()).and_then(clean_session);
    if state.cfg.secret.is_none() {
        return full(
            StatusCode::FORBIDDEN,
            json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32001, "message": "bcl: recall is off (no BCL_SECRET from HQ)" } }),
        );
    }
    if !authorized(&state, presented_key(req.headers()), session.as_deref()) {
        return full(
            StatusCode::FORBIDDEN,
            json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32001, "message": "bcl: this session's key is needed" } }),
        );
    }
    let Some(body) = small_body(req.into_body(), 1 << 20).await else {
        return full(
            StatusCode::BAD_REQUEST,
            json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "bcl: body too large or cut off" } }),
        );
    };
    let elider = state.elider.clone();
    let session = session.unwrap_or_default();
    let t = Instant::now();
    let answer =
        tokio::task::spawn_blocking(move || std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| crate::recall::handle_rpc(&elider, &session, &body))))
            .await
            .ok()
            .and_then(Result::ok);
    let mut line = Map::new();
    line.insert("ts".into(), now_rfc3339().into());
    line.insert("kind".into(), "mcp".into());
    line.insert("overhead_ms".into(), ms(t.elapsed()).into());
    let resp = match answer {
        None => full(StatusCode::INTERNAL_SERVER_ERROR, json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32603, "message": "bcl: internal error" } })),
        Some(None) => {
            let mut r = Response::new(Full::new(Bytes::new()).map_err(|n: Infallible| match n {}).boxed());
            *r.status_mut() = StatusCode::ACCEPTED;
            r
        }
        Some(Some(v)) => {
            if let Some(is_err) = v.pointer("/result/isError").and_then(Value::as_bool) {
                line.insert("recall".into(), true.into());
                line.insert("is_error".into(), is_err.into());
            }
            full(StatusCode::OK, v)
        }
    };
    if line.contains_key("recall") {
        state.log.write(Value::Object(line)); // only calls: never their arguments or text
    }
    resp
}

async fn handle(state: Arc<State>, req: Request<Incoming>) -> Result<Response<Out>, Infallible> {
    let pq = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    match req.uri().path() {
        "/__bcl/health" => return Ok(health(&state)),
        "/__bcl/control" => return Ok(control(state, req).await),
        "/__bcl/mcp" => return Ok(mcp(state, req).await),
        _ => {}
    }
    let Some((route, path_session, rest)) = state.cfg.route(&pq) else {
        return Ok(full(
            StatusCode::NOT_FOUND,
            json!({ "type": "error", "error": { "type": "not_found_error", "message": "bcl: no route for this path (see /__bcl/health)" } }),
        ));
    };
    let route = route.clone();
    let rest = rest.to_string();
    // the header (Claude Code's custom headers), else the path (/chatgpt@<session>/..., for a harness that can't add one)
    let session = req.headers().get(SESSION_HEADER).and_then(|v| v.to_str().ok()).and_then(clean_session).or_else(|| path_session.and_then(clean_session));
    let path_only = rest.split('?').next().unwrap_or("").to_string();
    if is_upgrade(req.headers()) {
        return Ok(tunnel(state, route, rest, path_only, session, req).await);
    }
    let (parts, body) = req.into_parts();
    let length = parts.headers.get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    let (replay, whole) = match take_body(body, length, state.cfg.max_inspect_bytes).await {
        Ok(b) => b,
        Err(_) => {
            return Ok(full(
                StatusCode::BAD_REQUEST,
                json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "bcl: the request body was cut off" } }),
            ))
        }
    };
    let read_at = Instant::now();
    let req_encoding = parts.headers.get("content-encoding").map(|v| v.to_str().map_or_else(|_| "other".into(), |s| safe_id(s.trim())));
    let elide_asked = wants_elision(&state, &parts.headers, session.as_deref());
    let fold_on = elide_asked && state.fold.load(Ordering::Relaxed);
    let mut elided: Option<Result<Outcome, String>> = None;
    let mut folded: Folded = None;
    // fail open: whatever happens in bcl's own reading, the request goes on as it came
    let reading = match &whole {
        None => Reading { format: Format::from_path(&path_only), conv: session.clone(), ..Default::default() },
        // elision asked for, on a plain JSON model request: read and elide off the async threads (a big body takes ms)
        Some(body) if elide_asked && req_encoding.is_none() && parts.method == hyper::Method::POST && Format::from_path(&path_only).is_some() => {
            let (elider, path, sess, copy) = (state.elider.clone(), path_only.clone(), session.clone(), body.clone());
            let folder = fold_on.then(|| state.folder.clone());
            let job = tokio::task::spawn_blocking(move || {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| read_and_elide(&elider, folder.as_deref(), &path, sess.as_deref(), &copy)))
            });
            match job.await {
                Ok(Ok((r, out, f))) => {
                    elided = out;
                    folded = f;
                    r
                }
                _ => {
                    elided = Some(Err(crate::elide::reason::PANIC.into()));
                    read_request(&path_only, session.as_deref(), body)
                }
            }
        }
        Some(body) => std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match req_encoding.as_deref() {
            None => read_request(&path_only, session.as_deref(), body),
            Some(enc) => match decode_all(enc, body) {
                Some(plain) => read_request(&path_only, session.as_deref(), &plain),
                None => Reading {
                    format: Format::from_path(&path_only),
                    conv: session.clone(),
                    error: Some(format!("a {enc} body bcl can't read")), // enc is safe_id's
                    ..Default::default()
                },
            },
        }))
        .unwrap_or_else(|_| Reading { error: Some("bcl panicked reading the request".into()), conv: session.clone(), ..Default::default() }),
    };

    let uri = match route.join(&rest) {
        Ok(u) => u,
        Err(_) => {
            return Ok(full(StatusCode::BAD_REQUEST, json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "bcl: bad path" } })))
        }
    };
    let mut replay = replay;
    let was_folded = folded.as_ref().is_some_and(|(f, _)| f.applied) && matches!(&elided, Some(Ok(Outcome { body: Some(_), .. })));
    // an elided body replaces the client's data frames; its trailers, if any, stay after it
    let new_len = match &elided {
        Some(Ok(Outcome { body: Some(b), .. })) => {
            let trailers: VecDeque<Frame<Bytes>> = replay.frames.drain(..).filter(|f| f.is_trailers()).collect();
            replay.frames = std::iter::once(Frame::data(Bytes::from(b.clone()))).chain(trailers).collect();
            replay.length = replay.length.map(|_| b.len() as u64);
            Some(b.len())
        }
        _ => None,
    };
    let req_scan = match &whole {
        None => KeyScan::new(reading.format, session.clone(), req_encoding.as_deref()).map(|k| Arc::new(Mutex::new(k))),
        Some(_) => None,
    };
    replay.scan = req_scan.clone();
    let req_sent = replay.sent.clone();
    // a buffered body can be sent again, once, if the connection fails before any answer (see retry_reason)
    let again = whole.as_ref().map(|_| (copy_frames(&replay.frames), replay.length));
    let mut up_headers = forward_headers(&parts.headers, true);
    keep_framing(&parts.headers, &mut up_headers);
    if let Some(n) = new_len {
        if up_headers.contains_key("content-length") {
            up_headers.insert("content-length", HeaderValue::from(n as u64));
        }
    }
    let build = |body: Replay, headers: &HeaderMap| {
        let mut up = Request::new(body);
        *up.method_mut() = parts.method.clone();
        *up.uri_mut() = uri.clone();
        *up.headers_mut() = headers.clone();
        up
    };
    let mut up = build(replay, &up_headers);
    let probe = Probe::attach(&mut up);
    let calib = match (&elided, &reading.conv) {
        (Some(Ok(o)), Some(conv)) => Some((state.elider.clone(), conv.clone(), o.bytes_after as u64)),
        _ => None,
    };
    let fold_calib = match (&folded, &reading.conv) {
        (Some((_, Some(m))), Some(conv)) => Some((state.folder.clone(), conv.clone(), *m)),
        _ => None,
    };
    let mut rec = Record {
        calib,
        fold_calib,
        log: state.log.clone(),
        line: Map::new(),
        sent: Instant::now(),
        first_byte: None,
        own: Duration::ZERO,
        resp_bytes: 0,
        scanner: None,
        done: false,
        req_sent: (whole.is_none()).then_some(req_sent),
        req_scan,
    };
    let line = &mut rec.line;
    line.insert("ts".into(), now_rfc3339().into());
    line.insert("route".into(), route.name.clone().into());
    line.insert("method".into(), parts.method.as_str().into());
    line.insert("path".into(), safe_id_upto(&path_only, 200).into());
    line.insert("format".into(), reading.format.map(|f| f.name()).into());
    line.insert("stream".into(), reading.stream.into());
    line.insert("session".into(), session.into());
    line.insert("conv".into(), reading.conv.into());
    line.insert("turns".into(), reading.turns.into());
    if reading.previous_response {
        line.insert("previous_response_id".into(), true.into());
    }
    match &whole {
        Some(body) => {
            line.insert("req_bytes".into(), body.len().into());
            line.insert("est_tokens".into(), body.len().div_ceil(4).into());
        }
        // over the cap: streamed through unread; its size is counted as it goes (req_bytes, at the end)
        None => drop(line.insert("inspected".into(), false.into())),
    }
    if let Some(e) = req_encoding {
        line.insert("req_content_encoding".into(), e.into());
    }
    if let Some(e) = reading.error {
        line.insert("parse_error".into(), e.into());
    }
    match &elided {
        Some(Ok(o)) => drop(line.insert("elide".into(), o.to_json())),
        // fail open: the original went; the reason is one of bcl's fixed messages, never content
        Some(Err(e)) => drop(line.insert("elide".into(), json!({ "error": e.chars().take(120).collect::<String>() }))),
        // a model request that asked but wasn't read for elision: why, in bcl's own words
        None if elide_asked && reading.format.is_some() && parts.method == hyper::Method::POST => {
            let why = if whole.is_none() {
                "over the inspection cap: forwarded as it came"
            } else if line.contains_key("req_content_encoding") {
                "a compressed body: forwarded as it came"
            } else {
                "not read: forwarded as it came"
            };
            line.insert("elide".into(), json!({ "error": why }));
        }
        None => {}
    }
    if let Some((f, _)) = &folded {
        line.insert("fold".into(), f.to_json());
    }

    rec.own = read_at.elapsed(); // reading the request and building the upstream's: bcl's own time before it goes
    rec.sent = Instant::now();
    let first = state.client.request(up).await;
    let first = match (first, again) {
        // not one byte of an answer has come (headers included), so the client has had nothing: the same bytes once
        // more, on a new connection. Never after any byte of an answer, never twice.
        (Err(e), Some((frames, length))) if retry_reason(&e, probe.nothing_read()).is_some() => {
            let why = retry_reason(&e, true).unwrap_or("connection");
            rec.line.insert("retried".into(), why.into());
            rec.line.insert("retry_after_ms".into(), ms(rec.sent.elapsed()).into());
            state.fresh.request(build(Replay::of(frames, None, length), &up_headers)).await
        }
        (r, _) => r,
    };
    // The API refused a folded request: its answer goes to the client as it is (never sent again: its headers have
    // come), and the conversation isn't folded for a while, so the client's next request goes unfolded.
    if let (true, Ok(r), Some(conv)) = (was_folded, &first, rec.line.get("conv").and_then(Value::as_str).map(String::from)) {
        if r.status() == StatusCode::BAD_REQUEST {
            state.folder.reject(&conv);
            rec.line.insert("fold_rejected".into(), true.into());
        }
    }
    let resp = match first {
        Ok(r) => r,
        Err(e) => {
            rec.line.insert("status".into(), 502.into());
            rec.line.insert("error".into(), format!("upstream: {}", short_error(&e)).into());
            rec.finish(true);
            return Ok(full(
                StatusCode::BAD_GATEWAY,
                json!({ "type": "error", "error": { "type": "api_error", "message": format!("bcl: the upstream for /{} can't be reached: {}", route.name, short_error(&e)) } }),
            ));
        }
    };
    let headed = Instant::now();
    let (rparts, rbody) = resp.into_parts();
    rec.line.insert("status".into(), rparts.status.as_u16().into());
    rec.line.insert("upstream_headers_ms".into(), ms(headed.duration_since(rec.sent)).into());
    if let Some(enc) = rparts.headers.get("content-encoding").and_then(|v| v.to_str().ok()) {
        rec.line.insert("content_encoding".into(), safe_id(enc.trim()).into());
    }
    let ct = rparts.headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    rec.line.insert("content_type".into(), safe_id(ct.split(';').next().unwrap_or("").trim()).into());
    let enc = rparts.headers.get("content-encoding").and_then(|v| v.to_str().ok());
    rec.scanner = Some(Scanner::new(ct, enc));
    let mut out = Response::new(Tap { inner: rbody, rec }.boxed());
    *out.status_mut() = rparts.status;
    *out.version_mut() = hyper::Version::HTTP_11;
    *out.headers_mut() = forward_headers(&rparts.headers, false);
    Ok(out)
}

fn is_upgrade(h: &HeaderMap) -> bool {
    h.contains_key("upgrade")
        && h.get_all("connection").iter().filter_map(|v| v.to_str().ok()).any(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")))
}

/// An Upgrade (Codex's Responses WebSocket): the handshake goes upstream with its Upgrade headers, and after a 101 the
/// two connections are joined, bytes copied both ways untouched. Phase 1 reads nothing inside the frames; the log line
/// (written when the tunnel closes) has the byte counts.
async fn tunnel(
    state: Arc<State>,
    route: crate::config::Route,
    rest: String,
    path: String,
    session: Option<String>,
    mut req: Request<Incoming>,
) -> Response<Out> {
    let client_side = hyper::upgrade::on(&mut req);
    let mut headers = forward_headers(req.headers(), true);
    headers.insert("connection", HeaderValue::from_static("upgrade"));
    if let Some(u) = req.headers().get("upgrade") {
        headers.insert("upgrade", u.clone());
    }
    let mut line = Map::new();
    line.insert("ts".into(), now_rfc3339().into());
    line.insert("route".into(), route.name.clone().into());
    line.insert("method".into(), req.method().as_str().into());
    line.insert("path".into(), safe_id_upto(&path, 200).into());
    line.insert("upgrade".into(), safe_id(req.headers().get("upgrade").and_then(|v| v.to_str().ok()).unwrap_or("").trim()).into());
    line.insert("session".into(), session.clone().into());
    line.insert("conv".into(), session.into());
    let Ok(uri) = route.join(&rest) else {
        return full(StatusCode::BAD_REQUEST, json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "bcl: bad path" } }));
    };
    let mut up = Request::new(Replay::empty());
    *up.method_mut() = req.method().clone();
    *up.uri_mut() = uri;
    *up.headers_mut() = headers;
    let sent = Instant::now();
    let retry = up.headers().clone();
    let (method, uri) = (up.method().clone(), up.uri().clone());
    let probe = Probe::attach(&mut up);
    let resp = match state.client.request(up).await {
        Err(e) if retry_reason(&e, probe.nothing_read()).is_some() => {
            // a handshake has no body: sent again as it was, once, on a new connection, if not a byte of its answer came
            line.insert("retried".into(), retry_reason(&e, true).unwrap_or("connection").into());
            let mut up = Request::new(Replay::empty());
            *up.method_mut() = method;
            *up.uri_mut() = uri;
            *up.headers_mut() = retry;
            state.fresh.request(up).await
        }
        r => r,
    };
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            line.insert("status".into(), 502.into());
            line.insert("error".into(), format!("upstream: {}", short_error(&e)).into());
            state.log.write(Value::Object(line));
            return full(
                StatusCode::BAD_GATEWAY,
                json!({ "type": "error", "error": { "type": "api_error", "message": format!("bcl: the upstream for /{} can't be reached: {}", route.name, short_error(&e)) } }),
            );
        }
    };
    line.insert("status".into(), resp.status().as_u16().into());
    line.insert("upstream_headers_ms".into(), ms(sent.elapsed()).into());
    if resp.status() != StatusCode::SWITCHING_PROTOCOLS {
        // refused: its answer goes back as it is
        let (rparts, rbody) = resp.into_parts();
        let mut out = Response::new(rbody.boxed());
        *out.status_mut() = rparts.status;
        *out.headers_mut() = forward_headers(&rparts.headers, false);
        state.log.write(Value::Object(line));
        return out;
    }
    let mut out = Response::new(Full::new(Bytes::new()).map_err(|n: Infallible| match n {}).boxed());
    *out.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    for (k, v) in resp.headers() {
        if !matches!(k.as_str(), "transfer-encoding" | "content-length" | "keep-alive" | "proxy-connection") {
            out.headers_mut().append(k.clone(), v.clone());
        }
    }
    let (up_deflate, down_deflate) = negotiated(resp.headers().get("sec-websocket-extensions").and_then(|v| v.to_str().ok()));
    let websocket = line.get("upgrade").and_then(Value::as_str).is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let upstream_side = hyper::upgrade::on(resp);
    let log = state.log.clone();
    // one record per model request carried inside (ws.rs); the base every one of them shares
    let mut base = Map::new();
    for k in ["route", "path", "session"] {
        base.insert(k.into(), line.get(k).cloned().unwrap_or(Value::Null));
    }
    base.insert("method".into(), "WS".into());
    base.insert("transport".into(), "websocket".into());
    let ws_session = line.get("session").and_then(Value::as_str).map(String::from);
    line.insert("kind".into(), "tunnel".into());
    tokio::spawn(async move {
        match tokio::try_join!(client_side, upstream_side) {
            Ok((c, u)) => {
                let reading = websocket.then(|| {
                    Arc::new(Mutex::new(Tunnel {
                        log: WsLog::new(log.clone(), base, ws_session),
                        up: FrameReader::new(up_deflate),
                        down: FrameReader::new(down_deflate),
                        off: false,
                    }))
                });
                let (r, up_bytes, down_bytes) = pump_both(TokioIo::new(c), TokioIo::new(u), reading.clone()).await;
                line.insert("req_bytes".into(), up_bytes.into());
                line.insert("resp_bytes".into(), down_bytes.into());
                line.insert("upstream_ms".into(), ms(sent.elapsed()).into());
                if let Err(e) = &r {
                    line.insert("closed".into(), format!("{:?}", e.kind()).into());
                    // how it ended: usually a side just went
                }
                if let Some(t) = reading {
                    if let Ok(mut t) = t.lock() {
                        t.log.close();
                        line.insert("messages_up".into(), t.log.messages_up.into());
                        line.insert("messages_down".into(), t.log.messages_down.into());
                        line.insert("exchanges".into(), t.log.exchanges.into());
                        line.insert("overhead_ms".into(), ms(t.log.own).into());
                        if t.off || t.up.broken || t.down.broken {
                            line.insert("parse_error".into(), "bcl stopped reading the frames (forwarded all the same)".into());
                        }
                    }
                }
                line.insert("complete".into(), r.is_ok().into());
            }
            Err(e) => {
                line.insert("error".into(), format!("upgrade: {e}").chars().take(200).collect::<String>().into());
                line.insert("complete".into(), false.into());
            }
        }
        log.write(Value::Object(line));
    });
    out
}

/// What bcl reads of a WebSocket tunnel: one frame reader per direction, and the per-exchange log.
struct Tunnel {
    log: WsLog,
    up: FrameReader,
    down: FrameReader,
    off: bool,
}

impl Tunnel {
    /// Bytes that have just been forwarded, read from a copy. A panic stops the reading, never the tunnel.
    fn saw(&mut self, upward: bool, bytes: &[u8]) {
        if self.off {
            return;
        }
        let t = Instant::now();
        let Tunnel { log, up, down, .. } = self;
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if upward {
                up.feed(bytes, &mut |op, p| log.client_message(op, p));
            } else {
                down.feed(bytes, &mut |op, p| log.server_message(op, p));
            }
        }));
        self.log.own += t.elapsed();
        if ok.is_err() {
            self.off = true;
        }
    }
}

/// Copy both ways until both sides have closed (or either fails): each chunk is written on first, then shown to the
/// reader. Returns how it ended and the bytes each way (client to upstream, upstream to client).
async fn pump_both<C, U>(c: C, u: U, reading: Option<Arc<Mutex<Tunnel>>>) -> (std::io::Result<()>, u64, u64)
where
    C: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (cr, cw) = tokio::io::split(c);
    let (ur, uw) = tokio::io::split(u);
    let (n_up, n_down) = (AtomicU64::new(0), AtomicU64::new(0));
    let up = pump(cr, uw, reading.clone(), true, &n_up);
    let down = pump(ur, cw, reading, false, &n_down);
    tokio::pin!(up, down);
    // one side failing ends the tunnel (the other would wait on a peer that's gone); a clean close waits for the other
    let r = tokio::select! {
        r = &mut up => if r.is_ok() { down.await } else { r },
        r = &mut down => if r.is_ok() { up.await } else { r },
    };
    (r, n_up.load(Ordering::Relaxed), n_down.load(Ordering::Relaxed))
}

async fn pump<R, W>(mut r: R, mut w: W, reading: Option<Arc<Mutex<Tunnel>>>, upward: bool, count: &AtomicU64) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 {
            let _ = w.shutdown().await;
            return Ok(());
        }
        w.write_all(&buf[..n]).await?;
        w.flush().await?;
        count.fetch_add(n as u64, Ordering::Relaxed);
        if let Some(t) = &reading {
            if let Ok(mut t) = t.lock() {
                t.saw(upward, &buf[..n]);
            }
        }
    }
}

/// A copy of a buffered body's frames (data and trailers, in order), to send it again.
fn copy_frames(frames: &VecDeque<Frame<Bytes>>) -> VecDeque<Frame<Bytes>> {
    frames
        .iter()
        .filter_map(|f| match (f.data_ref(), f.trailers_ref()) {
            (Some(d), _) => Some(Frame::data(d.clone())),
            (_, Some(t)) => Some(Frame::trailers(t.clone())),
            _ => None,
        })
        .collect()
}

/// Whether a failed upstream request may be sent once more, and why (a fixed word for the log). The rule: only when
/// the failure came before ANY byte of an answer, headers included, was read. `nothing_read` is the connection's
/// count of response bytes (Probe): a request whose connection read even part of a status line is never sent again.
/// Retried, then: a connection that couldn't be made (nothing was sent), or one that broke under the request before
/// answering (a TLS alert such as BadRecordMac on a stale pooled connection, a reset, a close). Never: an answer bcl
/// couldn't parse, a time-out, or anything of bcl's own making (a body error, a bad request).
pub fn retry_reason(e: &hyper_util::client::legacy::Error, nothing_read: bool) -> Option<&'static str> {
    if e.is_connect() {
        return Some("connect");
    }
    if !nothing_read {
        return None;
    }
    let mut why = None;
    let mut src = std::error::Error::source(e);
    while let Some(x) = src {
        if let Some(h) = x.downcast_ref::<hyper::Error>() {
            if h.is_parse() || h.is_parse_status() || h.is_parse_too_large() || h.is_user() || h.is_timeout() {
                return None;
            }
            if h.is_incomplete_message() {
                why = why.or(Some("closed_before_answer"));
            } else if h.is_canceled() || h.is_closed() {
                why = why.or(Some("connection_closed"));
            }
        }
        if let Some(io) = x.downcast_ref::<std::io::Error>() {
            let tls = io.get_ref().is_some_and(|i| i.downcast_ref::<rustls::Error>().is_some());
            why = Some(match io.kind() {
                _ if tls => "tls_error",
                std::io::ErrorKind::ConnectionReset => "connection_reset",
                std::io::ErrorKind::ConnectionAborted => "connection_aborted",
                std::io::ErrorKind::BrokenPipe => "broken_pipe",
                std::io::ErrorKind::UnexpectedEof => "unexpected_eof",
                std::io::ErrorKind::TimedOut => return None,
                _ => "io_error",
            });
        }
        if x.downcast_ref::<rustls::Error>().is_some() {
            why = Some("tls_error");
        }
        src = x.source();
    }
    why
}

fn short_error(e: &hyper_util::client::legacy::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(x) = src {
        s = format!("{s}: {x}");
        src = x.source();
    }
    s.chars().take(200).collect()
}

pub(crate) fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1e6).round() / 1e3
}

/// The log line for one request, finished when its response body ends or is dropped (the client went).
struct Record {
    /// elision ran: calibrate its conversation's estimate against the usage (elider, conversation, bytes sent)
    calib: Option<(Arc<Elider>, String, u64)>,
    /// phase 3 ran: and its text estimate (folder, conversation, what the body sent measured)
    fold_calib: Option<(Arc<Folder>, String, Measure)>,
    log: Logger,
    line: Map<String, Value>,
    sent: Instant,
    first_byte: Option<Instant>,
    /// time spent in bcl's own code: reading the request, and scanning the response
    own: Duration,
    resp_bytes: u64,
    scanner: Option<Scanner>,
    done: bool,
    /// a request streamed through uninspected: its bytes, counted as they went
    req_sent: Option<Arc<AtomicU64>>,
    /// and its conversation key, read as it went
    req_scan: Option<Arc<Mutex<KeyScan>>>,
}

impl Record {
    fn finish(&mut self, complete: bool) {
        if self.done {
            return;
        }
        self.done = true;
        let end = Instant::now();
        if let Some(f) = self.first_byte {
            self.line.insert("upstream_first_byte_ms".into(), ms(f.duration_since(self.sent)).into());
        }
        self.line.insert("upstream_ms".into(), ms(end.duration_since(self.sent)).into());
        self.line.insert("resp_bytes".into(), self.resp_bytes.into());
        if let Some(n) = self.req_sent.as_ref().map(|c| c.load(Ordering::Relaxed)) {
            self.line.insert("req_bytes".into(), n.into());
            self.line.insert("est_tokens".into(), n.div_ceil(4).into());
        }
        if let Some(scan) = self.req_scan.take() {
            let t = Instant::now();
            let key = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scan.lock().ok().and_then(|mut s| s.key()))).ok().flatten();
            self.own += t.elapsed();
            if let Some((key, partial)) = key {
                self.line.insert("conv".into(), key.into());
                if partial {
                    self.line.insert("conv_partial".into(), true.into());
                }
            }
        }
        if let Some(s) = self.scanner.as_mut() {
            let t = Instant::now();
            let u = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.finish().clone())).unwrap_or_default();
            self.own += t.elapsed();
            if !u.is_empty() {
                self.line.insert("usage".into(), u.to_json());
                let anthropic = self.line.get("format").and_then(Value::as_str) == Some("anthropic");
                if let Some(share) = u.cache_read_share(anthropic) {
                    self.line.insert("cache_read_share".into(), share.into());
                }
                if let (Some((elider, conv, bytes)), Some(total)) = (self.calib.take(), u.total_input(anthropic)) {
                    elider.calibrate(&conv, bytes, total);
                }
                if let (Some((folder, conv, m)), Some(total)) = (self.fold_calib.take(), u.total_input(anthropic)) {
                    folder.calibrate(&conv, m, total);
                }
            }
        }
        self.line.insert("overhead_ms".into(), ms(self.own).into());
        self.line.insert("complete".into(), complete.into());
        self.log.write(Value::Object(std::mem::take(&mut self.line)));
    }
}

/// The upstream's body, passed on frame by frame as it arrives; each data frame is also shown to the usage scanner.
struct Tap {
    inner: Incoming,
    rec: Record,
}

impl Body for Tap {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let this = &mut *self;
        let r = Pin::new(&mut this.inner).poll_frame(cx);
        match &r {
            Poll::Ready(Some(Ok(f))) => {
                if let Some(d) = f.data_ref() {
                    let t = Instant::now();
                    this.rec.first_byte.get_or_insert(t);
                    this.rec.resp_bytes += d.len() as u64;
                    if let Some(s) = this.rec.scanner.as_mut() {
                        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.feed(d))).is_err() {
                            this.rec.scanner = None; // fail open: stop reading usage, keep forwarding
                        }
                    }
                    this.rec.own += t.elapsed();
                }
            }
            Poll::Ready(Some(Err(_))) => {
                this.rec.line.insert("error".into(), "upstream body ended with an error".into());
                this.rec.finish(false);
            }
            Poll::Ready(None) => this.rec.finish(true),
            Poll::Pending => {}
        }
        r
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        if !self.rec.done {
            if self.inner.is_end_stream() {
                self.rec.finish(true);
            } else {
                self.rec.line.insert("error".into(), "the client went before the response ended".into());
                self.rec.finish(false);
            }
        }
    }
}
