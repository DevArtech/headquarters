//! Flags and environment.

use hyper::Uri;
use std::net::SocketAddr;

pub const DEFAULT_LISTEN: &str = "127.0.0.1:8790";

/// A path prefix and where it goes: `/anthropic/v1/messages` -> `https://api.anthropic.com/v1/messages`.
#[derive(Debug, Clone)]
pub struct Route {
    pub name: String,
    pub scheme: String,
    pub authority: String,
    /// The upstream's own path prefix, without a trailing slash ("" or "/backend-api/codex").
    pub base_path: String,
}

impl Route {
    pub fn parse(spec: &str) -> Result<Route, String> {
        let (name, url) = spec.split_once('=').ok_or_else(|| format!("a route is name=url, not {spec:?}"))?;
        let name = name.trim();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') || name.starts_with("__") {
            return Err(format!("bad route name {name:?}"));
        }
        let uri: Uri = url.trim().parse().map_err(|e| format!("route {name}: bad url: {e}"))?;
        let scheme = uri.scheme_str().ok_or_else(|| format!("route {name}: the url needs http:// or https://"))?.to_string();
        if scheme != "http" && scheme != "https" {
            return Err(format!("route {name}: only http and https"));
        }
        if uri.query().is_some() {
            return Err(format!("route {name}: no query in an upstream url"));
        }
        let authority = uri.authority().ok_or_else(|| format!("route {name}: no host"))?.to_string();
        if authority.contains('@') {
            return Err(format!("route {name}: no credentials in an upstream url"));
        }
        Ok(Route { name: name.to_string(), scheme, authority, base_path: uri.path().trim_end_matches('/').to_string() })
    }

    /// The upstream URI for the rest of a request's path (with its query).
    pub fn join(&self, rest: &str) -> Result<Uri, hyper::http::Error> {
        let rest = if rest.is_empty() { "/" } else { rest };
        Uri::builder().scheme(self.scheme.as_str()).authority(self.authority.as_str()).path_and_query(format!("{}{}", self.base_path, rest)).build()
    }

    pub fn url(&self) -> String {
        format!("{}://{}{}", self.scheme, self.authority, self.base_path)
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub listen: SocketAddr,
    pub routes: Vec<Route>,
    /// Where the per-request lines go: a file (appended), or None for stdout.
    pub log: Option<std::path::PathBuf>,
    /// Exit when the process that started bcl goes (HQ), so a bcl never outlives it holding the port.
    pub watch_parent: bool,
    /// The largest request body bcl buffers and reads (to log its size, key and estimate, and in later phases to
    /// rewrite it). A larger one, or one whose Content-Length says it will be, is streamed through untouched, uninspected.
    pub max_inspect_bytes: u64,
    /// Phase 2: elide stale tool output (off: an exact pass-through, as phase 1). HQ can switch it at run time.
    pub elide: bool,
    pub elide_cfg: crate::elide::ElideCfg,
    /// Phase 3: fold old exchanges into summaries and elide old tool-result images (only with elision on, too).
    pub fold: bool,
    pub fold_cfg: crate::fold::FoldCfg,
    /// The fold store (SQLite). Opened only when something is first elided or recalled.
    pub fold_db: Option<std::path::PathBuf>,
    /// At least [`crate::store::MIN_CAP_BYTES`] (8 MiB): a smaller one is raised to it, with a note.
    pub fold_cap_bytes: u64,
    pub fold_max_rows: u64,
    /// What the configuration changed of what it was given, for main to log once at startup (fixed texts and numbers).
    pub notes: Vec<String>,
    /// From `BCL_SECRET` only (never a flag: arguments are visible to other processes). With it, elision and recall
    /// need the session's key (session.rs) and `/__bcl/control` takes it. Without it (standalone), bcl is a
    /// pass-through: `--elide` is refused, recall answers 403 to everyone and control is closed.
    pub secret: Option<String>,
}

pub const DEFAULT_MAX_INSPECT_BYTES: u64 = 64 << 20;

pub fn default_routes() -> Vec<Route> {
    ["anthropic=https://api.anthropic.com", "openai=https://api.openai.com/v1", "chatgpt=https://chatgpt.com/backend-api/codex"]
        .iter()
        .map(|s| Route::parse(s).expect("default route"))
        .collect()
}

