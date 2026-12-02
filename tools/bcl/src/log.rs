//! One JSON line per request, written off the request path. Never a body, a header or a credential.

use serde_json::Value;
use std::io::Write;
use std::sync::mpsc;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub struct Logger {
    tx: mpsc::Sender<Value>,
}

impl Logger {
    /// A file (appended, its folder made), or stdout.
    pub fn open(path: Option<&std::path::Path>) -> std::io::Result<Logger> {
        let mut out: Box<dyn Write + Send> = match path {
            Some(p) => {
                if let Some(dir) = p.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                Box::new(std::fs::OpenOptions::new().create(true).append(true).open(p)?)
            }
            None => Box::new(std::io::stdout()),
        };
        let (tx, rx) = mpsc::channel::<Value>();
        std::thread::Builder::new().name("bcl-log".into()).spawn(move || {
            for v in rx {
                let mut line = serde_json::to_vec(&v).unwrap_or_default();
                line.push(b'\n');
                let _ = out.write_all(&line).and_then(|_| out.flush());
            }
        })?;
        Ok(Logger { tx })
    }

    /// A logger whose lines go to a channel (tests).
    pub fn channel() -> (Logger, mpsc::Receiver<Value>) {
        let (tx, rx) = mpsc::channel();
        (Logger { tx }, rx)
    }

    pub fn write(&self, v: Value) {
        let _ = self.tx.send(v);
    }
}

/// The only way a string from a request or response (a model name, a content type, an encoding) gets into the log:
/// it must match `^[A-Za-z0-9._:/@+-]{1,64}$` whole, or it is logged as "other". Never cut or cleaned into shape: a
/// value that doesn't fit could be anything, a secret included.
pub fn safe_id(s: &str) -> String {
    safe_id_upto(s, 64)
}

/// As `safe_id`, with another length limit (paths, which are longer than ids but drawn from the same characters).
pub fn safe_id_upto(s: &str, max: usize) -> String {
    let ok = !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/@+-".contains(&b));
    if ok {
        s.to_string()
    } else {
        "other".to_string()
    }
}

/// Now as RFC 3339 UTC with milliseconds.
pub fn now_rfc3339() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, d.subsec_millis())
}

#[cfg(test)]
mod tests {
    use super::safe_id;

    #[test]
    fn only_plain_ids_are_logged() {
        for ok in ["claude-opus-5-5", "gpt-5.1-codex", "org/model:tag@v1+x", "a", "text/event-stream", &"m".repeat(64)] {
            assert_eq!(safe_id(ok), ok);
        }
        for bad in ["", " claude", "claude x", "sk-ant-api03-abc\"}", "a\nb", "é", &"m".repeat(65), "Bearer abc", "x=y", "a,b", "a;b"] {
            assert_eq!(safe_id(bad), "other", "{bad:?}");
        }
    }

    #[test]
    fn timestamp_shape() {
        let t = super::now_rfc3339();
        assert_eq!(t.len(), 24, "{t}");
        assert!(t.starts_with("20") && t.ends_with('Z'));
    }
}
