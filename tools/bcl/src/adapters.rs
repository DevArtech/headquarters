//! Wire formats to and from one neutral conversation model.
//!
//! A [`Conversation`] is `turns[]` of `{ role, parts[] }`, where a part is text, a tool call, a tool result (with its
//! call id) or an opaque block nothing may touch. Each adapter keeps the original JSON object of everything it reads
//! (the request, each message or item, each block), and encoding writes the typed fields back into a copy of that
//! object. A field is written back only where the typed value differs from what was decoded, so a field that was
//! absent stays absent, `null` stays `null`, and a value of an unexpected type is never replaced by a default. With
//! serde_json's `preserve_order` an overwritten key keeps its place, so unknown fields and key order survive, and with
//! `arbitrary_precision` numbers keep their text: decode then encode equals the input.
//!
//! Phase 1 never edits a conversation and the proxy forwards the original bytes; the adapters are exercised by the tests
//! and by [`crate::session`], which reads the system prompt and first user turn.

use serde_json::{Map, Value};

/// The wire formats bcl understands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// Anthropic `/v1/messages`.
    Anthropic,
    /// OpenAI `/v1/responses` (Codex).
    OpenAiResponses,
    /// OpenAI `/v1/chat/completions` (vLLM, llama.cpp, most others).
    OpenAiChat,
}

impl Format {
    /// The format a request path speaks, from its last segments (any prefix, such as `/v1` or `/backend-api/codex`).
    pub fn from_path(path: &str) -> Option<Format> {
        let p = path.split('?').next().unwrap_or("").trim_end_matches('/');
        if p.ends_with("/messages") && !p.ends_with("/count_tokens") {
            Some(Format::Anthropic)
        } else if p.ends_with("/responses") {
            Some(Format::OpenAiResponses)
        } else if p.ends_with("/chat/completions") {
            Some(Format::OpenAiChat)
        } else {
            None
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Format::Anthropic => "anthropic",
            Format::OpenAiResponses => "openai-responses",
            Format::OpenAiChat => "openai-chat",
        }
    }
}

/// What a part is, for the fold engine. Its original JSON is kept beside it. `None` is a field the JSON doesn't have
/// (absent), which is not the same as `Some(Value::Null)`.
#[derive(Debug, Clone, PartialEq)]
pub enum PartKind {
    Text(String),
    ToolCall {
        id: String,
        name: String,
        input: Option<Value>,
    },
    ToolResult {
        call_id: String,
        content: Option<Value>,
    },
    /// Thinking (with its signature), images, documents, reasoning items, server tools: never touched.
    Opaque,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub kind: PartKind,
    /// What was decoded: encoding writes only what differs from it.
    orig: PartKind,
    raw: Value,
}

impl Part {
    fn new(kind: PartKind, raw: Value) -> Part {
        Part { orig: kind.clone(), kind, raw }
    }

    pub fn raw(&self) -> &Value {
        &self.raw
    }
}

/// How a turn's content was written, so it is written back the same way.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Form {
    /// `content: "text"` (one Text part).
    Str,
    /// `content: [blocks]`.
    Blocks,
    /// `content: null`.
    Null,
    /// no `content` key.
    Absent,
    /// A Responses input item that is not a message (function_call, function_call_output, reasoning...): one part.
    Item,
    /// Responses `input: "text"`: the whole input was one user string.
    InputStr,
    /// A chat `role: "tool"` message: one ToolResult part holding `tool_call_id` and `content`.
    ToolMessage,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub role: String,
    orig_role: String,
    pub parts: Vec<Part>,
    form: Form,
    raw: Map<String, Value>,
}

impl Turn {
    fn new(role: String, parts: Vec<Part>, form: Form, raw: Map<String, Value>) -> Turn {
        Turn { orig_role: role.clone(), role, parts, form, raw }
    }

    /// The turn's object with its role written back if it changed.
    fn base(&self) -> Map<String, Value> {
        let mut o = self.raw.clone();
        put_str(&mut o, "role", &self.role, &self.orig_role);
        o
    }
}

