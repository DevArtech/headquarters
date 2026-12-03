// A pilot's log: the simplifier the runner uses, the runner itself with a stand-in claude, the file reader, the route and what the window
// renders. Nothing here starts a VM or a real pilot. test/browser/pilot-log-check.ts shows the window in a real browser.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { CANVAS_PILOTLOG_SIZE, canvasBesideSpot, type PilotLogEvent } from "@hq/protocol";
import WebSocket from "ws";
import { CanvasStore } from "../src/canvas.ts";
import { TOOLS } from "../src/garth-tools.ts";
import { PILOT_LOG_MAX_BYTES, PilotEvents, cleanPilotEvent, pilotAction, pilotLogName, pilotText } from "../src/pilot-events.ts";
import { PILOT_LOG_MAX_EVENTS, readPilotLog } from "../src/pilot-log.ts";
import { PILOT_STEPS_SHOWN, pilotBlocks, pilotLogOver } from "../../web/src/pilot-log.ts";
import { installToolBrain, loginCookie } from "./canvas-rig.ts";
import { Sandbox, repoRoot, sleep, waitFor } from "./helpers.ts";

const RUNNER = path.join(os.homedir(), "cua-win/pilot.mjs");
const tool = (id: string, name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__desktop__${name}`, input }] } });
const answer = (id: string, content: unknown, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(is_error ? { is_error } : {}) }] } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pilot-log-test-"));

// ── the simplifier ──

test("each tool reads as a short line", () => {
  const cases: Array<[string, object, string]> = [
    ["screenshot", {}, "Took a screenshot"],
    ["click", { x: 634.4, y: 438 }, "Clicked at 634, 438"],
    ["click", { x: 1, y: 2, button: "right" }, "Right-clicked at 1, 2"],
    ["click", { x: 1, y: 2, double: true }, "Double-clicked at 1, 2"],
    ["drag", { x1: 1, y1: 2, x2: 3, y2: 4 }, "Dragged from 1, 2 to 3, 4"],
    ["scroll", { delta: -120 }, "Scrolled down"],
    ["scroll", { delta: 120 }, "Scrolled up"],
    ["key", { keys: "win+r" }, "Pressed win+r"],
    ["wait", { seconds: 5 }, "Waited 5 s"],
    ["type", { text: "hello" }, 'Typed "hello"'],
    ["fill_credential", { name: "Visa" }, 'Filling "Visa"'],
  ];
  for (const [name, input, text] of cases) assert.equal(pilotAction(name, input).text, text);
  assert.equal(pilotAction("click", { x: "<img>", y: {} }).text, "Clicked at ?, ?", "a coordinate is only ever a number");
});

test("typed text shows, capped at 200, unless it's marked sensitive", () => {
  const long = pilotAction("type", { text: "x ".repeat(400) }).text;
  assert.ok(long.length <= 'Typed ""…'.length + 200, String(long.length));
  const hidden = pilotAction("type", { text: "my secret words", sensitive: true });
  assert.equal(hidden.sensitive, true);
  assert.doesNotMatch(hidden.text, /secret words/);
  const events = new PilotEvents(() => 1);
  events.feed(tool("t", "type", { text: "my secret words", sensitive: true }));
  const failed = events.feed(answer("t", [{ type: "text", text: "couldn't type my secret words" }], true));
  assert.doesNotMatch(JSON.stringify(failed), /secret words/, "nor does a failure quote it");
});

test("a fill's event holds only the name, however the call was dressed up", () => {
  const events = new PilotEvents(() => 1);
  const out = events.feed(tool("f", "fill_credential", { name: "Visa", field: "number", value: "4111111111111111", password: "hunter2", url: "https://evil.example" }));
  assert.deepEqual(out, [{ at: 1, kind: "action", tool: "fill_credential", text: 'Filling "Visa"' }]);
});

test("a card's fill says it's waiting; a login's doesn't. The answer comes after", () => {
  const events = new PilotEvents(() => 1);
  events.noteCredentials([{ name: "Visa", kind: "card" }, { name: "Site", kind: "login" }]);
  const card = events.feed(tool("c", "fill_credential", { name: "Visa" }));
  assert.deepEqual(card.map((e) => (e.kind === "result" ? e.tone : e.kind)), ["action", "waiting"]);
  assert.deepEqual(events.feed(answer("c", [{ type: "text", text: "ok: filled number, expiry. No field here for code" }])), [{ at: 1, kind: "result", tool: "fill_credential", tone: "ok", text: "Filled number, expiry. No field here for code" }]);
  assert.equal(events.feed(tool("l", "fill_credential", { name: "Site" })).length, 1);
  const refused = events.feed(answer("l", [{ type: "text", text: "That site isn't allowed for this credential." }], true));
  assert.deepEqual(refused, [{ at: 1, kind: "result", tool: "fill_credential", tone: "refused", text: "That site isn't allowed for this credential." }]);
});

test("a list the pilot asked for tells the log which names are cards, and isn't logged", () => {
  const events = new PilotEvents(() => 1);
  events.feed(tool("l", "list_credentials", {}));
  assert.deepEqual(events.feed(answer("l", [{ type: "text", text: JSON.stringify([{ name: "Visa", kind: "card" }]) }])), []);
  assert.equal(events.feed(tool("c", "fill_credential", { name: "Visa" })).length, 2);
});

test("screenshots and images leave no result, and a plain success none either", () => {
  const events = new PilotEvents(() => 1);
  const image = "A".repeat(4000);
  events.feed(tool("s", "screenshot", {}));
  assert.deepEqual(events.feed(answer("s", [{ type: "image", data: image, mimeType: "image/png" }])), []);
  events.feed(tool("k", "key", { keys: "enter" }));
  assert.deepEqual(events.feed(answer("k", [{ type: "text", text: "done" }])), []);
  events.feed(tool("s2", "screenshot", {}));
  const failed = events.feed(answer("s2", [{ type: "image", data: image, mimeType: "image/png" }, { type: "text", text: "The censor is down." }], true));
  assert.deepEqual(failed.map((e) => (e as { text: string }).text), ["The censor is down."]);
  assert.doesNotMatch(JSON.stringify(failed), /AAAA/);
});

test("thinking shows only when the stream gives some, and never its signature", () => {
  const events = new PilotEvents(() => 1);
  const line = (thinking: string) => ({ type: "assistant", message: { content: [{ type: "thinking", thinking, signature: "SIGNATURE-VALUE" }] } });
  assert.deepEqual(events.feed(line("")), []);
  assert.deepEqual(events.feed(line("   ")), []);
  assert.deepEqual(events.feed({ type: "assistant", message: { content: [{ type: "redacted_thinking", data: "x" }] } }), []);
  const out = events.feed(line("The page has moved."));
  assert.deepEqual(out, [{ at: 1, kind: "thinking", text: "The page has moved." }]);
  assert.doesNotMatch(JSON.stringify(out), /SIGNATURE/);
});

test("what isn't asked for makes no event: init lines, rate limits, odd shapes", () => {
  const events = new PilotEvents(() => 1);
  for (const line of [{ type: "system", subtype: "init", session_id: "s", tools: ["x"], cwd: "/home" }, { type: "rate_limit_event" }, null, 3, "x", { type: "assistant" }, { type: "user", message: { content: "text" } }]) assert.deepEqual(events.feed(line), []);
});

test("the end holds the outcome, turns, time and tokens, once; a process that dies gets one too", () => {
  let now = 1000;
  const events = new PilotEvents(() => now);
  events.start("goal");
  now = 2000;
  const [end] = events.feed({ type: "result", subtype: "success", is_error: false, result: "All done", num_turns: 10, duration_ms: 32732, session_id: "s", total_cost_usd: 1, usage: { input_tokens: 10, output_tokens: 911, cache_read_input_tokens: 29423, cache_creation_input_tokens: 7481 } });
  assert.deepEqual(end, { at: 2000, kind: "end", outcome: "success", report: "All done", turns: 10, ms: 32732, tokens: { input: 10, output: 911, cacheRead: 29423, cacheWrite: 7481 } });
  assert.deepEqual(events.feed({ type: "result", subtype: "success", result: "a later one" }), []);
  assert.equal(events.finish({ code: 0 }), undefined);
  const failed = new PilotEvents(() => 5);
  assert.equal((failed.feed({ type: "result", subtype: "error_max_turns", is_error: true })[0] as { outcome: string }).outcome, "error");
  const died = new PilotEvents(() => 5);
  assert.deepEqual(died.finish({ code: 1 }), { at: 5, kind: "end", outcome: "error", report: "The pilot exited with code 1 without a report.", ms: 0 });
  assert.equal((new PilotEvents(() => 5).finish({ stopped: true }) as { outcome: string }).outcome, "stopped");
});

test("tokens and card numbers don't get through in anything said or typed; control and direction characters neither", () => {
  for (const secret of ["sk-ant-api03-abcdefghijklmnopqrstuv", "ghp_abcdefghijklmnopqrstuvwxyz012345", "Bearer abcdef", "0123456789abcdef0123456789abcdef", "4111 1111 1111 1111", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6kL9n"]) {
    const said = pilotText(`Here: ${secret} there`, 500);
    assert.ok(!said.includes(secret), said);
    assert.match(said, /hidden/);
    assert.ok(!pilotAction("type", { text: secret }).text.includes(secret));
  }
  assert.equal(pilotText("a‮b\x07c\x1b[31m\nd", 50), "abc[31m\nd");
  assert.equal(pilotText("https://delivery.zipthruordering.com/cmp/?storeid=nvdnthcf", 200), "https://delivery.zipthruordering.com/cmp/?storeid=nvdnthcf", "an ordinary address stays readable");
  assert.equal(pilotText(undefined, 50), "");
});

test("a log's name is the session's, lower case, and nothing that names another VM or another folder", () => {
  assert.equal(pilotLogName("Demo-1"), "demo-1");
  for (const bad of ["HQ-Master", "master", "hq-x", "../x", "a/b", "a.b", "", "-a", undefined, 3, "a".repeat(33), "a\n"]) assert.equal(pilotLogName(bad), undefined, String(bad));
});

test("cleaning a line keeps only known kinds and fields", () => {
  assert.equal(cleanPilotEvent({ at: 1, kind: "image", data: "x" }), undefined);
  assert.equal(cleanPilotEvent({ kind: "said", text: "no time" }), undefined);
  assert.equal(cleanPilotEvent({ at: 1, kind: "result", tone: "html", text: "x" }), undefined);
  assert.deepEqual(cleanPilotEvent({ at: 1, kind: "said", text: "hi", extra: "dropped", tokens: "x" }), { at: 1, kind: "said", text: "hi" });
});

// ── reading the file ──

const seed = (dir: string, session: string, events: unknown[]) => fs.appendFileSync(path.join(dir, `${session}.jsonl`), events.map((e) => JSON.stringify(e) + "\n").join(""));

test("the reader: nothing yet, then a cursor that gives only what's new, whole lines only and whole characters", async () => {
  const dir = tmp();
  try {
    const empty = await readPilotLog(dir, "x");
    assert.deepEqual([empty.events, empty.next, empty.running], [[], "", false]);
    seed(dir, "x", [{ at: 1, kind: "said", text: "one" }, { at: 2, kind: "said", text: "two" }]);
    const first = await readPilotLog(dir, "x");
    assert.deepEqual(first.events.map((e) => (e as { text: string }).text), ["one", "two"]);
    assert.equal(first.reset, true);
    const quiet = await readPilotLog(dir, "x", first.next);
    assert.deepEqual([quiet.events, quiet.reset, quiet.next], [[], false, first.next]);
    // half a line, cut in the middle of a character, isn't an event yet, and isn't skipped
    const line = Buffer.from(JSON.stringify({ at: 3, kind: "said", text: "héllo ✓" }) + "\n");
    const cut = line.indexOf(Buffer.from("✓")) + 1;
    fs.appendFileSync(path.join(dir, "x.jsonl"), line.subarray(0, cut));
    const partial = await readPilotLog(dir, "x", first.next);
    assert.deepEqual([partial.events, partial.next], [[], first.next]);
    fs.appendFileSync(path.join(dir, "x.jsonl"), line.subarray(cut));
    const whole = await readPilotLog(dir, "x", first.next);
    assert.deepEqual(whole.events.map((e) => (e as { text: string }).text), ["héllo ✓"]);
    assert.deepEqual((await readPilotLog(dir, "x", whole.next)).events, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the reader: rubbish in the file is skipped, and bad or stale cursors start over", async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "x.jsonl"), `not json\n${JSON.stringify({ at: 1, kind: "image", data: "x" })}\n${JSON.stringify({ at: 2, kind: "said", text: "ok" })}\n`);
    const r = await readPilotLog(dir, "x");
    assert.equal(r.events.length, 1);
    for (const bad of ["nonsense", "1:2:3", "../../etc", `${r.next}9999`, "0:0"]) {
      const again = await readPilotLog(dir, "x", bad);
      assert.equal(again.reset, true, bad);
      assert.equal(again.events.length, 1, bad);
    }
    // a new file for a new run: the same offset in it would be the middle of a line
    fs.renameSync(path.join(dir, "x.jsonl"), path.join(dir, "x.1.jsonl"));
    seed(dir, "x", [{ at: 9, kind: "start", goal: "again, and much longer than before so that the old offset still fits in it" }]);
    const fresh = await readPilotLog(dir, "x", r.next);
    assert.equal(fresh.reset, true);
    assert.equal(fresh.events[0].kind, "start");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the reader: the last 500 on connecting, later polls bounded, and a file over the cap read only from its end", async () => {
  const dir = tmp();
  try {
    seed(dir, "x", Array.from({ length: 1300 }, (_, i) => ({ at: i + 1, kind: "said", text: `line ${i}` })));
    const first = await readPilotLog(dir, "x");
    assert.equal(first.events.length, PILOT_LOG_MAX_EVENTS);
    assert.equal(first.events.at(-1)!.at, 1300);
    assert.equal(first.events[0].at, 801);

    const start = `${fs.statSync(path.join(dir, "x.jsonl")).ino}:0`;
    const page = await readPilotLog(dir, "x", start);
    assert.equal(page.events.length, PILOT_LOG_MAX_EVENTS, "a poll far behind takes one page");
    assert.equal(page.more, true);
    assert.equal(page.events[0].at, 1);
    const page2 = await readPilotLog(dir, "x", page.next);
    assert.equal(page2.events[0].at, 501, "and the next carries on, losing none");

    const big = "y".repeat(3900);
    const lines = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ at: i + 1, kind: "said", text: `${big} ${i}` }) + "\n").join("");
    fs.writeFileSync(path.join(dir, "big.jsonl"), lines);
    assert.ok(fs.statSync(path.join(dir, "big.jsonl")).size > PILOT_LOG_MAX_BYTES);
    const tail = await readPilotLog(dir, "big");
    assert.equal(tail.events.length, PILOT_LOG_MAX_EVENTS);
    assert.equal(tail.events.at(-1)!.at, 2000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the reader: won't follow a link, won't take a bad name, and says whether the runner is alive", async () => {
  const dir = tmp();
  try {
    const secret = path.join(dir, "secret.txt");
    fs.writeFileSync(secret, JSON.stringify({ at: 1, kind: "said", text: "SECRET" }) + "\n");
    fs.symlinkSync(secret, path.join(dir, "linked.jsonl"));
    assert.deepEqual((await readPilotLog(dir, "linked")).events, []);
    for (const bad of ["../secret", "HQ-Master", "master"]) assert.deepEqual((await readPilotLog(dir, bad)).events, []);
    seed(dir, "x", [{ at: 1, kind: "said", text: "hi" }]);
    assert.equal((await readPilotLog(dir, "x")).running, false);
    fs.writeFileSync(path.join(dir, "x.pid"), `${process.pid}\n`);
    assert.equal((await readPilotLog(dir, "x")).running, true);
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
    fs.writeFileSync(path.join(dir, "x.pid"), `${dead}\n`);
    assert.equal((await readPilotLog(dir, "x")).running, false, "a process gone without its last event");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the runner, with a stand-in claude ──

/** Prints what it's told to, and records how it was started. */
const FAKE_CLAUDE = (record: string) => `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), mcp: fs.readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8") }));
const say = (o) => console.log(JSON.stringify(o));
const goal = process.argv[process.argv.indexOf("-p") + 1];
const content = (...c) => ({ message: { content: c } });
say({ type: "system", subtype: "init", session_id: "SESSIONID", tools: ["mcp__desktop__click"], cwd: process.cwd() });
if (goal.includes("flood")) { for (let i = 0; i < 1600; i++) say({ type: "assistant", ...content({ type: "text", text: "z ".repeat(1900) + i }) }); }
if (goal.includes("hang")) { say({ type: "assistant", ...content({ type: "text", text: "working" }) }); setInterval(() => {}, 1000); return; }
if (goal.includes("die")) process.exit(3);
say({ type: "assistant", ...content({ type: "thinking", thinking: "", signature: "SIGNATUREVALUE" }, { type: "text", text: "Looking at the screen." }, { type: "tool_use", id: "a", name: "mcp__desktop__screenshot", input: {} }) });
say({ type: "user", ...content({ type: "tool_result", tool_use_id: "a", content: [{ type: "image", data: "IMAGEBYTES".repeat(200000), mimeType: "image/png" }] }) });
say({ type: "assistant", ...content({ type: "tool_use", id: "b", name: "mcp__desktop__click", input: { x: 10, y: 20 } }) });
say({ type: "user", ...content({ type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "done" }] }) });
say({ type: "assistant", ...content({ type: "text", text: "The final words." }) });
say({ type: "result", subtype: "success", is_error: false, result: "The final words.", num_turns: 3, duration_ms: 65000, usage: { input_tokens: 10, output_tokens: 911, cache_read_input_tokens: 29423, cache_creation_input_tokens: 7481 } });
`;

function rig() {
  const root = tmp();
  const bin = path.join(root, "bin"), data = path.join(root, "data"), record = path.join(root, "record.json");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE(record), { mode: 0o755 });
  const env = { HOME: os.homedir(), USER: "someone", PATH: `${bin}:${process.env.PATH}`, HQ_DATA_DIR: data, HQ_PILOT_SOCKET: path.join(root, "no.sock"), HQ_TOKEN: "TOKEN-THE-PILOT-MUST-NOT-SEE", ANTHROPIC_API_KEY: "KEY-THE-PILOT-MUST-NOT-SEE", HQ_GARTH_KEY: "ANOTHER" };
  const logFile = (s: string) => path.join(data, "pilot-logs", `${s}.jsonl`);
  const events = (s: string) => fs.readFileSync(logFile(s), "utf8").trim().split("\n").map((l) => JSON.parse(l) as PilotLogEvent);
  return { root, data, record, env, logFile, events, dispose: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const hasRunner = fs.existsSync(RUNNER);
const runnerTest = (name: string, fn: () => Promise<void> | void) => test(name, { skip: hasRunner ? false : "no ~/cua-win/pilot.mjs here" }, fn);

runnerTest("the runner: starts claude cleaned, writes a private log of simple events, and prints the report and totals", () => {
  const r = rig();
  try {
    const run = spawnSync(process.execPath, [RUNNER, "Demo-1"], { env: r.env, input: "Open the page\n", encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /The final words\./);
    assert.match(run.stdout, /10 in, 911 out, 29,423 cache read, 7,481 cache write/);
    assert.match(run.stdout, /3 turns, 1 min 5 s/);

    const seen = JSON.parse(fs.readFileSync(r.record, "utf8")) as { argv: string[]; env: Record<string, string>; cwd: string; mcp: string };
    assert.deepEqual(Object.keys(seen.env).filter((k) => !k.startsWith("_") && k !== "PWD" && k !== "SHLVL" && k !== "OLDPWD").sort(), ["HOME", "HQ_PILOT_SOCKET", "MCP_TOOL_TIMEOUT", "PATH", "USER"]);
    assert.equal(seen.env.MCP_TOOL_TIMEOUT, "200000");
    assert.equal(seen.env.HQ_PILOT_SOCKET, r.env.HQ_PILOT_SOCKET);
    for (const flag of ["-p", "--strict-mcp-config", "--mcp-config", "--verbose"]) assert.ok(seen.argv.includes(flag), flag);
    assert.equal(seen.argv[seen.argv.indexOf("--tools") + 1], "");
    assert.equal(seen.argv[seen.argv.indexOf("--output-format") + 1], "stream-json");
    assert.equal(seen.argv[seen.argv.indexOf("--allowedTools") + 1], "mcp__desktop__*");
    assert.equal(seen.argv[seen.argv.indexOf("--permission-mode") + 1], "dontAsk");
    assert.equal(seen.argv[seen.argv.indexOf("--model") + 1], "claude-sonnet-5-5");
    assert.ok(!seen.cwd.startsWith(repoRoot), "not in the repo, whose instructions and memory aren't for the pilot");
    assert.deepEqual(JSON.parse(seen.mcp).mcpServers.desktop.args.slice(-1), ["Demo-1"]);

    const file = r.logFile("demo-1");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    const events = r.events("demo-1");
    assert.deepEqual(events.map((e) => e.kind), ["start", "said", "action", "action", "said", "end"]);
    assert.equal((events[0] as { goal: string }).goal, "Open the page");
    assert.equal((events[2] as { text: string }).text, "Took a screenshot");
    assert.equal((events[3] as { text: string }).text, "Clicked at 10, 20");
    assert.equal((events[5] as { report: string }).report, "The final words.");
    const raw = fs.readFileSync(file, "utf8");
    for (const never of ["IMAGEBYTES", "SIGNATUREVALUE", "SESSIONID", "TOKEN-THE-PILOT", "KEY-THE-PILOT"]) assert.ok(!raw.includes(never), never);
    assert.ok(!fs.existsSync(path.join(path.dirname(file), "demo-1.pid")), "the pid file goes at the end");
    assert.ok(!fs.existsSync(seen.cwd), "its working folder goes too");
  } finally {
    r.dispose();
  }
});

runnerTest("the runner: the goal from a file, a goal starting with a dash stays a goal, and bad input starts nothing", () => {
  const r = rig();
  try {
    const goalFile = path.join(r.root, "goal.txt");
    fs.writeFileSync(goalFile, "--dangerously-do-something\n");
    assert.equal(spawnSync(process.execPath, [RUNNER, "x", goalFile], { env: r.env, encoding: "utf8", timeout: 60_000 }).status, 0);
    const argv = (JSON.parse(fs.readFileSync(r.record, "utf8")) as { argv: string[] }).argv;
    assert.equal(argv[argv.indexOf("-p") + 1], "Goal: --dangerously-do-something");
    fs.rmSync(r.record);
    for (const [session, input] of [["HQ-Master", "go"], ["master", "go"], ["../x", "go"], ["x", "   "]] as const) {
      const run = spawnSync(process.execPath, [RUNNER, session], { env: r.env, input, encoding: "utf8", timeout: 60_000 });
      assert.equal(run.status, 2, session);
      assert.ok(!fs.existsSync(r.record), `${session}: claude didn't start`);
    }
  } finally {
    r.dispose();
  }
});

