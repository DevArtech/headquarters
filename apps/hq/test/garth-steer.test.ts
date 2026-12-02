// The operator's message going into a turn under way: the brain's half, against a stand-in for Claude Code that behaves as the real one was seen to.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ClaudeCodeBrain } from "../src/garth-cc.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garth-steer-"));
const bin = path.join(dir, "claude");
fs.writeFileSync(
  bin,
  `#!${process.execPath}
const readline = require("node:readline");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const replay = (t) => out({ type: "user", isReplay: true, message: { role: "user", content: t } });
const said = (t) => out({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const end = () => out({ type: "result", subtype: "success" });
let mode, n = 0;
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.type === "control_request") {
    // an interrupt: the real binary cancels the run, tool included, and it ends in error_during_execution (seen 2026-12-02)
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id } });
    if (mode === "tool") return (said("cut"), out({ type: "result", subtype: "error_during_execution", is_error: true }));
    return;
  }
  const t = m.message.content;
  if (++n === 1) {
    mode = t;
    out({ type: "system", subtype: "init", session_id: "s" });
    replay(t);
    if (mode === "between") return setTimeout(() => said("first"), 100);
    if (mode === "plain") return (said("only"), end());
    if (mode === "tool") return said("working"); // a tool call that runs until something cuts it
    return setTimeout(() => (said("first"), end()), 200); // after, never, late
  }
  if (mode === "between") return setTimeout(() => (replay(t), said("second"), end()), 150);
  if (mode === "tool") return setTimeout(() => (out({ type: "system", subtype: "init", session_id: "s" }), replay(t), said("second"), end()), 40);
  if (mode === "after") return setTimeout(() => (out({ type: "system", subtype: "init", session_id: "s" }), replay(t), said("second"), end()), 300);
  if (mode === "error") return setTimeout(() => out({ type: "result", is_error: true, result: "boom" }), 50);
});
`,
  { mode: 0o755 },
);
process.env.GARTH_CLAUDE_BIN = bin;

const brains: ClaudeCodeBrain[] = [];
after(() => {
  for (const b of brains) b.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

function brain() {
  const b = new ClaudeCodeBrain({ cwd: dir, systemPrompt: "", onSession() {}, mcpBridge: "x", hqApi: "x", hqToken: "x", channelId: "c", steerWaitMs: 500 });
  brains.push(b);
  return b;
}

const tick = () => new Promise((r) => setTimeout(r, 30));

function run(b: ClaudeCodeBrain, mode: string) {
  const said: string[] = [];
  const sink = { delta() {}, message: (t: string) => void said.push(t), activity() {}, alive() {} };
  return { said, done: b.turn(mode, sink) };
}

test("a run the brain starts by itself, as when a background job ends, reaches the channel rather than nowhere", async () => {
  const said: string[] = [];
  let ended = 0;
  const b = new ClaudeCodeBrain({ cwd: dir, systemPrompt: "", onSession() {}, mcpBridge: "x", hqApi: "x", hqToken: "x", channelId: "c", unprompted: { delta() {}, message: (t) => void said.push(t), activity() {}, alive() {}, end: () => void ended++ } });
  brains.push(b);
  const t = run(b, "plain");
  await t.done;
  assert.deepEqual(said, [], "a turn's words stay the turn's");
  const onLine = (b as unknown as { onLine(l: string): void }).onLine.bind(b);
  onLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "The job finished." }] } }));
  onLine(JSON.stringify({ type: "result", subtype: "success" }));
  assert.deepEqual(said, ["The job finished."]);
  assert.equal(ended, 1);
});

test("no turn, nothing to steer: it says so, and the message queues", () => {
  assert.equal(brain().steer("hello"), false);
});

test("taken up between tools: one run, one turn", async () => {
  const b = brain();
  const t = run(b, "between");
  await tick();
  assert.equal(b.steer("change course"), true);
  await t.done;
  assert.deepEqual(t.said, ["first", "second"]);
});

test("the run ends before taking it up: the turn stays open for the run that answers it", async () => {
  const b = brain();
  const t = run(b, "after");
  await tick();
  b.steer("change course");
  await t.done;
  assert.deepEqual(t.said, ["first", "second"], "the answer belongs to this turn, not to nobody");
});

test("the steer never comes back: the turn still ends", async () => {
  const b = brain();
  const t = run(b, "never");
  await tick();
  b.steer("change course");
  const began = Date.now();
  await t.done;
  assert.ok(Date.now() - began >= 500, "it waited");
  assert.deepEqual(t.said, ["first"]);
});

test("once the turn is over, the next is steerable afresh and nothing is left owing", async () => {
  const b = brain();
  const t = run(b, "plain");
  await t.done;
  assert.equal(b.steer("too late"), false);
  const again = run(b, "x");
  void again.done.catch(() => {});
  b.abort("done with it");
});

test("a run that fails doesn't wait for the steer", async () => {
  const b = brain();
  const t = run(b, "error");
  await tick();
  b.steer("change course");
  await assert.rejects(t.done, /boom/);
});

test("a steer cuts a tool call that is still running: the answer comes at once, in the same turn, and the cut is no failure", async () => {
  const b = brain();
  const t = run(b, "tool");
  await tick();
  const began = Date.now();
  assert.equal(b.steer("change course"), true);
  await t.done;
  assert.deepEqual(t.said, ["working", "cut", "second"]);
  assert.ok(Date.now() - began < 400, "it didn't wait out a steer window");
});

test("GARTH_STEER_INTERRUPT=off: no interrupt is sent, as before", async () => {
  process.env.GARTH_STEER_INTERRUPT = "off";
  try {
    const b = brain();
    const t = run(b, "tool");
    await tick();
    b.steer("change course");
    await t.done;
    assert.deepEqual(t.said, ["working", "second"]);
  } finally {
    delete process.env.GARTH_STEER_INTERRUPT;
  }
});

test("a real error_during_execution with no interrupt behind it still fails the turn", async () => {
  const b = brain();
  const t = run(b, "between");
  await tick();
  (b as unknown as { onLine(l: string): void }).onLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "it broke" }));
  await assert.rejects(t.done, /it broke/);
});