/// One request's conversation.
#[derive(Debug, Clone, PartialEq)]
pub struct Conversation {
    pub format: Format,
    /// Anthropic `system` or Responses `instructions`. Chat keeps its system messages as turns with role "system".
    pub system: Vec<Part>,
    system_form: Form,
    pub turns: Vec<Turn>,
    raw: Map<String, Value>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct DecodeError(pub String);

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DecodeError {}

/// A JSON error as the log may show it: its kind and position only. serde_json's own message can quote the input.
pub fn json_error(e: &serde_json::Error) -> String {
    let kind = match e.classify() {
        serde_json::error::Category::Io => "io",
        serde_json::error::Category::Syntax => "syntax",
        serde_json::error::Category::Data => "data",
        serde_json::error::Category::Eof => "eof",
    };
    format!("not JSON ({kind} error at line {}, column {})", e.line(), e.column())
}

fn err<T>(msg: impl Into<String>) -> Result<T, DecodeError> {
    Err(DecodeError(msg.into()))
}

/// A string field, or "" when it is absent or not a string (and then, unchanged, it is never written).
fn str_of(o: &Map<String, Value>, k: &str) -> String {
    o.get(k).and_then(Value::as_str).unwrap_or_default().to_string()
}

impl Conversation {
    /// Decode a request body. Anything not shaped like the format is an error: the caller passes it through.
    pub fn decode(format: Format, body: &Value) -> Result<Conversation, DecodeError> {
        let Value::Object(raw) = body else { return err("the body is not a JSON object") };
        match format {
            Format::Anthropic => anthropic::decode(raw),
            Format::OpenAiResponses => responses::decode(raw),
            Format::OpenAiChat => chat::decode(raw),
        }
    }

    pub fn decode_bytes(format: Format, body: &[u8]) -> Result<Conversation, DecodeError> {
        let v: Value = serde_json::from_slice(body).map_err(|e| DecodeError(json_error(&e)))?;
        Self::decode(format, &v)
    }

    /// Encode back to the format's JSON, from the typed fields.
    pub fn encode(&self) -> Value {
        match self.format {
            Format::Anthropic => anthropic::encode(self),
            Format::OpenAiResponses => responses::encode(self),
            Format::OpenAiChat => chat::encode(self),
        }
    }

    /// The request's other top-level fields (model, tools, stream, previous_response_id...), in their order.
    pub fn field(&self, k: &str) -> Option<&Value> {
        self.raw.get(k)
    }
}

/// The original values of a part's fields, for comparing: those of the same kind, or none (all written) if the
/// kind itself was changed.
fn orig_text(p: &Part) -> Option<&str> {
    match &p.orig {
        PartKind::Text(t) => Some(t),
        _ => None,
    }
}

fn orig_call(p: &Part) -> (Option<&str>, Option<&str>, Option<&Option<Value>>) {
    match &p.orig {
        PartKind::ToolCall { id, name, input } => (Some(id), Some(name), Some(input)),
        _ => (None, None, None),
    }
}

fn orig_result(p: &Part) -> (Option<&str>, Option<&Option<Value>>) {
    match &p.orig {
        PartKind::ToolResult { call_id, content } => (Some(call_id), Some(content)),
        _ => (None, None),
    }
}

/// Write a string field only if it differs from the original (None: there was none of this kind: write it).
fn put_str(o: &mut Map<String, Value>, k: &str, new: &str, old: impl PutOld) {
    if !old.same(new) {
        set(o, k, Value::String(new.to_string()));
    }
}

/// Write an optional field only if it differs from the original: Some sets it, None removes it.
fn put_opt(o: &mut Map<String, Value>, k: &str, new: &Option<Value>, old: Option<&Option<Value>>) {
    if old == Some(new) {
        return;
    }
    match new {
        Some(v) => set(o, k, v.clone()),
        None => {
            o.shift_remove(k);
        }
    }
}

/// "Is this the original value?" for put_str, over `&str` and `Option<&str>`.
trait PutOld {
    fn same(&self, new: &str) -> bool;
}

impl PutOld for &str {
    fn same(&self, new: &str) -> bool {
        *self == new
    }
}

impl PutOld for &String {
    fn same(&self, new: &str) -> bool {
        self.as_str() == new
    }
}

impl PutOld for Option<&str> {
    fn same(&self, new: &str) -> bool {
        *self == Some(new)
    }
}

/// Text blocks, tool calls and results as Anthropic writes them; anything else is opaque.
mod anthropic {
    use super::*;

