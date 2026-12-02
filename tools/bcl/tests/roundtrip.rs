//! Decode then encode reproduces the request: same content, same key order, same number text. Over recorded-style
//! fixtures for each format, and over generated input (property tests).

use bcl::adapters::{Conversation, Format, PartKind};
use proptest::prelude::*;
use serde_json::{Map, Value};

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

/// The fixture's compact text, decoded and encoded: equal as values and byte-identical as compact JSON.
fn round_trip(format: Format, bytes: &[u8]) -> Conversation {
    let v: Value = serde_json::from_slice(bytes).unwrap();
    let compact = serde_json::to_string(&v).unwrap();
    let c = Conversation::decode_bytes(format, compact.as_bytes()).unwrap();
    let out = c.encode();
    assert_eq!(out, v);
    assert_eq!(serde_json::to_string(&out).unwrap(), compact, "key order or number text changed");
    // and once more from the output: a second pass is as exact as the first
    assert_eq!(Conversation::decode(format, &out).unwrap().encode(), v);
    c
}

fn count(c: &Conversation, f: impl Fn(&PartKind) -> bool) -> usize {
    c.turns.iter().flat_map(|t| &t.parts).filter(|p| f(&p.kind)).count()
}

#[test]
fn anthropic_claude_code_turn() {
    let c = round_trip(Format::Anthropic, &fixture("anthropic-claude-code.json"));
    assert_eq!(c.turns.len(), 5);
    assert_eq!(c.system.len(), 3);
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolCall { name, .. } if name == "Read")), 1);
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolResult { .. })), 2);
    // thinking (with its signature), redacted thinking, images, documents, server tools: opaque, untouched
    assert_eq!(count(&c, |k| matches!(k, PartKind::Opaque)), 6);
    let thinking = c.turns[1].parts[0].raw();
    assert!(thinking["signature"].as_str().unwrap().starts_with("EqQB"));
    assert_eq!(c.field("stream"), Some(&Value::Bool(true)));
}

#[test]
fn anthropic_simple_strings_and_numbers() {
    let c = round_trip(Format::Anthropic, &fixture("anthropic-simple.json"));
    assert_eq!(c.turns[0].parts[0].kind, PartKind::Text("say ok".into()));
    assert_eq!(c.system[0].kind, PartKind::Text("Be brief.".into()));
    // arbitrary_precision keeps a number's text: -0.0 and a 30-digit integer survive as written (an exponent is
    // written in serde_json's canonical form, 1e+3, on both sides; the proxy forwards the original bytes anyway)
    let compact = serde_json::to_string(&c.encode()).unwrap();
    assert!(compact.contains(r#""1e3":1e+3"#) && compact.contains(r#""neg":-0.0"#) && compact.contains("123456789012345678901234567890"), "{compact}");
}

#[test]
fn openai_responses_codex_turn() {
    let c = round_trip(Format::OpenAiResponses, &fixture("responses-codex.json"));
    assert_eq!(c.turns.len(), 12);
    assert_eq!(c.turns[0].role, "developer");
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolCall { .. })), 2); // function_call, custom_tool_call
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolResult { call_id, .. } if call_id == "call_Vd3r2" || call_id == "call_p1")), 2);
    assert_eq!(c.field("previous_response_id").and_then(Value::as_str), Some("resp_68a0f1"));
}

#[test]
fn openai_responses_string_input() {
    let c = round_trip(Format::OpenAiResponses, &fixture("responses-string.json"));
    assert_eq!(c.turns.len(), 1);
    assert_eq!(c.turns[0].role, "user");
}

#[test]
fn openai_chat_vllm() {
    let c = round_trip(Format::OpenAiChat, &fixture("chat-vllm.json"));
    assert_eq!(c.turns.len(), 8);
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolCall { .. })), 2);
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolResult { .. })), 2);
}

#[test]
fn edits_are_encoded() {
    // the typed fields are what's written: a tool result changed in the model shows in the output, in its place
    let mut c = Conversation::decode_bytes(Format::OpenAiChat, &fixture("chat-vllm.json")).unwrap();
    for p in c.turns.iter_mut().flat_map(|t| t.parts.iter_mut()) {
        if let PartKind::ToolResult { content, .. } = &mut p.kind {
            *content = Some(Value::String("[elided]".into()));
        }
        if let PartKind::ToolCall { name, .. } = &mut p.kind {
            name.push('!');
        }
    }
    let out = c.encode();
    assert_eq!(out["messages"][4]["content"], "[elided]");
    assert_eq!(out["messages"][3]["tool_calls"][1]["function"]["name"], "get_time!");
    assert_eq!(out["messages"][3]["tool_calls"][1]["index"], 1);
}

