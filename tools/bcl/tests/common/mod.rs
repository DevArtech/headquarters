//! Synthetic conversations shaped like G.A.R.T.H.'s traffic (no real content): Claude Code turns with thinking and
//! signatures, tool calls and results of realistic sizes, now and then a screenshot, and the cache_control marker
//! on the newest block; the same shapes for Responses and Chat.
#![allow(dead_code)]

use serde_json::{json, Value};

/// xorshift64*: deterministic, no dependency.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545F4914F6CDD1D)
    }
    pub fn range(&mut self, a: usize, b: usize) -> usize {
        a + (self.next() % (b - a + 1) as u64) as usize
    }
    pub fn chance(&mut self, p: f64) -> bool {
        (self.next() % 1_000_000) as f64 / 1e6 < p
    }
}

const WORDS: [&str; 24] = [
    "printer",
    "nozzle",
    "status",
    "ok",
    "error",
    "path",
    "/home/op/x",
    "{\"id\":",
    "42,",
    "temp",
    "220",
    "bed",
    "file",
    "line",
    "fn",
    "return",
    "let",
    "value",
    "=>",
    "true",
    "false",
    "null",
    "task",
    "done",
];

/// About `n` bytes of log-like text, in lines of 40 to 120 characters.
pub fn text(rng: &mut Rng, n: usize) -> String {
    let mut s = String::with_capacity(n + 128);
    let mut line = 0;
    let target_line = rng.range(40, 120);
    while s.len() < n {
        let w = WORDS[rng.range(0, WORDS.len() - 1)];
        s.push_str(w);
        line += w.len();
        if line > target_line {
            s.push('\n');
            line = 0;
        } else {
            s.push(' ');
        }
    }
    s.truncate(n);
    s
}