    pub fn block(v: &Value) -> Part {
        let kind = match v {
            Value::Object(o) => match o.get("type").and_then(Value::as_str) {
                Some("text") if o.get("text").is_some_and(Value::is_string) => PartKind::Text(str_of(o, "text")),
                Some("tool_use") => PartKind::ToolCall { id: str_of(o, "id"), name: str_of(o, "name"), input: o.get("input").cloned() },
                Some("tool_result") => PartKind::ToolResult { call_id: str_of(o, "tool_use_id"), content: o.get("content").cloned() },
                _ => PartKind::Opaque,
            },
            _ => PartKind::Opaque,
        };
        Part::new(kind, v.clone())
    }

    pub fn unblock(p: &Part) -> Value {
        let mut v = p.raw.clone();
        if let Value::Object(o) = &mut v {
            match &p.kind {
                PartKind::Text(t) => put_str(o, "text", t, orig_text(p)),
                PartKind::ToolCall { id, name, input } => {
                    let (oid, oname, oinput) = orig_call(p);
                    put_str(o, "id", id, oid);
                    put_str(o, "name", name, oname);
                    put_opt(o, "input", input, oinput);
                }
                PartKind::ToolResult { call_id, content } => {
                    let (ocall, ocontent) = orig_result(p);
                    put_str(o, "tool_use_id", call_id, ocall);
                    put_opt(o, "content", content, ocontent);
                }
                PartKind::Opaque => {}
            }
        }
        v
    }

    /// `content` (or `system`): a string, or an array of blocks.
    pub fn content(v: Option<&Value>) -> Result<(Form, Vec<Part>), DecodeError> {
        match v {
            None => Ok((Form::Absent, vec![])),
            Some(Value::Null) => Ok((Form::Null, vec![])),
            Some(Value::String(s)) => Ok((Form::Str, vec![Part::new(PartKind::Text(s.clone()), Value::Null)])),
            Some(Value::Array(a)) => Ok((Form::Blocks, a.iter().map(block).collect())),
            Some(_) => err("content is neither a string nor a list"),
        }
    }

    pub fn uncontent(form: Form, parts: &[Part]) -> Option<Value> {
        match form {
            Form::Absent => None,
            Form::Null => Some(Value::Null),
            Form::Str => Some(Value::String(first_text(parts))),
            _ => Some(Value::Array(parts.iter().map(unblock).collect())),
        }
    }

    pub fn decode(raw: &Map<String, Value>) -> Result<Conversation, DecodeError> {
        let Some(Value::Array(msgs)) = raw.get("messages") else { return err("no messages list") };
        let (system_form, system) = content(raw.get("system"))?;
        let mut turns = Vec::with_capacity(msgs.len());
        for m in msgs {
            let Value::Object(o) = m else { return err("a message is not an object") };
            let (form, parts) = content(o.get("content"))?;
            turns.push(Turn::new(str_of(o, "role"), parts, form, o.clone()));
        }
        Ok(Conversation { format: Format::Anthropic, system, system_form, turns, raw: raw.clone() })
    }

    pub fn encode(c: &Conversation) -> Value {
        let mut top = c.raw.clone();
        if let Some(s) = uncontent(c.system_form, &c.system) {
            set(&mut top, "system", s);
        }
        let msgs = c
            .turns
            .iter()
            .map(|t| {
                let mut o = t.base();
                if let Some(v) = uncontent(t.form, &t.parts) {
                    set(&mut o, "content", v);
                }
                Value::Object(o)
            })
            .collect();
        set(&mut top, "messages", Value::Array(msgs));
        Value::Object(top)
    }
}

/// OpenAI Responses: `instructions`, and `input` as a string or a list of items.
mod responses {
    use super::*;