/// Absent stays absent, null stays null, strings and lists stay as they are, a wrong type is not replaced: for each
/// field an adapter reads, in each format.
#[test]
fn absent_null_string_array_and_wrong_types_round_trip() {
    let c = round_trip(Format::Anthropic, &fixture("anthropic-field-forms.json"));
    let results: Vec<&Option<Value>> = c
        .turns
        .iter()
        .flat_map(|t| &t.parts)
        .filter_map(|p| match &p.kind {
            PartKind::ToolResult { content, .. } => Some(content),
            _ => None,
        })
        .collect();
    assert_eq!(results.len(), 5);
    assert_eq!(results[0], &None, "absent content is None, not null");
    assert_eq!(results[1], &Some(Value::Null));
    assert!(results[2].as_ref().unwrap().is_string());
    assert!(results[3].as_ref().unwrap().is_array());
    assert_eq!(count(&c, |k| matches!(k, PartKind::ToolCall { input: None, .. })), 1);
    round_trip(Format::OpenAiResponses, &fixture("responses-field-forms.json"));
    round_trip(Format::OpenAiChat, &fixture("chat-field-forms.json"));
}

/// Changing a field that was absent adds it; setting a present one to None removes it.
#[test]
fn absent_fields_are_added_and_removed_on_purpose() {
    let mut c = Conversation::decode_bytes(Format::Anthropic, br#"{"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1"},{"type":"tool_result","tool_use_id":"t2","content":"x","z":1}]}]}"#).unwrap();
    for p in c.turns[0].parts.iter_mut() {
        if let PartKind::ToolResult { content, .. } = &mut p.kind {
            *content = if content.is_none() { Some("added".into()) } else { None };
        }
    }
    assert_eq!(
        serde_json::to_string(&c.encode()).unwrap(),
        r#"{"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"added"},{"type":"tool_result","tool_use_id":"t2","z":1}]}]}"#
    );
}

#[test]
fn not_a_conversation_is_an_error_not_a_panic() {
    for (f, s) in [
        (Format::Anthropic, "[]"),
        (Format::Anthropic, r#"{"messages":{}}"#),
        (Format::OpenAiChat, r#"{"messages":[1]}"#),
        (Format::OpenAiResponses, r#"{"input":3}"#),
        (Format::Anthropic, "not json"),
    ] {
        assert!(Conversation::decode_bytes(f, s.as_bytes()).is_err(), "{s}");
    }
}

// ---- property tests ----

fn arb_json() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        any::<i64>().prop_map(Value::from),
        "-?[0-9]{1,3}(\\.[0-9]{1,4})?([eE][+-]?[0-9]{1,2})?".prop_map(|s| serde_json::from_str::<Value>(&s).unwrap_or(Value::Null)),
        "\\PC{0,12}".prop_map(Value::String),
    ];
    leaf.prop_recursive(4, 48, 6, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..5).prop_map(Value::Array),
            prop::collection::vec(("[a-z_]{1,8}", inner), 0..5).prop_map(|kv| Value::Object(kv.into_iter().collect::<Map<_, _>>())),
        ]
    })
}

