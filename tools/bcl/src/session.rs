//! Which conversation a request belongs to.
//!
//! HQ sets `x-bcl-session: <channel or task id>` per session. Sub-agents a harness spawns share their parent's header
//! but have a conversation of their own, so the key is that header plus a hash of the conversation's system prompt and
//! first user turn. Without the header, the hash alone.

#[cfg(test)]
use crate::adapters::Format;
use crate::adapters::{Conversation, Part};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SESSION_HEADER: &str = "x-bcl-session";
/// A brain process's proof that it speaks for its session ([`session_key`]): asks for elision on the proxy, and opens
/// that session's folds to `bcl_recall`. Never forwarded.
pub const KEY_HEADER: &str = "x-bcl-key";

/// A session header's value as it may appear in a log: short, and only characters that can't carry anything odd.
pub fn clean_session(v: &str) -> Option<String> {
    let s: String = v.trim().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':')).take(64).collect();
    (!s.is_empty()).then_some(s)
}

/// The conversation key: `<session>/<hash>`, or `<hash>` without a session.
pub fn conversation_key(session: Option<&str>, conv: &Conversation) -> String {
    let h = hex12(&identity_hash(conv));
    match session {
        Some(s) => format!("{s}/{h}"),
        None => h,
    }
}

/// sha256 of the system prompt and the first user turn, with what changes between a conversation's requests taken
/// out: `cache_control` markers move to the newest turns, and Claude Code's billing line in the system prompt carries a
/// per-request hash.
pub fn identity_hash(conv: &Conversation) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(conv.format.name());
    h.update([0]);
    let mut system: Vec<&Part> = conv.system.iter().collect();
    let mut first_user = None;
    for t in &conv.turns {
        match t.role.as_str() {
            "system" | "developer" if first_user.is_none() => system.extend(t.parts.iter()),
            "user" => {
                first_user = Some(t);
                break;
            }
            _ => {}
        }
    }
    for p in system {
        if is_billing_line(p) {
            continue;
        }
        h.update(canonical(&part_value(p)));
        h.update([1]);
    }
    h.update([0]);
    if let Some(t) = first_user {
        for p in &t.parts {
            h.update(canonical(&part_value(p)));
            h.update([1]);
        }
    }
    h.finalize().into()
}

fn part_value(p: &Part) -> Value {
    match (&p.kind, p.raw()) {
        (crate::adapters::PartKind::Text(t), Value::Null) => Value::String(t.clone()),
        (_, raw) => raw.clone(),
    }
}

fn is_billing_line(p: &Part) -> bool {
    matches!(&p.kind, crate::adapters::PartKind::Text(t) if t.starts_with("x-anthropic-billing-header:"))
}

/// JSON with `cache_control` removed everywhere; text blocks reduced to their text, so a string and a one-block list match.
pub fn canonical(v: &Value) -> Vec<u8> {
    fn strip(v: &Value) -> Value {
        match v {
            Value::Object(o) => {
                if o.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(Value::String(t)) = o.get("text") {
                        if o.keys().all(|k| matches!(k.as_str(), "type" | "text" | "cache_control")) {
                            return Value::String(t.clone());
                        }
                    }
                }
                Value::Object(o.iter().filter(|(k, _)| k.as_str() != "cache_control").map(|(k, v)| (k.clone(), strip(v))).collect())
            }
            Value::Array(a) => Value::Array(a.iter().map(strip).collect()),
            v => v.clone(),
        }
    }
    serde_json::to_vec(&strip(v)).unwrap_or_default()
}

/// HMAC-SHA256 (RFC 2104).
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(msg);
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// The key that proves a caller speaks for a session (`x-bcl-key`): HMAC-SHA256 of `bcl-session:<session>` under
/// the secret HQ gave bcl (`BCL_SECRET`), in hex. HQ computes the same for each brain process it starts.
pub fn session_key(secret: &str, session: &str) -> String {
    hmac_sha256(secret.as_bytes(), format!("bcl-session:{session}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Equal, in time that doesn't depend on where they differ.
pub fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn hex12(b: &[u8]) -> String {
    b.iter().take(6).map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conv(s: &str) -> Conversation {
        Conversation::decode_bytes(Format::Anthropic, s.as_bytes()).unwrap()
    }

    #[test]
    fn stable_across_a_conversation() {
        let a = conv(
            r#"{"system":[{"type":"text","text":"x-anthropic-billing-header: cch=1;"},{"type":"text","text":"You are G."}],"messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]}]}"#,
        );
        let b = conv(
            r#"{"system":[{"type":"text","text":"x-anthropic-billing-header: cch=2;"},{"type":"text","text":"You are G.","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"},{"role":"user","content":"more"}]}"#,
        );
        assert_eq!(conversation_key(Some("general"), &a), conversation_key(Some("general"), &b));
    }

    #[test]
    fn a_helper_gets_its_own_key() {
        let parent = conv(r#"{"system":"You are G.","messages":[{"role":"user","content":"hi"}]}"#);
        let helper = conv(r#"{"system":"You are a search agent.","messages":[{"role":"user","content":"find x"}]}"#);
        assert_ne!(conversation_key(Some("general"), &parent), conversation_key(Some("general"), &helper));
        assert!(conversation_key(None, &parent).len() == 12);
    }

    #[test]
    fn hmac_matches_rfc_4231() {
        // test case 2
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        assert_eq!(session_key("s", "general").len(), 64);
        // the same value HQ's bclSessionKey gives (apps/hq/test/bcl-elide.test.ts)
        assert_eq!(session_key("0123456789abcdef0123456789abcdef-test-secret", "general"), "d9e70f30e08cf52c63cf1f935ef06b806bcdbcab23f4447c4c7bdba83b072fb6");
        assert_ne!(session_key("s", "general"), session_key("s", "car"));
        assert!(same_secret("abc", "abc") && !same_secret("abc", "abd") && !same_secret("abc", "ab"));
    }

    #[test]
    fn session_values_are_cleaned() {
        assert_eq!(clean_session(" general "), Some("general".into()));
        assert_eq!(clean_session("a\r\nb\"c"), Some("abc".into()));
        assert_eq!(clean_session("\n"), None);
    }
}