    fn content_part(v: &Value) -> Part {
        let kind = match v {
            Value::Object(o) => match o.get("type").and_then(Value::as_str) {
                Some("input_text" | "output_text" | "text") if o.get("text").is_some_and(Value::is_string) => PartKind::Text(str_of(o, "text")),
                _ => PartKind::Opaque,
            },
            _ => PartKind::Opaque,
        };
        Part::new(kind, v.clone())
    }

    fn uncontent_part(p: &Part) -> Value {
        let mut v = p.raw.clone();
        if let (Value::Object(o), PartKind::Text(t)) = (&mut v, &p.kind) {
            put_str(o, "text", t, orig_text(p));
        }
        v
    }

    fn item(v: &Value) -> Result<Turn, DecodeError> {
        let Value::Object(o) = v else { return err("an input item is not an object") };
        let ty = o.get("type").and_then(Value::as_str);
        // a message has a role (type "message", or no type at all, as the easy input form allows)
        if (ty.is_none() || ty == Some("message")) && o.contains_key("role") {
            let (form, parts) = match o.get("content") {
                None => (Form::Absent, vec![]),
                Some(Value::Null) => (Form::Null, vec![]),
                Some(Value::String(s)) => (Form::Str, vec![Part::new(PartKind::Text(s.clone()), Value::Null)]),
                Some(Value::Array(a)) => (Form::Blocks, a.iter().map(content_part).collect()),
                Some(_) => return err("message content is neither a string nor a list"),
            };
            return Ok(Turn::new(str_of(o, "role"), parts, form, o.clone()));
        }
        let (role, kind) = match ty {
            // function_call carries `arguments`, custom_tool_call `input`
            Some("function_call") => {
                ("assistant", PartKind::ToolCall { id: str_of(o, "call_id"), name: str_of(o, "name"), input: o.get("arguments").cloned() })
            }
            Some("custom_tool_call") => ("assistant", PartKind::ToolCall { id: str_of(o, "call_id"), name: str_of(o, "name"), input: o.get("input").cloned() }),
            Some("function_call_output" | "custom_tool_call_output") => {
                ("tool", PartKind::ToolResult { call_id: str_of(o, "call_id"), content: o.get("output").cloned() })
            }
            _ => ("", PartKind::Opaque), // reasoning, local_shell_call, web_search_call, item_reference...
        };
        Ok(Turn::new(role.to_string(), vec![Part::new(kind, v.clone())], Form::Item, o.clone()))
    }

    fn unitem(t: &Turn) -> Value {
        if t.form == Form::Item {
            // an item's role is the neutral model's, not a field of the item
            let mut o = t.raw.clone();
            if let Some(p) = t.parts.first() {
                match &p.kind {
                    PartKind::ToolCall { id, name, input } => {
                        let (oid, oname, oinput) = orig_call(p);
                        put_str(&mut o, "call_id", id, oid);
                        put_str(&mut o, "name", name, oname);
                        let k = if o.get("type").and_then(Value::as_str) == Some("custom_tool_call") { "input" } else { "arguments" };
                        put_opt(&mut o, k, input, oinput);
                    }
                    PartKind::ToolResult { call_id, content } => {
                        let (ocall, ocontent) = orig_result(p);
                        put_str(&mut o, "call_id", call_id, ocall);
                        put_opt(&mut o, "output", content, ocontent);
                    }
                    _ => {}
                }
            }
            return Value::Object(o);
        }
        let mut o = t.base();
        match t.form {
            Form::Null => set(&mut o, "content", Value::Null),
            Form::Str => set(&mut o, "content", Value::String(first_text(&t.parts))),
            Form::Blocks => set(&mut o, "content", Value::Array(t.parts.iter().map(uncontent_part).collect())),
            _ => {}
        }
        Value::Object(o)
    }