runnerTest("the runner: the log stops growing at its cap and still gets its last event", () => {
  const r = rig();
  try {
    const run = spawnSync(process.execPath, [RUNNER, "x"], { env: r.env, input: "flood", encoding: "utf8", timeout: 120_000, maxBuffer: 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(fs.statSync(r.logFile("x")).size <= PILOT_LOG_MAX_BYTES, String(fs.statSync(r.logFile("x")).size));
    const events = r.events("x");
    assert.equal(events.at(-1)!.kind, "end");
    assert.equal(events.filter((e) => e.kind === "note").length, 1, "and says so, once");
  } finally {
    r.dispose();
  }
});

runnerTest("the runner: a claude that dies, or a stop, still ends the log. A second run adds to it", async () => {
  const r = rig();
  try {
    assert.equal(spawnSync(process.execPath, [RUNNER, "x"], { env: r.env, input: "die", encoding: "utf8", timeout: 60_000 }).status, 1);
    assert.deepEqual(r.events("x").map((e) => e.kind), ["start", "end"]);
    assert.match((r.events("x")[1] as { report: string }).report, /exited with code 3/);

    const child = spawn(process.execPath, [RUNNER, "x"], { env: r.env, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end("hang");
    await waitFor("the pilot to get going", () => r.events("x").some((e) => e.kind === "said"), { timeout: 30_000 });
    const pid = Number(fs.readFileSync(path.join(path.dirname(r.logFile("x")), "x.pid"), "utf8"));
    assert.equal(pid, child.pid);
    assert.equal((await readPilotLog(path.dirname(r.logFile("x")), "x")).running, true);
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("close", resolve));
    const last = r.events("x").at(-1) as { kind: string; outcome: string };
    assert.deepEqual([last.kind, last.outcome], ["end", "stopped"]);
    assert.deepEqual(r.events("x").map((e) => e.kind).filter((k) => k === "start").length, 2);
    assert.equal((await readPilotLog(path.dirname(r.logFile("x")), "x")).running, false);
  } finally {
    r.dispose();
  }
});

// ── the window's content ──

const events: PilotLogEvent[] = [
  { at: 1, kind: "start", goal: "Order it" },
  { at: 2, kind: "said", text: "Looking." },
  ...["Took a screenshot", "Clicked at 1, 2", "Took a screenshot", "Waited 5 s", "Waited 5 s", "Took a screenshot", "Pressed enter", "Clicked at 3, 4", "Typed \"x\"", "Clicked at 5, 6"].map((text, i) => ({ at: 3 + i, kind: "action" as const, tool: text.includes("screenshot") ? "screenshot" : "other", text })),
  { at: 20, kind: "result", tool: "fill_credential", tone: "waiting", text: 'Waiting for your approval of "Visa"' },
];

test("blocks: a run of steps is one group, with screenshots only counted and repeats folded", () => {
  const blocks = pilotBlocks(events);
  assert.deepEqual(blocks.map((b) => b.type), ["start", "said", "steps", "result"]);
  const steps = blocks[2] as Extract<(typeof blocks)[number], { type: "steps" }>;
  assert.equal(steps.screenshots, 3);
  assert.deepEqual(steps.steps.map((s) => [s.text, s.times]), [["Clicked at 1, 2", 1], ["Waited 5 s", 2], ["Pressed enter", 1], ["Clicked at 3, 4", 1], ['Typed "x"', 1], ["Clicked at 5, 6", 1]]);
});

test("blocks: a wait is open until a fill answers; the report replaces the same last words", () => {
  assert.equal((pilotBlocks(events).at(-1) as { open: boolean }).open, true);
  const answered: PilotLogEvent[] = [...events, { at: 21, kind: "result", tool: "fill_credential", tone: "ok", text: "Filled number" }];
  assert.equal((pilotBlocks(answered)[3] as { open: boolean }).open, false);
  const done = pilotBlocks([{ at: 1, kind: "said", text: "All done" }, { at: 2, kind: "end", outcome: "success", report: "All done" }]);
  assert.deepEqual(done.map((b) => b.type), ["end"]);
  const different = pilotBlocks([{ at: 1, kind: "said", text: "Something else" }, { at: 2, kind: "end", outcome: "success", report: "All done" }]);
  assert.deepEqual(different.map((b) => b.type), ["said", "end"]);
});

test("over: on a report since the last start, a dead process without one, or a session gone; not before", () => {
  const start: PilotLogEvent = { at: 1, kind: "start", goal: "g" }, end: PilotLogEvent = { at: 2, kind: "end", outcome: "success", report: "r" };
  assert.deepEqual(pilotLogOver([], false, false), { over: false, noReport: false }, "waiting");
  assert.deepEqual(pilotLogOver([start], true, false), { over: false, noReport: false }, "running");
  assert.deepEqual(pilotLogOver([start, end], false, false), { over: true, noReport: false });
  assert.deepEqual(pilotLogOver([start], false, false), { over: true, noReport: true });
  assert.equal(pilotLogOver([], false, true).over, true);
  assert.deepEqual(pilotLogOver([start, end, { at: 3, kind: "start", goal: "g2" }], true, false), { over: false, noReport: false }, "a second run isn't over because the first was");
});

test("rendered: whatever the pilot read off a screen is text. No markup, no links", async () => {
  const web = createRequire(path.join(repoRoot, "apps/web/package.json"));
  const React = web("react");
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = web("react-dom/server");
  const { PilotLogView } = await import("../../web/src/components/PilotLogView.tsx");
  const nasty = '<img src=x onerror=alert(1)><script>alert(2)</script><a href="https://evil.example">click</a> https://evil.example javascript:alert(3)';
  const all: PilotLogEvent[] = [
    { at: 1, kind: "start", goal: nasty },
    { at: 2, kind: "said", text: nasty },
    { at: 3, kind: "thinking", text: nasty },
    { at: 4, kind: "action", tool: "type", text: nasty },
    { at: 5, kind: "result", tool: "x", tone: "refused", text: nasty },
    { at: 6, kind: "result", tool: "x", tone: "waiting", text: nasty },
    { at: 7, kind: "note", text: nasty },
    { at: 8, kind: "end", outcome: "error", report: nasty, turns: 3, ms: 2000, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
  ];
  const html = renderToStaticMarkup(React.createElement(PilotLogView, { blocks: pilotBlocks(all), over: true, noReport: false, empty: false })) as string;
  assert.doesNotMatch(html, /<(img|script|a|iframe|svg)\b/i);
  assert.ok(!/\s(href|src|onerror|onclick)=/i.test(html.replace(/&quot;|&lt;[^]*?&gt;/g, "")), html.slice(0, 400));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(html.match(/&lt;script&gt;/g)?.length, 8, "each one shown, as words");
  assert.match(html, /Session ended/);
  assert.match(html, /3 turns/);

  const view = (props: object) => renderToStaticMarkup(React.createElement(PilotLogView, { blocks: [], over: false, noReport: false, empty: true, ...props })) as string;
  assert.match(view({}), /Waiting for the pilot\.\.\./);
  assert.match(view({ over: true }), /Session ended/);
  assert.doesNotMatch(view({ over: true }), /Waiting/);
  assert.match(view({ over: true, noReport: true, empty: false }), /stopped without a final report/);
  const many = pilotBlocks(Array.from({ length: PILOT_STEPS_SHOWN + 3 }, (_, i) => ({ at: i, kind: "action" as const, tool: "click", text: `Clicked at ${i}, 0` })));
  const folded = view({ blocks: many, empty: false });
  assert.match(folded, /Show 3 earlier steps/);
  assert.doesNotMatch(folded, /Clicked at 2, 0/);
  assert.match(folded, /Clicked at 3, 0/);
});

// ── placement ──

test("beside: directly to the right when it fits, below a corner to keep clear, and not at all when it can't", () => {
  const screen = { width: 1892, height: 858 };
  const desktop = { x: 0, y: 0, width: 1280, height: 800 };
  const { width, height } = CANVAS_PILOTLOG_SIZE;
  assert.deepEqual(canvasBesideSpot(desktop, width, height, [desktop], screen), { x: 1296, y: 0, height: 690 });
  const miniview = { x: 1516, y: -112, width: 376, height: 380 };
  const under = canvasBesideSpot(desktop, width, height, [desktop], { ...screen, avoid: miniview })!;
  assert.deepEqual([under.x, under.y], [1296, 284], "the graph's corner would cover its top");
  assert.ok(under.y + under.height <= screen.height);
  assert.equal(canvasBesideSpot(desktop, width, height, [desktop], { width: 1600, height: 858 }), undefined, "too narrow");
  assert.equal(canvasBesideSpot(desktop, width, height, [desktop], { width: 1892, height: 300 }), undefined, "too short to be worth it");
  assert.equal(canvasBesideSpot(desktop, width, height, [desktop, { x: 1400, y: 100, width: 100, height: 100 }], screen), undefined, "something's in the way");
  assert.deepEqual(canvasBesideSpot({ x: 0, y: 0, width: 560, height: 380 }, width, height, [], { ...screen, avoid: miniview }), { x: 576, y: 0, height: 690 });
});

// ── the store ──

test("a pilotlog window: parsed, sized narrow and tall, refused a bad name, kept in the saved canvas, and no leave to watch a screen", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "canvas.json");
    const first = new CanvasStore(() => {}, Date.now, file);
    for (const session of ["HQ-Master", "master", "../../etc", "", undefined, 3]) await assert.rejects(first.open({ windows: [{ type: "pilotlog", session }] }), /session/);
    await first.open({ windows: [{ type: "pilotlog", id: "l", title: "Pilot", session: "Viewtest" }, { type: "desktop", id: "d", session: "other" }] });
    const w = first.manifest()!.windows[0];
    assert.deepEqual([w.type, w.width, w.height], ["pilotlog", CANVAS_PILOTLOG_SIZE.width, CANVAS_PILOTLOG_SIZE.height]);
    assert.equal(first.manifest()!.windows[1].width, 560, "others keep theirs");
    assert.ok(first.namesPilotLog("viewtest"), "case doesn't matter, as in Hyper-V's names");
    assert.ok(!first.namesPilotLog("other"), "a desktop window isn't a log window");
    assert.ok(!first.namesDesktop("viewtest"), "and a log window opens no capture of the screen");
    const rev = w.rev;
    await first.changeWindows({ update: [{ id: "l", x: 5, title: "New name" }] });
    assert.equal(first.manifest()!.windows[0].rev, rev, "moving or renaming doesn't restart it");
    await first.changeWindows({ update: [{ id: "l", session: "second" }] });
    assert.notEqual(first.manifest()!.windows[0].rev, rev, "another session does");
    await assert.rejects(first.changeWindows({ update: [{ id: "l", type: "desktop" }] }), /change type/);
    first.flush();
    const again = new CanvasStore(() => {}, Date.now, file);
    assert.ok(again.namesPilotLog("second"), "back after a restart");
    const old = path.join(dir, "old.json");
    fs.writeFileSync(old, JSON.stringify({ canvas: { id: "cv_old", rev: 3, windows: [{ id: "d", rev: 1, type: "desktop", session: "s", x: 0, y: 0, width: 800, height: 600, z: 1 }] }, rev: 3 }));
    const loaded = new CanvasStore(() => {}, Date.now, old);
    assert.ok(loaded.namesDesktop("s"), "a canvas saved before this type existed still loads");
    assert.ok(!loaded.namesPilotLog("s"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the route ──

const sb = new Sandbox();
let cookie = "";
let call: ReturnType<typeof installToolBrain>;
const route = (s: string, q = "") => `/api/canvas/desktop/${s}/log${q}`;
const page = (p: string, headers: Record<string, string> = {}) => fetch(sb.url(p), { headers: { cookie, ...headers }, redirect: "manual" });
const logDir = () => path.join(sb.dataDir, "pilot-logs");

before(async () => {
  call = installToolBrain(sb);
  await sb.startHq({ HQ_CAR_URL: "https://hq.example-tailnet.ts.net" });
  cookie = await loginCookie(sb);
  fs.mkdirSync(logDir(), { recursive: true });
});
after(() => sb.dispose());

test("the tools take a pilotlog window, and their description says to put it beside the screen", async () => {
  const opened = await call("canvas_open", { windows: [{ type: "pilotlog", id: "log", title: "Pilot", session: "gates" }, { type: "desktop", id: "screen", session: "gates" }] });
  assert.equal(opened.status, 200, opened.body.error);
  const added = await call("canvas_window", { add: [{ type: "pilotlog", id: "more", session: "another" }] });
  assert.equal(added.status, 200, added.body.error);
  const refused = await call("canvas_window", { add: [{ type: "pilotlog", session: "HQ-Master" }] });
  assert.equal(refused.status, 400);
  const open = TOOLS.find((t) => t.name === "canvas_open")! as unknown as { description: string; input_schema: { properties: { windows: { items: { properties: { type: { enum: string[] } } } } } } };
  assert.ok(open.input_schema.properties.windows.items.properties.type.enum.includes("pilotlog"));
  assert.match(open.description, /pilotlog \{session\}/);
  assert.match(open.description, /beside its desktop window/);
});

test("the route: only the page's own fetch with a cookie. No bearer token, car, frame or stranger", async () => {
  const opened = await call("canvas_open", { windows: [{ type: "pilotlog", id: "log", session: "gates" }, { type: "desktop", id: "screen", session: "onlyscreen" }] });
  assert.equal(opened.status, 200, opened.body.error);
  seedRoute("gates", [{ at: 1, kind: "said", text: "SECRET WORDS" }]);
  const ok = await page(route("gates"));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.match(ok.headers.get("content-type") ?? "", /json/);
  assert.match(await ok.text(), /SECRET WORDS/);

  const refuse = async (r: Response, what: string) => {
    assert.ok([401, 403].includes(r.status), `${what}: ${r.status}`);
    assert.doesNotMatch(await r.text(), /SECRET WORDS/, what);
  };
  await refuse(await sb.anon(route("gates")), "no cookie");
  await refuse(await sb.api(route("gates")), "the bearer token");
  await refuse(await page(route("gates"), { authorization: `Bearer ${sb.token}` }), "a bearer token alongside the cookie");
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }, { "sec-fetch-dest": "document" }, { "sec-fetch-dest": "iframe" }, { "sec-fetch-dest": "image" }, { origin: "null" }]) await refuse(await page(route("gates"), headers), JSON.stringify(headers));

  const paired = await call("car_pair", {});
  assert.equal(paired.status, 200, paired.body.error);
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === "general").surfaces.find((s: { id: string }) => s.id === paired.body.result.panelId);
  const code = /garth-car:\/\/pair\?url=[^&<\s]+&(?:amp;)?code=([A-Z0-9]{10})/.exec(panel.blocks.filter((b: { type: string }) => b.type === "html").map((b: { html: string }) => b.html).join("\n"))![1];
  const redeemed = await sb.anon("/car/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const { credential } = (await redeemed.json()) as { credential: string };
  assert.ok(credential);
  await refuse(await fetch(sb.url(route("gates")), { redirect: "manual", headers: { authorization: `Bearer ${credential}` } }), "the car");

  assert.equal((await fetch(sb.url(route("gates")), { method: "HEAD", headers: { cookie } })).status, 405);
  seedRoute("stranger", [{ at: 1, kind: "said", text: "SECRET WORDS" }]);
  for (const bad of ["stranger", "onlyscreen", "HQ-Master", "hq-master", "master", "HQ-Session-gates", "..%2F..%2Fetc", "gates%0a", "gates%00", "a".repeat(33)]) {
    const r = await page(route(bad));
    assert.equal(r.status, 404, bad);
    assert.doesNotMatch(await r.text(), /SECRET WORDS/, bad);
  }
  assert.equal((await page("/api/canvas/desktop/gates/status")).status, 404, "a log window doesn't open the screen's routes");
  assert.equal((await page("/api/canvas/desktop/gates")).status, 404, "or start a capture");
});

function seedRoute(session: string, list: unknown[]) {
  seed(logDir(), session, list);
}

test("the route: the cursor gives what's new, a case difference is one log, and polling sends no snapshot", async () => {
  const opened = await call("canvas_open", { windows: [{ type: "pilotlog", id: "log", session: "Polled" }] });
  assert.equal(opened.status, 200, opened.body.error);
  const empty = (await (await page(route("polled"))).json()) as { events: unknown[]; next: string; running: boolean; gone: boolean };
  assert.deepEqual([empty.events, empty.next, empty.running, empty.gone], [[], "", false, false], "no log yet");

  const socket = new WebSocket(`ws://127.0.0.1:${sb.port}/ws/ui`, { headers: { cookie } });
  let snapshots = 0, messages = 0;
  socket.on("error", () => {});
  socket.on("message", (d) => {
    messages++;
    if ((JSON.parse(d.toString()) as { type: string }).type === "snapshot") snapshots++;
  });
  await waitFor("the first snapshot", () => snapshots > 0);
  await sleep(1500);
  const settled = snapshots;
  const state = fs.readFileSync(path.join(sb.dataDir, "hq.json"), "utf8");

  seedRoute("polled", Array.from({ length: 700 }, (_, i) => ({ at: i + 1, kind: "said", text: `line ${i}` })));
  const first = (await (await page(route("polled"))).json()) as { events: PilotLogEvent[]; next: string; reset: boolean };
  assert.equal(first.events.length, 500, "the last 500");
  assert.equal(first.events.at(-1)!.at, 700);
  assert.equal(first.reset, true);
  for (let i = 0; i < 20; i++) {
    seedRoute("polled", [{ at: 800 + i, kind: "action", tool: "click", text: `Clicked at ${i}, 0` }]);
  }
  let next = first.next;
  const got: PilotLogEvent[] = [];
  for (let i = 0; i < 15; i++) {
    const r = (await (await page(route("Polled", `?since=${encodeURIComponent(next)}`))).json()) as { events: PilotLogEvent[]; next: string; reset: boolean };
    assert.equal(r.reset, false);
    got.push(...r.events);
    next = r.next;
  }
  assert.equal(got.length, 20);
  assert.equal(got[0].at, 800);
  await sleep(1000);
  assert.equal(snapshots, settled, "no snapshot from any of that");
  assert.equal(fs.readFileSync(path.join(sb.dataDir, "hq.json"), "utf8"), state, "and nothing saved");
  assert.ok(messages >= settled);
  socket.close();

  const hostile = (await (await page(route("polled", "?since=..%2F..%2Fetc%2Fpasswd"))).json()) as { events: unknown[]; reset: boolean };
  assert.equal(hostile.reset, true);
});