/// An object with the given fields, plus random extra keys at random places. The seed also drops known fields (absent)
/// and turns some into null or a value of the wrong type, the cases an adapter must not fill in with a default.
fn with_extras(fields: Vec<(&'static str, Value)>, extras: Vec<(String, Value)>, seed: usize) -> Value {
    let mut all: Vec<(String, Value)> = Vec::new();
    for (i, (k, v)) in fields.into_iter().enumerate() {
        let structural = matches!(k, "type" | "messages" | "model");
        match (seed.rotate_right(8 + 3 * i as u32)) & 15 {
            0 | 1 if !structural => continue,                         // absent
            2 if !structural => all.push((k.into(), Value::Null)),    // null
            3 if !structural => all.push((k.into(), Value::from(7))), // the wrong type
            _ => all.push((k.into(), v)),
        }
    }
    for (i, (k, v)) in extras.into_iter().enumerate() {
        let k = format!("x_{k}");
        if all.iter().any(|(e, _)| *e == k) {
            continue;
        }
        let at = (seed + i * 7) % (all.len() + 1);
        all.insert(at, (k, v));
    }
    Value::Object(all.into_iter().collect())
}

fn extras() -> impl Strategy<Value = Vec<(String, Value)>> {
    prop::collection::vec(("[a-z]{1,6}", arb_json()), 0..3)
}

fn anthropic_block() -> impl Strategy<Value = Value> {
    prop_oneof![
        ("\\PC{0,20}", extras(), any::<usize>()).prop_map(|(t, x, s)| with_extras(vec![("type", "text".into()), ("text", t.into())], x, s)),
        ("[a-z0-9_]{1,10}", "[A-Za-z]{1,8}", arb_json(), extras(), any::<usize>()).prop_map(|(id, n, i, x, s)| with_extras(
            vec![("type", "tool_use".into()), ("id", id.into()), ("name", n.into()), ("input", i)],
            x,
            s
        )),
        ("[a-z0-9_]{1,10}", arb_json(), extras(), any::<usize>()).prop_map(|(id, c, x, s)| with_extras(
            vec![("type", "tool_result".into()), ("tool_use_id", id.into()), ("content", c)],
            x,
            s
        )),
        ("\\PC{0,20}", "[A-Za-z0-9+/=]{0,30}", extras(), any::<usize>()).prop_map(|(t, sig, x, s)| with_extras(
            vec![("type", "thinking".into()), ("thinking", t.into()), ("signature", sig.into())],
            x,
            s
        )),
        arb_json(),
    ]
}

fn anthropic_request() -> impl Strategy<Value = Value> {
    let content = prop_oneof!["\\PC{0,20}".prop_map(Value::String), prop::collection::vec(anthropic_block(), 0..4).prop_map(Value::Array)];
    let msg = (prop_oneof![Just("user"), Just("assistant")], content.clone(), extras(), any::<usize>())
        .prop_map(|(r, c, x, s)| with_extras(vec![("role", r.into()), ("content", c)], x, s));
    (prop::collection::vec(msg, 0..5), prop::option::of(content), extras(), any::<usize>()).prop_map(|(m, sys, x, s)| {
        let mut f = vec![("model", Value::from("m")), ("messages", Value::Array(m))];
        if let Some(sys) = sys {
            f.push(("system", sys));
        }
        with_extras(f, x, s)
    })
}

fn responses_request() -> impl Strategy<Value = Value> {
    let part = prop_oneof![
        ("\\PC{0,20}", extras(), any::<usize>()).prop_map(|(t, x, s)| with_extras(vec![("type", "input_text".into()), ("text", t.into())], x, s)),
        arb_json()
    ];
    let item = prop_oneof![
        (
            prop_oneof![Just("user"), Just("assistant"), Just("developer")],
            prop_oneof!["\\PC{0,10}".prop_map(Value::String), prop::collection::vec(part, 0..3).prop_map(Value::Array)],
            extras(),
            any::<usize>()
        )
            .prop_map(|(r, c, x, s)| with_extras(vec![("type", "message".into()), ("role", r.into()), ("content", c)], x, s)),
        ("[a-z0-9_]{1,8}", "[a-z]{1,8}", "\\PC{0,20}", extras(), any::<usize>()).prop_map(|(id, n, a, x, s)| with_extras(
            vec![("type", "function_call".into()), ("name", n.into()), ("arguments", a.into()), ("call_id", id.into())],
            x,
            s
        )),
        ("[a-z0-9_]{1,8}", arb_json(), extras(), any::<usize>()).prop_map(|(id, o, x, s)| with_extras(
            vec![("type", "function_call_output".into()), ("call_id", id.into()), ("output", o)],
            x,
            s
        )),
        (extras(), any::<usize>()).prop_map(|(x, s)| with_extras(vec![("type", "reasoning".into()), ("encrypted_content", "gAAA".into())], x, s)),
    ];
    let input = prop_oneof!["\\PC{0,20}".prop_map(Value::String), prop::collection::vec(item, 0..5).prop_map(Value::Array)];
    (input, prop::option::of("\\PC{0,20}"), extras(), any::<usize>()).prop_map(|(i, ins, x, s)| {
        let mut f = vec![("model", Value::from("m")), ("input", i)];
        if let Some(ins) = ins {
            f.insert(0, ("instructions", ins.into()));
        }
        with_extras(f, x, s)
    })
}

fn chat_request() -> impl Strategy<Value = Value> {
    let call = ("[a-z0-9_]{1,8}", "[a-z]{1,8}", "\\PC{0,20}", extras(), any::<usize>()).prop_map(|(id, n, a, x, s)| {
        with_extras(vec![("id", id.into()), ("type", "function".into()), ("function", serde_json::json!({"name": n, "arguments": a}))], x, s)
    });
    let part = prop_oneof![("\\PC{0,20}").prop_map(|t| serde_json::json!({"type": "text", "text": t})), arb_json()];
    let content = prop_oneof![Just(Value::Null), "\\PC{0,20}".prop_map(Value::String), prop::collection::vec(part, 0..3).prop_map(Value::Array)];
    let msg = prop_oneof![
        (prop_oneof![Just("system"), Just("user"), Just("assistant")], content.clone(), extras(), any::<usize>()).prop_map(|(r, c, x, s)| with_extras(
            vec![("role", r.into()), ("content", c)],
            x,
            s
        )),
        (content.clone(), prop::collection::vec(call, 0..3), extras(), any::<usize>()).prop_map(|(c, calls, x, s)| with_extras(
            vec![("role", "assistant".into()), ("content", c), ("tool_calls", Value::Array(calls))],
            x,
            s
        )),
        ("[a-z0-9_]{1,8}", content, extras(), any::<usize>()).prop_map(|(id, c, x, s)| with_extras(
            vec![("role", "tool".into()), ("tool_call_id", id.into()), ("content", c)],
            x,
            s
        )),
    ];
    (prop::collection::vec(msg, 0..6), extras(), any::<usize>())
        .prop_map(|(m, x, s)| with_extras(vec![("model", "m".into()), ("messages", Value::Array(m))], x, s))
}

/// True if it decoded (and then round-tripped exactly).
fn exact(format: Format, v: &Value) -> Result<bool, TestCaseError> {
    let compact = serde_json::to_string(v).unwrap();
    // not a conversation (Err): the proxy passes it through untouched
    if let Ok(c) = Conversation::decode_bytes(format, compact.as_bytes()) {
        let out = serde_json::to_string(&c.encode()).unwrap();
        prop_assert_eq!(out, compact);
        return Ok(true);
    }
    Ok(false)
}

/// The generators still mostly make conversations the adapters decode, so the property tests test round trips and
/// not only refusals.
#[test]
fn generators_mostly_decode() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    let mut runner = TestRunner::deterministic();
    let mut rate = |format: Format, s: &dyn Fn(&mut TestRunner) -> Value| {
        let ok = (0..500).filter(|_| Conversation::decode(format, &s(&mut runner)).is_ok()).count();
        assert!(ok > 200, "{format:?}: only {ok} of 500 decoded");
    };
    rate(Format::Anthropic, &|r| anthropic_request().new_tree(r).unwrap().current());
    rate(Format::OpenAiResponses, &|r| responses_request().new_tree(r).unwrap().current());
    rate(Format::OpenAiChat, &|r| chat_request().new_tree(r).unwrap().current());
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2000, .. ProptestConfig::default() })]

    #[test]
    fn anthropic_round_trips(v in anthropic_request()) {
        // with fields dropped, nulled or of the wrong type, a request either decodes and round-trips exactly or is refused
        exact(Format::Anthropic, &v)?;
    }

    #[test]
    fn responses_round_trips(v in responses_request()) {
        // with fields dropped, nulled or of the wrong type, a request either decodes and round-trips exactly or is refused
        exact(Format::OpenAiResponses, &v)?;
    }

    #[test]
    fn chat_round_trips(v in chat_request()) {
        // with fields dropped, nulled or of the wrong type, a request either decodes and round-trips exactly or is refused
        exact(Format::OpenAiChat, &v)?;
    }

    /// Anything at all: an error, or an exact round trip. Never a panic, never a change.
    #[test]
    fn any_json_is_exact_or_refused(v in arb_json(), msgs in prop::collection::vec(arb_json(), 0..4)) {
        let wrapped = serde_json::json!({ "messages": msgs.clone(), "input": msgs, "system": v.clone(), "instructions": v.clone() });
        for f in [Format::Anthropic, Format::OpenAiResponses, Format::OpenAiChat] {
            exact(f, &v)?;
            exact(f, &wrapped)?;
        }
    }
}