    pub fn decode(raw: &Map<String, Value>) -> Result<Conversation, DecodeError> {
        let (system_form, system) = match raw.get("instructions") {
            None => (Form::Absent, vec![]),
            Some(Value::Null) => (Form::Null, vec![]),
            Some(Value::String(s)) => (Form::Str, vec![Part::new(PartKind::Text(s.clone()), Value::Null)]),
            Some(_) => return err("instructions is not a string"),
        };
        let turns = match raw.get("input") {
            None => vec![],
            Some(Value::String(s)) => vec![Turn::new("user".into(), vec![Part::new(PartKind::Text(s.clone()), Value::Null)], Form::InputStr, Map::new())],
            Some(Value::Array(a)) => a.iter().map(item).collect::<Result<_, _>>()?,
            Some(_) => return err("input is neither a string nor a list"),
        };
        Ok(Conversation { format: Format::OpenAiResponses, system, system_form, turns, raw: raw.clone() })
    }

    pub fn encode(c: &Conversation) -> Value {
        let mut top = c.raw.clone();
        match c.system_form {
            Form::Str => set(&mut top, "instructions", Value::String(first_text(&c.system))),
            Form::Null => set(&mut top, "instructions", Value::Null),
            _ => {}
        }
        if top.contains_key("input") {
            let input = match c.turns.as_slice() {
                [t] if t.form == Form::InputStr => Value::String(first_text(&t.parts)),
                ts => Value::Array(ts.iter().map(unitem).collect()),
            };
            set(&mut top, "input", input);
        }
        Value::Object(top)
    }
}

/// OpenAI Chat Completions: `messages`, with `tool_calls` on assistant messages and `tool_call_id` on tool messages.
mod chat {
    use super::*;

    fn content_part(v: &Value) -> Part {
        let kind = match v {
            Value::Object(o) if o.get("type").and_then(Value::as_str) == Some("text") && o.get("text").is_some_and(Value::is_string) => {
                PartKind::Text(str_of(o, "text"))
            }
            _ => PartKind::Opaque,
        };
        Part::new(kind, v.clone())
    }

    fn tool_call(v: &Value) -> Part {
        let kind = match v {
            Value::Object(o) => {
                let f = o.get("function").and_then(Value::as_object);
                PartKind::ToolCall {
                    id: str_of(o, "id"),
                    name: f.map(|f| str_of(f, "name")).unwrap_or_default(),
                    input: f.and_then(|f| f.get("arguments")).cloned(),
                }
            }
            _ => PartKind::Opaque,
        };
        Part::new(kind, v.clone())
    }

    fn untool_call(p: &Part) -> Value {
        let mut v = p.raw.clone();
        if let (Value::Object(o), PartKind::ToolCall { id, name, input }) = (&mut v, &p.kind) {
            let (oid, oname, oinput) = orig_call(p);
            put_str(o, "id", id, oid);
            if !(oname.is_some_and(|x| x == name) && oinput == Some(input)) {
                if !matches!(o.get("function"), Some(Value::Object(_))) {
                    set(o, "function", Value::Object(Map::new()));
                }
                if let Some(Value::Object(f)) = o.get_mut("function") {
                    put_str(f, "name", name, oname);
                    put_opt(f, "arguments", input, oinput);
                }
            }
        }
        v
    }