const USAGE: &str = "bcl: billion-context-lite, phase 3 (pass-through, stale tool-output elision with --elide, folding with --fold)

  --listen ADDR       loopback address to listen on (BCL_LISTEN, default 127.0.0.1:8790)
  --route NAME=URL    a route, repeatable; replaces the default of the same name (BCL_ROUTES=a=url,b=url)
                      defaults: anthropic=https://api.anthropic.com openai=https://api.openai.com/v1
                                chatgpt=https://chatgpt.com/backend-api/codex
  --log PATH          append one JSON line per request to PATH (BCL_LOG; '-' or unset: stdout)
  --watch-parent      exit when the parent process goes (BCL_WATCH_PARENT=1)
  --max-inspect-bytes N  buffer and read request bodies up to N bytes; larger ones stream through uninspected
                      (BCL_MAX_INSPECT_BYTES, default 67108864 = 64 MiB)
  --elide             elide stale tool output in requests that carry x-bcl-key (BCL_ELIDE=1); off: pass-through
  --fold-db PATH      the fold store, SQLite, mode 0600 (BCL_FOLD_DB); needed by --elide
  --fold-cap-bytes N  the store's size on disk: past it the oldest folds go (BCL_FOLD_CAP_BYTES, default 2 GiB,
                      at least 8388608 = 8 MiB: a smaller value is raised to it)
  --fold-max-rows N   and at most this many folds (BCL_FOLD_MAX_ROWS, default 1000000)
  --soft-limit-tokens N  elide only above this estimate (BCL_SOFT_LIMIT_TOKENS, default 200000)
  --elide-min-bytes N    only tool results over this (BCL_ELIDE_MIN_BYTES, default 2048, at least 1024)
  --keep-turns N         never the last N exchanges (BCL_KEEP_TURNS, default 12)
  --batch-tokens N       add new elisions once the old unelided output reaches this (BCL_BATCH_TOKENS, default 40000)
  --fold                 phase 3, with --elide: fold old exchanges into summaries and elide old tool-result
                         images (BCL_FOLD=1); off by default
  --fold-soft-limit-tokens N  fold above this estimate (BCL_FOLD_SOFT_LIMIT_TOKENS, default 300000)
  --fold-chunk-tokens N  about this much per fold (BCL_FOLD_CHUNK_TOKENS, default 60000)
  --image-batch N        elide old images N at a time, or with any other batch (BCL_IMAGE_BATCH, default 8)
  BCL_SECRET (env only)  HQ's secret, needed by --elide and recall: a session's key is
                         HMAC-SHA256(secret, \"bcl-session:\" + session), hex; without it recall is off
";

impl Config {
    pub fn from_args(args: impl IntoIterator<Item = String>, env: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let mut listen = env("BCL_LISTEN").unwrap_or_else(|| DEFAULT_LISTEN.into());
        let mut route_specs: Vec<String> =
            env("BCL_ROUTES").map(|s| s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()).unwrap_or_default();
        let mut log = env("BCL_LOG");
        let mut watch_parent = env("BCL_WATCH_PARENT").is_some_and(|v| v == "1");
        let mut max_inspect = env("BCL_MAX_INSPECT_BYTES");
        let mut elide = env("BCL_ELIDE").is_some_and(|v| v == "1");
        let mut fold = env("BCL_FOLD").is_some_and(|v| v == "1");
        let mut fold_db = env("BCL_FOLD_DB");
        let mut nums: Vec<(&'static str, Option<String>)> = [
            ("--fold-cap-bytes", "BCL_FOLD_CAP_BYTES"),
            ("--fold-max-rows", "BCL_FOLD_MAX_ROWS"),
            ("--soft-limit-tokens", "BCL_SOFT_LIMIT_TOKENS"),
            ("--elide-min-bytes", "BCL_ELIDE_MIN_BYTES"),
            ("--keep-turns", "BCL_KEEP_TURNS"),
            ("--batch-tokens", "BCL_BATCH_TOKENS"),
            ("--fold-soft-limit-tokens", "BCL_FOLD_SOFT_LIMIT_TOKENS"),
            ("--fold-chunk-tokens", "BCL_FOLD_CHUNK_TOKENS"),
            ("--image-batch", "BCL_IMAGE_BATCH"),
        ]
        .iter()
        .map(|(f, e)| (*f, env(e)))
        .collect();
        let mut it = args.into_iter();
        while let Some(a) = it.next() {
            let mut val = |name: &str| it.next().ok_or_else(|| format!("{name} needs a value"));
            match a.as_str() {
                "--listen" => listen = val("--listen")?,
                "--route" => route_specs.push(val("--route")?),
                "--log" => log = Some(val("--log")?),
                "--watch-parent" => watch_parent = true,
                "--max-inspect-bytes" => max_inspect = Some(val("--max-inspect-bytes")?),
                "--elide" => elide = true,
                "--fold" => fold = true,
                "--fold-db" => fold_db = Some(val("--fold-db")?),
                f if nums.iter().any(|(n, _)| *n == f) => {
                    let v = val(f)?;
                    if let Some(slot) = nums.iter_mut().find(|(n, _)| *n == f) {
                        slot.1 = Some(v);
                    }
                }
                "-h" | "--help" => return Err(USAGE.into()),
                _ => return Err(format!("unknown argument {a:?}\n\n{USAGE}")),
            }
        }
        let listen: SocketAddr = listen.parse().map_err(|e| format!("bad listen address {listen:?}: {e}"))?;
        if !listen.ip().is_loopback() {
            return Err(format!("bcl listens on loopback only, not {listen}"));
        }
        let mut routes = default_routes();
        for s in route_specs {
            let r = Route::parse(&s)?;
            routes.retain(|x| x.name != r.name);
            routes.push(r);
        }
        let log = log.filter(|l| l != "-" && !l.is_empty()).map(Into::into);
        let max_inspect_bytes = match max_inspect {
            None => DEFAULT_MAX_INSPECT_BYTES,
            Some(v) => v.trim().parse().map_err(|_| format!("--max-inspect-bytes needs a whole number of bytes, not {v:?}"))?,
        };
        let num = |flag: &str| -> Result<Option<u64>, String> {
            match nums.iter().find(|(n, _)| *n == flag).and_then(|(_, v)| v.as_deref()) {
                None => Ok(None),
                Some(v) => v.trim().parse().map(Some).map_err(|_| format!("{flag} needs a whole number, not {v:?}")),
            }
        };
        let d = crate::elide::ElideCfg::default();
        let elide_cfg = crate::elide::ElideCfg {
            soft_limit_tokens: num("--soft-limit-tokens")?.unwrap_or(d.soft_limit_tokens),
            min_bytes: num("--elide-min-bytes")?.map_or(d.min_bytes, |n| n as usize).max(1024), // a stub must save something
            keep_turns: num("--keep-turns")?.map_or(d.keep_turns, |n| n as usize).max(1),
            batch_tokens: num("--batch-tokens")?.unwrap_or(d.batch_tokens),
            ..d
        };
        let fd = crate::fold::FoldCfg::default();
        let fold_soft = num("--fold-soft-limit-tokens")?.unwrap_or(fd.soft_limit_tokens).max(10_000);
        let fold_cfg = crate::fold::FoldCfg {
            soft_limit_tokens: fold_soft,
            // a chunk of at least 1,000 tokens and at most half the soft limit, so a fold always leaves room
            chunk_tokens: num("--fold-chunk-tokens")?.unwrap_or(fd.chunk_tokens).clamp(1_000, fold_soft / 2),
            keep_turns: elide_cfg.keep_turns,
            image_batch: num("--image-batch")?.map_or(fd.image_batch, |n| n as usize).max(1),
            ..fd
        };
        let mut notes = Vec::new();
        let mut fold_cap_bytes = num("--fold-cap-bytes")?.unwrap_or(crate::store::DEFAULT_CAP_BYTES);
        if fold_cap_bytes < crate::store::MIN_CAP_BYTES {
            notes.push(format!("bcl: --fold-cap-bytes {fold_cap_bytes} is below the floor; using {}", crate::store::MIN_CAP_BYTES));
            fold_cap_bytes = crate::store::MIN_CAP_BYTES;
        }
        let fold_max_rows = num("--fold-max-rows")?.unwrap_or(crate::store::DEFAULT_MAX_ROWS).max(1);
        let fold_db = fold_db.filter(|p| !p.is_empty()).map(Into::into);
        if elide && fold_db.is_none() {
            return Err("--elide needs --fold-db PATH: elided originals must be kept for bcl_recall".into());
        }
        let secret = env("BCL_SECRET").filter(|s| !s.is_empty());
        if secret.as_ref().is_some_and(|s| s.len() < 32) {
            return Err("BCL_SECRET must be at least 32 characters".into());
        }
        if elide && secret.is_none() {
            // standalone (no HQ): recall is off, so a stub could never be opened; elision is HQ's only
            return Err("--elide needs BCL_SECRET (HQ's secret): without it recall is off, and an elided original could not be read back".into());
        }
        if fold && (fold_db.is_none() || secret.is_none()) {
            return Err("--fold needs --fold-db and BCL_SECRET, as --elide does: folded turns are read back with bcl_recall".into());
        }
        Ok(Config {
            listen,
            routes,
            log,
            watch_parent,
            max_inspect_bytes,
            elide,
            elide_cfg,
            fold,
            fold_cfg,
            fold_db,
            fold_cap_bytes,
            fold_max_rows,
            notes,
            secret,
        })
    }

    /// The route a request path selects, a session named in the path (`/chatgpt@general/...`), and the rest of the
    /// path (with its query).
    pub fn route<'a>(&self, path_and_query: &'a str) -> Option<(&Route, Option<&'a str>, &'a str)> {
        let p = path_and_query.strip_prefix('/')?;
        let end = p.find(['/', '?']).unwrap_or(p.len());
        let (name, session) = match p[..end].split_once('@') {
            Some((n, s)) => (n, Some(s)),
            None => (&p[..end], None),
        };
        let r = self.routes.iter().find(|r| r.name == name)?;
        Some((r, session, &p[end..]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(args: &[&str]) -> Result<Config, String> {
        Config::from_args(args.iter().map(|s| s.to_string()), |_| None)
    }

    #[test]
    fn routing() {
        let c = cfg(&["--route", "local=http://127.0.0.1:4000/"]).unwrap();
        let (r, s, rest) = c.route("/anthropic/v1/messages?beta=true").unwrap();
        assert_eq!((r.join(rest).unwrap().to_string(), s), ("https://api.anthropic.com/v1/messages?beta=true".into(), None));
        let (r, s, rest) = c.route("/chatgpt@general/responses").unwrap();
        assert_eq!((r.join(rest).unwrap().to_string(), s), ("https://chatgpt.com/backend-api/codex/responses".into(), Some("general")));
        let (r, _, rest) = c.route("/local").unwrap();
        assert_eq!(r.join(rest).unwrap().to_string(), "http://127.0.0.1:4000/");
        assert!(c.route("/anthropicx/v1").is_none());
        assert!(c.route("/nope/v1").is_none());
    }

    #[test]
    fn elision_flags() {
        let c = cfg(&[]).unwrap();
        assert!(!c.elide && c.fold_db.is_none() && c.secret.is_none());
        assert_eq!(c.elide_cfg.soft_limit_tokens, 200_000);
        let secret = |k: &str| (k == "BCL_SECRET").then(|| "s".repeat(32));
        let with_secret = |a: &[&str]| Config::from_args(a.iter().map(|s| s.to_string()), secret);
        assert!(with_secret(&["--elide"]).is_err(), "no store, no elision");
        assert!(cfg(&["--elide", "--fold-db", "/tmp/x.db"]).is_err(), "no secret (standalone), no elision");
        let c = with_secret(&[
            "--elide",
            "--fold-db",
            "/tmp/x.db",
            "--soft-limit-tokens",
            "1000",
            "--keep-turns",
            "2",
            "--batch-tokens",
            "10",
            "--elide-min-bytes",
            "5",
        ])
        .unwrap();
        assert!(c.elide);
        assert_eq!((c.elide_cfg.soft_limit_tokens, c.elide_cfg.keep_turns, c.elide_cfg.batch_tokens, c.elide_cfg.min_bytes), (1000, 2, 10, 1024));
        assert!(cfg(&["--keep-turns", "x"]).is_err());
        // the store's cap has a floor: a smaller one is raised, with one note; at or over it, kept, no note
        let c = cfg(&["--fold-cap-bytes", "4096"]).unwrap();
        assert_eq!(c.fold_cap_bytes, crate::store::MIN_CAP_BYTES);
        assert_eq!(c.notes.len(), 1);
        let c = Config::from_args(std::iter::empty(), |k| (k == "BCL_FOLD_CAP_BYTES").then(|| "0".into())).unwrap();
        assert_eq!((c.fold_cap_bytes, c.notes.len()), (crate::store::MIN_CAP_BYTES, 1));
        let c = cfg(&["--fold-cap-bytes", &(16u64 << 20).to_string()]).unwrap();
        assert_eq!((c.fold_cap_bytes, c.notes.len()), (16 << 20, 0));
        assert_eq!(cfg(&[]).unwrap().fold_cap_bytes, crate::store::DEFAULT_CAP_BYTES);
        let env = |k: &str| (k == "BCL_SECRET").then(|| "short".to_string());
        assert!(Config::from_args(Vec::<String>::new(), env).is_err());
    }

    #[test]
    fn loopback_only() {
        assert!(cfg(&["--listen", "0.0.0.0:8790"]).is_err());
        assert!(cfg(&["--listen", "[::1]:8790"]).is_ok());
        assert!(cfg(&["--route", "x=https://user:pw@host"]).is_err());
    }
}