/// A tool result's size as seen in a long session: mostly small, some medium, a few very large.
pub fn result_bytes(rng: &mut Rng) -> usize {
    let r = rng.range(0, 99);
    match r {
        0..=59 => rng.range(100, 1200),
        60..=89 => rng.range(1500, 6000),
        90..=98 => rng.range(6000, 20000),
        _ => rng.range(20000, 50000),
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Fmt {
    Anthropic,
    Responses,
    Chat,
}

/// A growing conversation in one wire format.
pub struct Synth {
    pub fmt: Fmt,
    pub rng: Rng,
    pub items: Vec<Value>,
    pub calls: usize,
    pub image_chance: f64,
    /// requests made so far: the billing line changes with each, as Claude Code's does
    pub n: usize,
}

impl Synth {
    pub fn new(fmt: Fmt, seed: u64) -> Synth {
        let mut s = Synth { fmt, rng: Rng(seed | 1), items: vec![], calls: 0, image_chance: 0.0, n: 0 };
        let first = "Please look after the printer today.".to_string();
        s.items.push(match fmt {
            Fmt::Anthropic => json!({ "role": "user", "content": [{ "type": "text", "text": first }] }),
            Fmt::Responses => json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": first }] }),
            Fmt::Chat => json!({ "role": "user", "content": first }),
        });
        s
    }

    /// One exchange: the model thinks, says a little and calls a tool; the tool answers with `bytes` of output.
    pub fn exchange_with(&mut self, bytes: usize, image: bool) -> String {
        self.calls += 1;
        let id = match self.fmt {
            Fmt::Anthropic => format!("toolu_{:024}", self.calls),
            _ => format!("call_{:020}", self.calls),
        };
        let think_len = self.rng.range(100, 900);
        let say_len = self.rng.range(20, 300);
        let thinking = text(&mut self.rng, think_len);
        let say = text(&mut self.rng, say_len);
        let out = text(&mut self.rng, bytes);
        let input = json!({ "command": format!("printer status --n {}", self.calls) });
        match self.fmt {
            Fmt::Anthropic => {
                self.items.push(json!({ "role": "assistant", "content": [
                    { "type": "thinking", "thinking": thinking, "signature": format!("EqQBCkYIBxgCKkB{}sig", self.calls) },
                    { "type": "text", "text": say },
                    { "type": "tool_use", "id": id, "name": "Bash", "input": input }
                ]}));
                let content = if image {
                    json!([{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo".repeat(12_000) } }, { "type": "text", "text": out }])
                } else if self.calls.is_multiple_of(3) {
                    json!([{ "type": "text", "text": out }])
                } else {
                    Value::String(out)
                };
                self.items.push(json!({ "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] }));
            }
            Fmt::Responses => {
                self.items.push(
                    json!({ "type": "reasoning", "id": format!("rs_{}", self.calls), "summary": [], "encrypted_content": format!("gAAAA{}", thinking.len()) }),
                );
                self.items.push(json!({ "type": "function_call", "name": "shell", "arguments": input.to_string(), "call_id": id }));
                self.items.push(json!({ "type": "function_call_output", "call_id": id, "output": out }));
            }
            Fmt::Chat => {
                self.items.push(json!({ "role": "assistant", "content": say, "tool_calls": [{ "id": id, "type": "function", "function": { "name": "shell", "arguments": input.to_string() } }] }));
                self.items.push(json!({ "role": "tool", "tool_call_id": id, "content": out }));
            }
        }
        id
    }

    /// An exchange of realistic size.
    pub fn exchange(&mut self) -> String {
        let b = result_bytes(&mut self.rng);
        let img = self.image_chance > 0.0 && self.rng.chance(self.image_chance);
        self.exchange_with(b, img)
    }

    /// The operator says something (a user turn of its own).
    pub fn user_says(&mut self, s: &str) {
        self.items.push(match self.fmt {
            Fmt::Anthropic => json!({ "role": "user", "content": [{ "type": "text", "text": s }] }),
            Fmt::Responses => json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": s }] }),
            Fmt::Chat => json!({ "role": "user", "content": s }),
        });
    }

    /// The request as the harness would send it now.
    pub fn body(&mut self) -> Value {
        self.n += 1;
        match self.fmt {
            Fmt::Anthropic => {
                let mut msgs = self.items.clone();
                // Claude Code marks the newest block for caching
                if let Some(Value::Array(blocks)) = msgs.last_mut().and_then(|m| m.get_mut("content")) {
                    if let Some(Value::Object(b)) = blocks.last_mut() {
                        b.insert("cache_control".into(), json!({ "type": "ephemeral" }));
                    }
                }
                json!({
                    "model": "claude-x",
                    "messages": msgs,
                    "system": [
                        { "type": "text", "text": format!("x-anthropic-billing-header: cc_version=2; cch={};", self.n) },
                        { "type": "text", "text": "You are G.A.R.T.H.", "cache_control": { "type": "ephemeral" } }
                    ],
                    "tools": [{ "name": "Bash", "description": "run a command", "input_schema": { "type": "object", "properties": { "command": { "type": "string" } } } }],
                    "metadata": { "user_id": "u" },
                    "max_tokens": 32000,
                    "thinking": { "type": "enabled", "budget_tokens": 31999 },
                    "stream": true
                })
            }
            Fmt::Responses => {
                json!({ "model": "gpt-x", "instructions": "You are G.A.R.T.H.", "input": self.items, "tools": [{ "type": "function", "name": "shell" }], "stream": true, "store": false })
            }
            Fmt::Chat => {
                let mut msgs = vec![json!({ "role": "system", "content": "You are G.A.R.T.H." })];
                msgs.extend(self.items.iter().cloned());
                json!({ "model": "q", "messages": msgs, "stream": true })
            }
        }
    }

    pub fn bytes(&mut self) -> Vec<u8> {
        serde_json::to_vec(&self.body()).unwrap()
    }
}

/// The list of turns of a request body, in any of the three formats.
pub fn turns(fmt: Fmt, v: &Value) -> &Vec<Value> {
    match fmt {
        Fmt::Responses => v["input"].as_array().unwrap(),
        _ => v["messages"].as_array().unwrap(),
    }
}

/// A stand-in for the local model, for tests and measurements: what it writes for a chunk is deterministic, from
/// the chunk's brief: each operator line (a user turn's own words, not tool output), then the model's first line, in
/// the summary's four headings, under the 350 words the real prompt asks for.
pub fn fake_summary(brief: &str) -> String {
    let mut said: Vec<String> = Vec::new();
    let mut model: Option<String> = None;
    let mut side = "";
    for line in brief.lines() {
        if let Some(h) = line.strip_prefix("--- turn ") {
            side = if h.contains("(user)") { "user" } else { "model" };
            continue;
        }
        if line.starts_with("[result]") || line.starts_with("[called") || line.trim().is_empty() {
            continue;
        }
        if side == "user" && said.len() < 12 {
            said.push(line.chars().take(200).collect());
        } else if side == "model" && model.is_none() {
            model = Some(line.chars().take(200).collect());
        }
    }
    let mut s = String::from("Decisions:\n");
    if let Some(m) = model {
        s.push_str(&format!("- {m}\n"));
    }
    s.push_str("Open promises and next steps:\n- keep watching the printer\nFacts (names, numbers, ids, paths, URLs, exactly as written):\n");
    for x in said {
        s.push_str(&format!("- {x}\n"));
    }
    s.push_str("Files and tasks touched:\n- none of note\n");
    s
}

thread_local! {
    static MODELS: std::cell::RefCell<Vec<(usize, tokio::sync::mpsc::UnboundedReceiver<bcl::fold::Job>)>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Give a folder a summariser that the test writes for (see `pump`): it looks like HQ's handover to the engine.
pub fn attach_model(f: &bcl::fold::Folder) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    f.summaries.set_sender(tx);
    f.summaries.set_target(Some(bcl::fold::Target::parse(&json!({ "url": "http://127.0.0.1:9/v1/chat/completions", "model": "fake" })).unwrap()));
    let key = f as *const _ as usize;
    MODELS.with(|m| {
        let mut m = m.borrow_mut();
        m.retain(|(k, _)| *k != key); // a folder dropped earlier at the same address
        m.push((key, rx));
    });
}

/// Write every summary a folder with `attach_model` has asked for, at once.
pub fn pump(f: &bcl::fold::Folder) -> usize {
    MODELS.with(|m| {
        let mut m = m.borrow_mut();
        let Some((_, rx)) = m.iter_mut().find(|(k, _)| *k == f as *const _ as usize) else { return 0 };
        let mut n = 0;
        while let Ok(job) = rx.try_recv() {
            f.summaries.put(job.key, Some(fake_summary(&job.prompt)));
            n += 1;
        }
        n
    })
}

/// A temp folder of its own for a test's fold store.
pub fn tmp_db(name: &str) -> std::path::PathBuf {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let d = std::env::temp_dir().join(format!("bcl-test-{name}-{}-{t}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d.join("folds.db")
}