    pub fn decode(raw: &Map<String, Value>) -> Result<Conversation, DecodeError> {
        let Some(Value::Array(msgs)) = raw.get("messages") else { return err("no messages list") };
        let mut turns = Vec::with_capacity(msgs.len());
        for m in msgs {
            let Value::Object(o) = m else { return err("a message is not an object") };
            let role = str_of(o, "role");
            let content = o.get("content");
            let (form, mut parts) = if role == "tool" && o.contains_key("tool_call_id") {
                (Form::ToolMessage, vec![Part::new(PartKind::ToolResult { call_id: str_of(o, "tool_call_id"), content: content.cloned() }, Value::Null)])
            } else {
                match content {
                    None => (Form::Absent, vec![]),
                    Some(Value::Null) => (Form::Null, vec![]),
                    Some(Value::String(s)) => (Form::Str, vec![Part::new(PartKind::Text(s.clone()), Value::Null)]),
                    Some(Value::Array(a)) => (Form::Blocks, a.iter().map(content_part).collect()),
                    Some(_) => return err("message content is neither a string nor a list"),
                }
            };
            match o.get("tool_calls") {
                None | Some(Value::Null) => {}
                Some(Value::Array(calls)) => parts.extend(calls.iter().map(tool_call)),
                Some(_) => return err("tool_calls is not a list"),
            }
            turns.push(Turn::new(role, parts, form, o.clone()));
        }
        Ok(Conversation { format: Format::OpenAiChat, system: vec![], system_form: Form::Absent, turns, raw: raw.clone() })
    }

    pub fn encode(c: &Conversation) -> Value {
        let mut top = c.raw.clone();
        let msgs = c.turns.iter().map(unmessage).collect();
        set(&mut top, "messages", Value::Array(msgs));
        Value::Object(top)
    }

    fn unmessage(t: &Turn) -> Value {
        let mut o = t.base();
        // the content's parts come first, then one per tool call
        let calls = match o.get("tool_calls") {
            Some(Value::Array(a)) => a.len().min(t.parts.len()),
            _ => 0,
        };
        let (content, calls) = t.parts.split_at(t.parts.len() - calls);
        match t.form {
            Form::ToolMessage => {
                if let Some(p) = content.first() {
                    if let PartKind::ToolResult { call_id, content } = &p.kind {
                        let (ocall, ocontent) = orig_result(p);
                        put_str(&mut o, "tool_call_id", call_id, ocall);
                        put_opt(&mut o, "content", content, ocontent);
                    }
                }
            }
            Form::Null => set(&mut o, "content", Value::Null),
            Form::Str => set(&mut o, "content", Value::String(first_text(content))),
            Form::Blocks => set(&mut o, "content", Value::Array(content.iter().map(uncontent_part).collect())),
            _ => {}
        }
        if !calls.is_empty() {
            set(&mut o, "tool_calls", Value::Array(calls.iter().map(untool_call).collect()));
        }
        Value::Object(o)
    }

    fn uncontent_part(p: &Part) -> Value {
        let mut v = p.raw.clone();
        if let (Value::Object(b), PartKind::Text(s)) = (&mut v, &p.kind) {
            put_str(b, "text", s, orig_text(p));
        }
        v
    }
}

fn first_text(parts: &[Part]) -> String {
    match parts.first().map(|p| &p.kind) {
        Some(PartKind::Text(t)) => t.clone(),
        _ => String::new(),
    }
}

/// Overwrite a key in place (keeping its position), or append it if it wasn't there.
fn set(o: &mut Map<String, Value>, k: &str, v: Value) {
    if let Some(slot) = o.get_mut(k) {
        *slot = v;
    } else {
        o.insert(k.to_string(), v);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(Format::from_path("/v1/messages?beta=true"), Some(Format::Anthropic));
        assert_eq!(Format::from_path("/v1/messages/count_tokens"), None);
        assert_eq!(Format::from_path("/backend-api/codex/responses"), Some(Format::OpenAiResponses));
        assert_eq!(Format::from_path("/v1/chat/completions"), Some(Format::OpenAiChat));
        assert_eq!(Format::from_path("/v1/models"), None);
    }

    #[test]
    fn typed_edits_land_in_place() {
        let v: Value =
            serde_json::from_str(r#"{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"a","z":1}]}],"stream":true}"#).unwrap();
        let mut c = Conversation::decode(Format::Anthropic, &v).unwrap();
        c.turns[0].parts[0].kind = PartKind::Text("b".into());
        assert_eq!(
            serde_json::to_string(&c.encode()).unwrap(),
            r#"{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"b","z":1}]}],"stream":true}"#
        );
    }
}
