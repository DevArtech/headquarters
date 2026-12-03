// The human-check handoff (docs/pilot-human-check.md): the marker the pilot writes, the gate between the pilot and its tools, the state
// machine, the control epoch, the audit-first rule, press and hold, the launcher every pilot starts through, the watcher over the logs,
// what the windows show, the routes, and a run's end. Nothing here starts a VM or sends one anything: the machine's side is a stand-in
// (a fake worker process speaking handoff-input.ps1's protocol, a fake tool server speaking MCP) throughout.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PilotLogEvent } from "@hq/protocol";
import { TOOLS } from "../src/garth-tools.ts";
import { GATE_ALLOWED_WHILE_OPEN, HUMAN_CHECK_TOOL, PILOT_HUMAN_CHECK_RULES, PilotToolGate, WAIT_CAP_S, aliveFile, closeGate, controlFile, gateNow, gatedMcpConfig, markProxy, openGate, prepare, readGate, runnerEnded, setControl, updateGate } from "../src/pilot-gate.ts";
import { World } from "../src/world.ts";
import { PilotEvents, cleanPilotEvent, humanCheckMarker, pilotAction } from "../src/pilot-events.ts";
import {
  HANDOFF_EXIT_WAIT_MS,
  HANDOFF_RATE,
  HANDOFF_TIMEOUT_MS,
  HandoffDropped,
  HandoffWorkers,
  HumanChecks,
  PILOT_END_REPORT_CHARS,
  PilotLogWatch,
  humanCheckOf,
  parseHandoffInput,
  pilotEndMessages,
  realHandoffHost,
  workerLine,
  writeControlToken,
  type AnnounceStep,
  type HandoffHost,
  type HandoffInput,
  type PilotHistory,
  type PilotRunEnd,
} from "../src/pilot-human-check.ts";
import { PILOT_LAUNCH, Pilots, type PilotHost } from "../src/pilot.ts";
import { HOLD_AFTER_MS, HandoffGesture, type GestureInput } from "../../web/src/handoff-gesture.ts";
import { pilotBlocks, pilotCheckText } from "../../web/src/pilot-log.ts";
import { installToolBrain, loginCookie } from "./canvas-rig.ts";
import { Sandbox, repoRoot, sleep, waitFor } from "./helpers.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "human-check-test-"));
const GATE_SCRIPT = fileURLToPath(new URL("../src/pilot-gate.ts", import.meta.url));

/** A stand-in machine with a clock the test moves, and a gate folder of its own. */
function rig(opts: { failSend?: boolean; dir?: string; maxHoldMs?: number; failAudit?: (e: Record<string, unknown>) => boolean; alive?: (s: string) => boolean } = {}) {
  let now = 1_000_000;
  const dir = opts.dir ?? tmp();
  const notes: Array<{ title: string; body: string; level: string }> = [];
  const told: Array<{ channelId?: string; text: string }> = [];
  const sent: Array<{ session: string; input: HandoffInput; epoch: number }> = [];
  const audit: Array<Record<string, unknown>> = [];
  const consoles: string[] = [];
  /** The control token the machine's side would read, per session, and the workers stopped. */
  const tokens = new Map<string, number | undefined>();
  const stopped: Array<{ session: string; why: string }> = [];
  /** While set, send waits for it before its last look and the hand-over: an input "on its way". */
  let gate: Promise<void> | undefined;
  const host: HandoffHost = {
    now: () => now,
    notify: (title, body, level) => notes.push({ title, body, level }),
    tellGarth: (channelId, text) => told.push({ channelId, text }),
    send: async (session, input, valid, epoch) => {
      if (gate) await gate;
      if (opts.failSend) throw new Error("the worker failed");
      // the last look, as the real worker host makes it
      if (!valid()) throw new HandoffDropped("control went off");
      // and the worker's own, at the token (a release needs none)
      if (input.kind !== "up" && tokens.get(session) !== epoch) throw new HandoffDropped("control was revoked");
      sent.push({ session, input, epoch });
    },
    control: (session, on) => void tokens.set(session, on?.epoch),
    stop: (session, why) => void stopped.push({ session, why }),
    openConsole: async (session) => (consoles.push(session), `Opened the console for HQ-Session-${session}`),
    audit: (e) => {
      if (opts.failAudit?.(e)) throw new Error("disk full");
      audit.push(e);
    },
  };
  const checks = new HumanChecks(host, { gateDir: dir, ...(opts.maxHoldMs ? { maxHoldMs: opts.maxHoldMs } : {}), ...(opts.alive ? { alive: opts.alive } : {}) });
  let open: () => void = () => {};
  return {
    dir,
    checks,
    notes,
    told,
    sent,
    audit,
    consoles,
    tokens,
    stopped,
    tick: (ms: number) => (now += ms),
    now: () => now,
    /** Hold every send until let go. */
    hold: () => void (gate = new Promise<void>((r) => (open = r))),
    letGo: () => {
      gate = undefined;
      open();
    },
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const click = { kind: "click", x: 640, y: 400 };
const events = (r: ReturnType<typeof rig>) => r.audit.map((e) => e.event);

// ── the marker ──

test("the marker: needed with an address and words, cleared, timed out, dressed in Markdown or not", () => {
  assert.deepEqual(humanCheckMarker("I see a check.\nHUMAN CHECK NEEDED: https://shop.example/cart | Cloudflare \"Verify you are human\" box\nWaiting."), { state: "needed", url: "https://shop.example/cart", text: 'Cloudflare "Verify you are human" box' });
  assert.deepEqual(humanCheckMarker("**HUMAN CHECK NEEDED: https://a.example/ | press and hold**"), { state: "needed", url: "https://a.example/", text: "press and hold" });
  assert.deepEqual(humanCheckMarker("HUMAN CHECK CLEARED"), { state: "cleared", text: "" });
  assert.deepEqual(humanCheckMarker("HUMAN CHECK TIMED OUT: https://a.example/x"), { state: "timeout", url: "https://a.example/x", text: "" });
  assert.equal(humanCheckMarker("There's no human check needed here."), undefined, "only a line that starts with it");
  assert.equal(humanCheckMarker("human check needed: lower case"), undefined);
  assert.equal(humanCheckMarker(undefined), undefined);
});

test("the marker: an address that isn't plain http(s) is dropped, and the words are filtered and capped", () => {
  const bad = humanCheckMarker("HUMAN CHECK NEEDED: javascript:alert(1) | a check");
  assert.equal(bad?.url, undefined);
  assert.equal(humanCheckMarker("HUMAN CHECK NEEDED: https://user:pw@a.example/ | x")?.url, undefined, "no login in it");
  const long = humanCheckMarker(`HUMAN CHECK NEEDED: https://a.example/ | ${"word ".repeat(200)} sk-ant-api03-abcdefghijklmnopqrstuv`)!;
  assert.ok(long.text.length <= 201, String(long.text.length));
  assert.ok(!long.text.includes("sk-ant"));
});

test("the runner's events: a marker in what the pilot says becomes a humancheck event after it, and the cleaner keeps only its fields", () => {
  const ev = new PilotEvents(() => 7);
  const out = ev.feed({ type: "assistant", message: { content: [{ type: "text", text: "HUMAN CHECK NEEDED: https://a.example/ | a CAPTCHA" }] } });
  assert.deepEqual(out.map((e) => e.kind), ["said", "humancheck"]);
  assert.deepEqual(out[1], { at: 7, kind: "humancheck", state: "needed", url: "https://a.example/", text: "a CAPTCHA" });
  assert.deepEqual(cleanPilotEvent({ ...out[1], extra: "dropped" }), out[1]);
  assert.equal(cleanPilotEvent({ at: 1, kind: "humancheck", state: "solved", text: "x" }), undefined);
  assert.deepEqual(cleanPilotEvent({ at: 1, kind: "humancheck", state: "needed", url: "file:///etc/passwd", text: "x" }), { at: 1, kind: "humancheck", state: "needed", text: "x" });
  assert.equal(pilotAction("human_check", { action: "needed", what: "Turnstile" }).text, "Handed a human check to the operator: Turnstile");
});

// ── the rules and the one way a pilot starts ──

test("the rules: hand it over through human_check, input is refused while it's open, waits stay in code", () => {
  assert.match(PILOT_HUMAN_CHECK_RULES, /never try to solve it/);
  assert.match(PILOT_HUMAN_CHECK_RULES, /call human_check with action "needed"/);
  assert.match(PILOT_HUMAN_CHECK_RULES, /HUMAN CHECK NEEDED: <the page's address> \| <the same line>/);
  assert.match(PILOT_HUMAN_CHECK_RULES, /are refused; you can only take screenshots and wait/);
  assert.match(PILOT_HUMAN_CHECK_RULES, /10 minutes/);
  assert.doesNotMatch(PILOT_HUMAN_CHECK_RULES, /20 seconds/, "no wait longer than the tool server's cap");
});

test("prepare: the rules once on top (also after a --resume adds to the goal), a stale check closed, and our claude in its own folder", () => {
  const root = tmp();
  try {
    const bin = path.join(root, "bin"), logDir = path.join(root, "logs"), runDir = path.join(root, "run");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const goal = path.join(runDir, "s-goal.txt");
    fs.writeFileSync(goal, "The goal:\nBuy the thing\n");
    closeGate(logDir, "s", { how: "timeout", by: "hq", now: 1, epoch: openGate(logDir, "s", { by: "pilot", now: 1, text: "timed out" })!.epoch });
    openGate(logDir, "s", { by: "pilot", now: 1, text: "left over" });
    const o = { session: "s", goal, logDir, runDir, pathVar: `${bin}:/usr/bin`, node: process.execPath, script: GATE_SCRIPT, now: 5 };
    const made = prepare(o);
    assert.equal(fs.readFileSync(goal, "utf8"), PILOT_HUMAN_CHECK_RULES + "The goal:\nBuy the thing\n");
    assert.equal(readGate(logDir, "s")?.state, "closed", "a check the last run left open doesn't hold this one");
    assert.equal(readGate(logDir, "s")?.skip, undefined, "nor does a page the last run skipped");
    const wrapper = fs.readFileSync(path.join(made, "claude"), "utf8");
    assert.match(wrapper, /pilot-gate\.ts' claude --dir /);
    assert.ok(wrapper.includes(`--real '${path.join(bin, "claude")}'`), "the real claude, found on PATH");
    // lunch.sh's --resume puts a correction in front of the old goal
    fs.writeFileSync(goal, "A correction.\n" + fs.readFileSync(goal, "utf8"));
    prepare({ ...o, pathVar: `${made}:${o.pathVar}` });
    const twice = fs.readFileSync(goal, "utf8");
    assert.ok(twice.startsWith(PILOT_HUMAN_CHECK_RULES + "A correction.\n"));
    assert.equal(twice.split(PILOT_HUMAN_CHECK_RULES).length, 2, "once");
    assert.ok(fs.readFileSync(path.join(made, "claude"), "utf8").includes(`--real '${path.join(bin, "claude")}'`), "never itself");
    assert.throws(() => prepare({ ...o, pathVar: "/nonexistent" }), /no claude on PATH/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pilot-launch.sh: rules, gate and PID, then the runner with our claude first on PATH; no gate, no pilot", () => {
  const root = tmp();
  try {
    const bin = path.join(root, "bin"), logDir = path.join(root, "logs"), runDir = path.join(root, "run");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const record = path.join(root, "runner.json");
    const runner = path.join(root, "runner.mjs");
    fs.writeFileSync(runner, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), path: process.env.PATH, pid: process.pid, goal: fs.readFileSync(process.argv[3], "utf8") }));`);
    const goal = path.join(runDir, "lunch-goal.txt"), pid = path.join(runDir, "lunch.pilot.pid"), out = path.join(runDir, "lunch.out");
    fs.writeFileSync(goal, "Order lunch\n");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HQ_PILOT_SCRIPT: runner, HQ_PILOT_LOG_DIR: logDir, HQ_PILOT_NODE: process.execPath, HQ_PILOT_CHANNEL: "c_started", HQ_CHANNEL: "c_other" };
    const ran = spawnSync("bash", [PILOT_LAUNCH, "lunch", goal, pid, out], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(ran.status, 0, fs.existsSync(`${out}.err`) ? fs.readFileSync(`${out}.err`, "utf8") : ran.stderr);
    const seen = JSON.parse(fs.readFileSync(record, "utf8")) as { argv: string[]; path: string; pid: number; goal: string };
    assert.deepEqual(seen.argv, ["lunch", goal]);
    assert.ok(seen.goal.startsWith(PILOT_HUMAN_CHECK_RULES));
    assert.equal(seen.path.split(":")[0], path.join(runDir, "lunch-gate-bin"));
    assert.equal(Number(fs.readFileSync(pid, "utf8")), seen.pid, "the PID written is the runner's own");
    const launches = () => fs.readFileSync(path.join(logDir, "lunch.launches.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(launches().map((l) => [l.pid, l.channel, /^\d+-\d+$/.test(String(l.id))]), [[seen.pid, "c_started", true]], "the run is recorded, with pilot_start's channel ahead of the shell's");
    assert.equal(fs.statSync(path.join(logDir, "lunch.launches.jsonl")).mode & 0o777, 0o600);

    fs.rmSync(record);
    const none = spawnSync("bash", [PILOT_LAUNCH, "lunch", goal, pid, out], { env: { ...env, PATH: "/usr/bin:/bin", HQ_PILOT_CHANNEL: "", HQ_CHANNEL: "bad channel!" }, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(none.status, 0);
    assert.ok(!fs.existsSync(record), "no runner without its gate");
    assert.match(fs.readFileSync(`${out}.err`, "utf8"), /no pilot was started/);
    const [, failed, why] = launches();
    assert.equal(failed.channel, undefined, "a channel that isn't a channel's name isn't kept");
    assert.deepEqual(why, { id: failed.id, failed: "gate" }, "and the run is recorded as never started, to be told");
    const browser = spawnSync("bash", [PILOT_LAUNCH, "lunch", goal, pid, out], { env: { ...env, HQ_PILOT_NOT_STARTED: "browser" }, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(browser.status, 0);
    assert.ok(!fs.existsSync(record));
    assert.equal(launches().at(-1)!.failed, "browser");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pilot-launch.sh: the runner's exit closes its check and revokes the operator's control token at once, with no HQ looking", async () => {
  const root = tmp();
  try {
    const bin = path.join(root, "bin"), logDir = path.join(root, "logs"), runDir = path.join(root, "run"), go = path.join(root, "go");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const runner = path.join(root, "runner.mjs");
    // a runner that runs until told to stop
    fs.writeFileSync(runner, `import fs from "node:fs"; const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(t); process.exit(0); } }, 20);`);
    const goal = path.join(runDir, "exitw-goal.txt"), pid = path.join(runDir, "exitw.pilot.pid"), out = path.join(runDir, "exitw.out");
    fs.writeFileSync(goal, "x\n");
    const child = spawn("bash", [PILOT_LAUNCH, "exitw", goal, pid, out], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HQ_PILOT_SCRIPT: runner, HQ_PILOT_LOG_DIR: logDir, HQ_PILOT_NODE: process.execPath }, stdio: "ignore" });
    const exited = new Promise((res) => child.on("exit", res));
    await waitFor("the runner to be up", () => fs.existsSync(pid) && fs.readFileSync(pid, "utf8").trim() === String(child.pid), { timeout: 30_000 });
    // a check is open and the operator has control, as HQ would have it
    const g = openGate(logDir, "exitw", { by: "pilot", now: Date.now(), text: "x" })!;
    assert.equal(setControl(logDir, "exitw", { epoch: 7, check: g.epoch, deadline: Date.now() + 60_000 }, Date.now()), true);
    assert.match(fs.readFileSync(controlFile(logDir, "exitw"), "utf8"), /^on 7 \d+\n$/);
    fs.writeFileSync(go, "");
    await exited;
    await waitFor("the token revoked", () => fs.readFileSync(controlFile(logDir, "exitw"), "utf8") === "off\n", { timeout: 10_000 });
    assert.deepEqual([readGate(logDir, "exitw")!.state, readGate(logDir, "exitw")!.how], ["closed", "ended"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the control token: on only while its gate is open with the check's epoch and before the deadline; a gate closed anywhere revokes it in the same step", () => {
  const dir = tmp();
  try {
    const now = 1_000_000;
    const token = () => fs.readFileSync(controlFile(dir, "k"), "utf8");
    assert.equal(setControl(dir, "k", { epoch: 1, check: 1, deadline: now + 1000 }, now), false, "no gate open: off");
    assert.equal(token(), "off\n");
    const g = openGate(dir, "k", { by: "pilot", now, timeoutMs: 5000 })!;
    assert.equal(setControl(dir, "k", { epoch: 3, check: g.epoch + 1, deadline: now + 1000 }, now), false, "another check's epoch: off");
    assert.equal(setControl(dir, "k", { epoch: 3, check: g.epoch, deadline: now + 1000 }, now + 1000), false, "at its deadline: off");
    assert.equal(setControl(dir, "k", { epoch: 3, check: g.epoch, deadline: now + 60_000 }, now), true);
    assert.equal(token(), `on 3 ${now + 5000}\n`, "until the earlier of the two deadlines");
    // the pilot's own "cleared", in the proxy: no HQ involved, and the token is off as the gate closes
    closeGate(dir, "k", { how: "cleared", by: "pilot", now });
    assert.equal(token(), "off\n");
    // and the gate's own clock, read by whoever looks
    const h = openGate(dir, "k", { by: "pilot", now, timeoutMs: 5000 })!;
    setControl(dir, "k", { epoch: 4, check: h.epoch, deadline: now + 5000 }, now);
    gateNow(dir, "k", now + 5000);
    assert.equal(token(), "off\n");
    // and a runner's end
    const i = openGate(dir, "k", { by: "pilot", now, timeoutMs: 5000 })!;
    setControl(dir, "k", { epoch: 5, check: i.epoch, deadline: now + 5000 }, now);
    runnerEnded(dir, "k", now);
    assert.equal(token(), "off\n");
    assert.equal(readGate(dir, "k")!.how, "ended");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every launch path goes through pilot-launch.sh: pilot_start's", async () => {
  const src = fs.readFileSync(new URL("../src/pilot.ts", import.meta.url), "utf8");
  assert.match(src, /exec bash "\$6"/);
  assert.doesNotMatch(src, /exec "\$7" "\$3"/, "no direct start of the runner");
  // what pilot_start writes still reaches the launcher, which adds the rules
  for (const guest of [false, true]) {
    const runDir = tmp();
    let goalFile = "", channel: string | undefined;
    const host: PilotHost = { vm: async () => "ok", startCensor: () => 999_999_999, forgetCensor: async () => {}, startPilot: (_s, g, _l, _p, _o, c) => void ((goalFile = g), (channel = c)) };
    try {
      await new Pilots({ repoRoot: runDir, dataDir: runDir, runDir, host }).start({ goal: "Buy the thing" }, { channelId: "c_asked", guest });
      assert.ok(fs.readFileSync(goalFile, "utf8").trimEnd().endsWith("Buy the thing"), `guest ${guest}`);
      assert.equal(channel, "c_asked", "the launcher is told the channel that started it, to record with the run");
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  }
});

test("every launch path goes through pilot-launch.sh: the order-lunch skill's, run for real, with its channel recorded", async () => {
  const lunch = path.join(repoRoot, ".claude/skills/order-lunch/lunch.sh");
  assert.doesNotMatch(fs.readFileSync(lunch, "utf8"), /exec node "\$3"/, "no direct start of the runner");
  // lunch.sh start --resume with a stand-in runner and claude: no VM, no censor, nothing in the real ~/cua-win
  const root = tmp();
  try {
    const home = path.join(root, "home"), run = path.join(home, "cua-win/run"), bin = path.join(root, "bin"), data = path.join(root, "data");
    fs.mkdirSync(run, { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const record = path.join(root, "runner.json"), runner = path.join(root, "runner.mjs");
    fs.writeFileSync(runner, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), path: process.env.PATH, pid: process.pid, goal: fs.readFileSync(process.argv[3], "utf8") }));`);
    fs.writeFileSync(path.join(run, "lunchtest-goal.txt"), "Order the usual\n");
    const correction = path.join(root, "correction.txt");
    fs.writeFileSync(correction, "Pickup at 11:40 AM instead.\n");
    const env = { ...process.env, HOME: home, LUNCH_SESSION: "lunchtest", LUNCH_PILOT: runner, HQ_DATA_DIR: data, PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`, HQ_CHANNEL: "c_lunchchan" };
    delete (env as Record<string, string | undefined>).HQ_PILOT_CHANNEL;
    const ran = spawnSync("bash", [lunch, "start", "--resume", correction], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /pilot resuming/);
    const out = path.join(run, "lunchtest.out");
    const seen = (await waitFor("lunch.sh's pilot to start", () => (fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf8")) : undefined), { timeout: 40_000, logs: () => (fs.existsSync(`${out}.err`) ? fs.readFileSync(`${out}.err`, "utf8") : "") })) as { argv: string[]; path: string; pid: number; goal: string };
    assert.deepEqual(seen.argv, ["lunchtest", path.join(run, "lunchtest-goal.txt")]);
    assert.ok(seen.goal.startsWith(PILOT_HUMAN_CHECK_RULES), "the human-check rules, on top");
    assert.match(seen.goal, /Pickup at 11:40 AM instead\.[\s\S]*Order the usual/);
    assert.equal(seen.path.split(":")[0], path.join(run, "lunchtest-gate-bin"), "the gate's claude first on PATH");
    assert.ok(fs.readFileSync(path.join(run, "lunchtest-gate-bin", "claude"), "utf8").includes("pilot-gate.ts' claude"));
    assert.equal(Number(fs.readFileSync(path.join(run, "lunchtest.pilot.pid"), "utf8")), seen.pid, "the PID lunch.sh waits on is the runner's own");
    const launches = fs.readFileSync(path.join(data, "pilot-logs", "lunchtest.launches.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(launches.map((l) => [l.pid, l.channel]), [[seen.pid, "c_lunchchan"]], "the run, with the channel G.A.R.T.H.'s shell was in");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── the gate ──

test("the gate file: one check at a time with its own epoch, closed only by its own epoch, timed out by whoever looks", () => {
  const dir = tmp();
  try {
    assert.equal(readGate(dir, "g"), undefined);
    const a = openGate(dir, "G", { by: "pilot", now: 100, url: "https://a.example/x", text: "Turnstile‮ evil", timeoutMs: 1000 })!;
    assert.deepEqual([a.session, a.epoch, a.state, a.deadline, a.url, a.text], ["g", 1, "open", 1100, "https://a.example/x", "Turnstile evil"]);
    assert.equal(openGate(dir, "g", { by: "hq", now: 200, text: "again" })!.epoch, 1, "one open at a time");
    assert.equal(closeGate(dir, "g", { how: "cleared", by: "operator", now: 300, epoch: 2 })!.state, "open", "a close for another check does nothing");
    assert.equal(gateNow(dir, "g", 1099)!.state, "open");
    const t = gateNow(dir, "g", 1100)!;
    assert.deepEqual([t.state, t.how], ["closed", "timeout"]);
    assert.equal(openGate(dir, "g", { by: "pilot", now: 2000, url: "javascript:alert(1)" })!.epoch, 2);
    assert.equal(readGate(dir, "g")!.url, undefined);
    assert.equal(fs.statSync(path.join(dir, "g.gate.json")).mode & 0o777, 0o600);
    assert.equal(openGate(dir, "../x", { by: "pilot", now: 1 }), undefined);
    assert.equal(openGate(dir, "HQ-Master", { by: "pilot", now: 1 }), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The gate in-process, between a stand-in pilot and a stand-in tool server. */
function gateRig(dir: string, o: { now?: () => number; timeoutMs?: number; holdMs?: number; page?: () => Promise<string | undefined> } = {}) {
  const toTools: Array<Record<string, unknown>> = [];
  const toPilot: Array<Record<string, unknown>> = [];
  const g = new PilotToolGate({ dir, session: "p", pollMs: 5, holdMs: o.holdMs ?? 100, timeoutMs: o.timeoutMs, now: o.now, page: o.page, pageTries: 3, pageEveryMs: 5, toTools: (l) => toTools.push(JSON.parse(l)), toPilot: (l) => toPilot.push(JSON.parse(l)) });
  let id = 0;
  const call = (name: string, args: object = {}) => {
    const n = ++id;
    g.fromPilot(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } }));
    return n;
  };
  const answer = async (n: number) => (await waitFor(`answer ${n}`, () => toPilot.find((m) => m.id === n), { timeout: 10_000 })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  /** The tool server's answer to a screenshot call: a picture, or a failure. */
  const shot = (n: number, ok: boolean) =>
    g.fromTools(JSON.stringify({ jsonrpc: "2.0", id: n, result: ok ? { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } : { content: [{ type: "text", text: "Screenshot withheld: the censor isn't running" }], isError: true } }));
  /** The tool server's answer to any other call: it worked, or it failed (an isError result, or an error in its place). */
  const done = (n: number, how: "ok" | "failed" | "error" = "ok") =>
    g.fromTools(JSON.stringify(how === "error" ? { jsonrpc: "2.0", id: n, error: { code: -32000, message: "the tool server fell over" } } : { jsonrpc: "2.0", id: n, result: { content: [{ type: "text", text: how === "ok" ? "done" : "Key failed" }], ...(how === "failed" ? { isError: true } : {}) } }));
  return { g, toTools, toPilot, call, answer, shot, done };
}

test("the gate's proxy: human_check is listed; while a check is open only looking goes through; wait stays within the cap", async () => {
  const dir = tmp();
  try {
    const r = gateRig(dir);
    r.g.fromPilot(JSON.stringify({ jsonrpc: "2.0", id: "l", method: "tools/list" }));
    assert.equal(r.toTools.at(-1)!.method, "tools/list");
    r.g.fromTools(JSON.stringify({ jsonrpc: "2.0", id: "l", result: { tools: [{ name: "click" }, { name: "wait" }] } }));
    assert.deepEqual((r.toPilot.at(-1)!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name), ["click", "wait", "human_check"]);

    r.call("click", { x: 1, y: 2 });
    assert.equal((r.toTools.at(-1)!.params as { name: string }).name, "click", "no check: it goes");
    const asked = r.call("human_check", { action: "needed", url: "https://shop.example/", what: "Cloudflare box" });
    await sleep(20);
    assert.equal(readGate(dir, "p")!.state, "open");
    const before = r.toTools.length;
    for (const tool of ["click", "drag", "scroll", "type", "key", "fill_credential", "something_new"]) {
      const n = r.call(tool, { x: 1, y: 2, text: "x" });
      const a = await r.answer(n);
      assert.equal(a.result.isError, true, tool);
      assert.match(a.result.content[0].text, /Refused: a human check is open/);
    }
    assert.equal(r.toTools.length, before, "none of them reached the tool server");
    const shot = r.call("screenshot");
    r.call("wait", { seconds: 20 });
    r.call("list_credentials");
    assert.deepEqual(r.toTools.slice(before).map((m) => (m.params as { name: string }).name), ["screenshot", "wait", "list_credentials"]);
    assert.equal(((r.toTools.at(-2)!.params as { arguments: { seconds: number } }).arguments.seconds), WAIT_CAP_S);
    assert.equal(readGate(dir, "p")!.looked, undefined, "asking for a screenshot isn't having looked");
    r.shot(shot, true);
    assert.equal(readGate(dir, "p")!.looked, true, "a screenshot that came back with a picture counts as having looked");
    assert.match((await r.answer(asked)).result.content[0].text, /^HUMAN CHECK STILL OPEN/, "a minute's wait (here 100 ms) that says so");
    assert.deepEqual([...GATE_ALLOWED_WHILE_OPEN].sort(), ["human_check", "list_credentials", "screenshot", "wait"]);
    assert.equal(HUMAN_CHECK_TOOL.name, "human_check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate's proxy: a real pause and resume. The operator's Done ends the wait in code, and the pilot's tools work again", async () => {
  const r = rig();
  const p = gateRig(r.dir, { holdMs: 5000 });
  try {
    const waiting = p.call("human_check", { action: "needed", url: "https://shop.example/", what: "press and hold" });
    await waitFor("the gate to open", () => readGate(r.dir, "p")?.state === "open");
    r.checks.syncGate("p", { channelId: "general" });
    assert.deepEqual(r.notes.map((n) => [n.title, n.level]), [["Human check needed: p", "warn"]], "HQ picks up the pilot's call and pushes");
    assert.equal(r.checks.view("p").control, true);
    assert.equal((await p.answer(p.call("click", { x: 1, y: 1 }))).result.isError, true);
    assert.deepEqual(r.checks.done("p", "agent"), { ok: false, status: 403, error: "only the operator's page can say the check is done" });
    assert.deepEqual(r.checks.done("p", "operator"), { ok: true });
    const said = (await p.answer(waiting)).result.content[0].text;
    assert.match(said, /^HUMAN CHECK CLEARED: the operator has done it/);
    assert.equal(r.checks.controlling("p"), false, "the operator's control goes with the check");
    const after = p.toTools.length;
    p.call("click", { x: 1, y: 1 });
    assert.equal(p.toTools.length, after + 1, "and the pilot's click goes through again");
  } finally {
    r.dispose();
  }
});

test("the gate's proxy: the timeout is in code. Nobody does it, the wait comes back timed out, HQ tells the phone, the tools come back", async () => {
  const r = rig();
  let now = 10_000;
  const p = gateRig(r.dir, { now: () => now, timeoutMs: 60_000, holdMs: 5000 });
  try {
    const waiting = p.call("human_check", { action: "needed", what: "a CAPTCHA" });
    await waitFor("the gate to open", () => readGate(r.dir, "p")?.state === "open");
    now += 60_000;
    assert.match((await p.answer(waiting)).result.content[0].text, /^HUMAN CHECK TIMED OUT: nobody did it within 10 minutes, so that page is skipped/);
    r.checks.signal("p", { text: "x", at: 9_000 });
    assert.equal(r.checks.view("p").state, "none", "a marker older than the check's end doesn't reopen it");
    r.tick(0);
    // HQ learns of it from the gate, as its watcher would
    const g = readGate(r.dir, "p")!;
    assert.deepEqual([g.how, g.closedBy, g.skip?.step], ["timeout", "hq", "start"]);
    const before = p.toTools.length;
    assert.match((await p.answer(p.call("type", { text: "x" }))).result.content[0].text, /^Refused: the human check on this page timed out, so that page is skipped/);
    assert.equal(p.toTools.length, before, "the skip is in code: the page that timed out can't be acted on");
  } finally {
    r.dispose();
  }
});

test("the gate's proxy: the pilot's own 'cleared' counts only after it has looked, and a gate it can't read refuses", async () => {
  const dir = tmp();
  try {
    const p = gateRig(dir);
    p.call("human_check", { action: "needed", what: "x" });
    await waitFor("the gate to open", () => readGate(dir, "p")?.state === "open");
    assert.match((await p.answer(p.call("human_check", { action: "cleared" }))).result.content[0].text, /take a screenshot first/);
    assert.equal(readGate(dir, "p")!.state, "open");
    // a screenshot still on its way, then one that failed: neither is having looked
    const pending = p.call("screenshot");
    assert.match((await p.answer(p.call("human_check", { action: "cleared" }))).result.content[0].text, /take a screenshot first/, "not before it returns");
    p.shot(pending, false);
    assert.match((await p.answer(p.call("human_check", { action: "cleared" }))).result.content[0].text, /take a screenshot first/, "nor when it failed");
    p.g.fromTools(JSON.stringify({ jsonrpc: "2.0", id: p.call("screenshot"), error: { code: -32000, message: "the tool server fell over" } }));
    assert.equal(readGate(dir, "p")!.looked, undefined, "nor an error in its place");
    assert.equal(readGate(dir, "p")!.state, "open");
    p.shot(p.call("screenshot"), true);
    assert.match((await p.answer(p.call("human_check", { action: "cleared" }))).result.content[0].text, /^HUMAN CHECK CLEARED\. Your tools work again/);
    assert.deepEqual([readGate(dir, "p")!.how, readGate(dir, "p")!.closedBy], ["cleared", "pilot"]);
    const before = p.toTools.length;
    p.call("click", { x: 1, y: 1 });
    assert.equal(p.toTools.length, before + 1, "closed: the click goes");
    fs.writeFileSync(path.join(dir, "p.gate.json"), "{not json");
    assert.equal((await p.answer(p.call("click", { x: 1, y: 1 }))).result.isError, true, "a gate file that makes no sense is a closed door");
    fs.rmSync(path.join(dir, "p.gate.json"));
    fs.mkdirSync(path.join(dir, "p.gate.json"));
    assert.equal((await p.answer(p.call("click", { x: 1, y: 1 }))).result.isError, true, "and so is one that can't be read");
    assert.equal(p.toTools.length, before + 1);
    fs.rmSync(path.join(dir, "p.gate.json"), { recursive: true });
    p.call("click", { x: 1, y: 1 });
    assert.equal(p.toTools.length, before + 2, "no gate file at all: nothing was ever opened");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate's proxy: after a timeout the page is skipped in code; only going to another address through the address bar lets it on", async () => {
  const dir = tmp();
  let now = 10_000;
  // the page the browser shows, as its censor daemon would say
  let showing: string | undefined = "https://shop.example/cart";
  try {
    const p = gateRig(dir, { now: () => now, timeoutMs: 1000, holdMs: 5000, page: async () => showing });
    const waiting = p.call("human_check", { action: "needed", url: "https://shop.example/cart?x=1", what: "Turnstile" });
    await waitFor("the gate to open", () => readGate(dir, "p")?.state === "open");
    now += 1000;
    assert.match((await p.answer(waiting)).result.content[0].text, /^HUMAN CHECK TIMED OUT/);
    const sent = () => p.toTools.map((m) => m.params as { name: string; arguments: Record<string, unknown> });
    const before = p.toTools.length;
    const refused = async (name: string, args: object) => {
      const a = await p.answer(p.call(name, args));
      assert.equal(a.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(a.result.content[0].text, /https:\/\/shop\.example\/cart\?x=1 timed out, so that page is skipped/);
    };
    for (const [name, args] of [["click", { x: 1, y: 1 }], ["scroll", { delta: -3 }], ["type", { text: "hello" }], ["key", { keys: "enter" }], ["drag", {}], ["fill_credential", { name: "card" }]] as const) await refused(name, args);
    assert.equal(p.toTools.length, before, "nothing that could act on the page reached the tool server");
    p.call("screenshot");
    p.call("wait", { seconds: 2 });
    assert.equal(p.toTools.length, before + 2, "looking and waiting still go");
    // the one way on: focus the address bar, a different address, Enter. Each step counts only once the tool server says it worked
    const focus = p.call("key", { keys: "Control+L" });
    assert.equal(readGate(dir, "p")!.skip?.step, "start", "sent on, but not counted before its answer");
    await refused("type", { text: "other.example/menu" });
    p.done(focus, "failed");
    assert.equal(readGate(dir, "p")!.skip?.step, "start", "a key that failed moves nothing on");
    p.done(p.call("key", { keys: "Control+L" }), "error");
    assert.equal(readGate(dir, "p")!.skip?.step, "start", "nor one the tool server errored on");
    p.done(p.call("key", { keys: "Control+L" }));
    assert.equal(readGate(dir, "p")!.skip?.step, "focused");
    await waitFor("the page it was on noted", () => readGate(dir, "p")!.skip?.from === "https://shop.example/cart");
    await refused("click", { x: 1, y: 1 });
    await refused("type", { text: "shop.example/cart" });
    await refused("type", { text: "not an address" });
    const typing = p.call("type", { text: "other.example/menu" });
    await refused("key", { keys: "Return" });
    p.done(typing);
    assert.equal(readGate(dir, "p")!.skip?.step, "typed");
    // Enter worked, but the browser still shows the skipped page (the address went nowhere): the skip holds
    const enter = p.call("key", { keys: "Return" });
    assert.ok(readGate(dir, "p")!.skip, "not before its answer");
    p.done(enter);
    assert.equal(readGate(dir, "p")!.skip?.step, "entered");
    await sleep(60);
    assert.equal(readGate(dir, "p")!.skip?.step, "entered", "the browser shows the same page: still skipped");
    await refused("click", { x: 5, y: 5 });
    showing = undefined;
    p.call("screenshot");
    await sleep(60);
    assert.equal(readGate(dir, "p")!.skip?.step, "entered", "a page that can't be told isn't another page");
    // the other page shows: the skip ends, and the pilot acts again
    showing = "https://other.example/menu";
    p.call("wait", { seconds: 1 });
    await waitFor("the skip to end", () => readGate(dir, "p")!.skip === undefined);
    assert.deepEqual(sent().slice(before + 2).map((c) => c.name), ["key", "key", "key", "type", "key", "screenshot", "wait"]);
    p.call("click", { x: 5, y: 5 });
    assert.equal(sent().at(-1)!.name, "click", "and the pilot acts again");

    // a newer check on the same page doesn't let it out, and a typed newline counts as Enter, once it has worked and another page shows
    closeGate(dir, "p", { how: "timeout", by: "hq", now, epoch: openGate(dir, "p", { by: "pilot", now, url: "https://a.example/", timeoutMs: 1 })!.epoch });
    openGate(dir, "p", { by: "pilot", now, timeoutMs: 60_000 });
    closeGate(dir, "p", { how: "cleared", by: "pilot", now });
    assert.equal(readGate(dir, "p")!.skip?.url, "https://a.example/", "the pilot's own 'cleared' of a newer check keeps the skip");
    showing = "https://a.example/";
    p.done(p.call("key", { keys: "alt+d" }));
    const typed = p.call("type", { text: "https://b.example/\n" });
    assert.equal(readGate(dir, "p")!.skip?.step, "focused");
    p.done(typed);
    await sleep(60);
    assert.equal(readGate(dir, "p")!.skip?.step, "entered", "still on a.example");
    showing = "https://b.example/";
    p.call("screenshot");
    await waitFor("the skip to end", () => readGate(dir, "p")!.skip === undefined);
    // the operator's Done ends a skip
    closeGate(dir, "p", { how: "timeout", by: "hq", now, epoch: openGate(dir, "p", { by: "pilot", now, timeoutMs: 1 })!.epoch });
    assert.ok(readGate(dir, "p")!.skip);
    closeGate(dir, "p", { how: "cleared", by: "operator", now, epoch: openGate(dir, "p", { by: "hq", now, timeoutMs: 60_000 })!.epoch });
    assert.equal(readGate(dir, "p")!.skip, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the MCP config: the desktop server is reached only through the proxy, once; no desktop server is an error", () => {
  const o = { node: "/n", script: "/g.ts", dir: "/d", session: "s" };
  const c = gatedMcpConfig({ mcpServers: { desktop: { command: "node", args: ["/m.mjs", "s"], env: { A: "1" } } } }, o) as { mcpServers: { desktop: { command: string; args: string[]; env: Record<string, string> } } };
  assert.deepEqual(c.mcpServers.desktop, { command: "/n", args: ["/g.ts", "proxy", "--dir", "/d", "--session", "s", "--", "node", "/m.mjs", "s"], env: { A: "1" } });
  assert.deepEqual(gatedMcpConfig(c, o), c, "not twice");
  assert.throws(() => gatedMcpConfig({ mcpServers: {} }, o), /no desktop server/);
});

/** A tool server with the deployed one's tools, recording each call. */
const FAKE_TOOLS = (record: string) => `
const fs = require("node:fs"), rl = require("node:readline");
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") return say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  if (m.method === "tools/list") return say({ jsonrpc: "2.0", id: m.id, result: { tools: ["screenshot", "click", "drag", "scroll", "type", "key", "wait", "list_credentials", "fill_credential"].map((name) => ({ name, inputSchema: { type: "object" } })) } });
  if (m.method === "tools/call") {
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(m.params) + "\\n");
    return say({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "done " + m.params.name }] } });
  }
});
`;

/** A claude that speaks MCP to the desktop server its config names, and works through a human check. */
const MCP_CLAUDE = (record: string, gateFile: string) => `
const fs = require("node:fs"), rl = require("node:readline"), { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const d = config.mcpServers.desktop;
const server = spawn(d.command, d.args, { env: { ...process.env, ...(d.env || {}) }, stdio: ["pipe", "pipe", "inherit"] });
const waiting = new Map();
rl.createInterface({ input: server.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
let n = 0;
const ask = (method, params) => new Promise((res) => { const id = ++n; waiting.set(id, res); server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
const tool = async (name, args = {}) => { const m = await ask("tools/call", { name, arguments: args }); return { text: m.result.content[0].text, error: !!m.result.isError }; };
(async () => {
  const out = { config: d, steps: [] };
  await ask("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
  out.tools = (await ask("tools/list", {})).result.tools.map((t) => t.name);
  out.steps.push(["click", await tool("click", { x: 5, y: 6 })]);
  out.steps.push(["human_check", await tool("human_check", { action: "needed", url: "https://shop.example/", what: "Verify you are human" })]);
  out.steps.push(["click", await tool("click", { x: 7, y: 8 })]);
  out.steps.push(["wait", await tool("wait", { seconds: 20 })]);
  out.steps.push(["screenshot", await tool("screenshot")]);
  fs.writeFileSync(${JSON.stringify(gateFile)} + ".asked", "1");
  for (let i = 0; i < 200; i++) {
    const w = await tool("human_check", { action: "wait" });
    if (!w.text.startsWith("HUMAN CHECK STILL OPEN")) { out.steps.push(["human_check", w]); break; }
  }
  out.steps.push(["click", await tool("click", { x: 9, y: 10 })]);
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(out));
  server.stdin.end();
})();
`;

test("end to end through the real processes: prepare's claude rewrites the config, the proxy gates the tool server, Done resumes it", async () => {
  const r = rig();
  const root = tmp();
  try {
    const bin = path.join(root, "bin"), runDir = path.join(root, "run"), record = path.join(root, "claude.json"), calls = path.join(root, "calls.jsonl");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    const tools = path.join(root, "tools.cjs");
    fs.writeFileSync(tools, FAKE_TOOLS(calls));
    fs.writeFileSync(path.join(bin, "claude"), `#!${process.execPath}\n${MCP_CLAUDE(record, path.join(r.dir, "gate-e2e.gate.json"))}`, { mode: 0o755 });
    const goal = path.join(runDir, "gate-e2e-goal.txt");
    fs.writeFileSync(goal, "The goal:\nShop\n");
    const shim = prepare({ session: "gate-e2e", goal, logDir: r.dir, runDir, pathVar: `${bin}:${process.env.PATH}`, node: process.execPath, script: GATE_SCRIPT, now: Date.now() });
    // what the runner writes and passes
    const mcp = path.join(runDir, "mcp.json");
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { desktop: { command: process.execPath, args: [tools, "gate-e2e"] } } }));
    const child = spawn(path.join(shim, "claude"), ["-p", "Goal: x", "--strict-mcp-config", "--mcp-config", mcp], { env: { ...process.env, HQ_PILOT_GATE_HOLD_MS: "200", HQ_PILOT_GATE_POLL_MS: "20" }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((res) => child.on("exit", res));
    await waitFor("the pilot to have asked and looked", () => fs.existsSync(path.join(r.dir, "gate-e2e.gate.json.asked")), { timeout: 30_000, logs: () => stderr });
    // the watcher's part: the gate the pilot opened becomes a check HQ shows and pushes; then the operator says it's done
    r.checks.syncGate("gate-e2e");
    assert.equal(r.checks.view("gate-e2e").state, "needed");
    assert.deepEqual(r.checks.done("gate-e2e", "operator"), { ok: true });
    assert.equal(await exited, 0, stderr);
    const out = JSON.parse(fs.readFileSync(record, "utf8")) as { config: { command: string; args: string[] }; tools: string[]; steps: Array<[string, { text: string; error: boolean }]> };
    assert.equal(out.config.command, process.execPath);
    assert.deepEqual(out.config.args.slice(0, 2), [GATE_SCRIPT, "proxy"], "the desktop server is the proxy");
    assert.ok(out.tools.includes("human_check"));
    const words = out.steps.map(([name, s]) => [name, s.error, s.text.slice(0, 30)]);
    assert.deepEqual(words, [
      ["click", false, "done click"],
      ["human_check", false, "HUMAN CHECK STILL OPEN: the op"],
      ["click", true, "Refused: a human check is open"],
      ["wait", false, "done wait"],
      ["screenshot", false, "done screenshot"],
      ["human_check", false, "HUMAN CHECK CLEARED: the opera"],
      ["click", false, "done click"],
    ]);
    const reached = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; arguments: { seconds?: number; x?: number } });
    assert.deepEqual(reached.map((c) => c.name), ["click", "wait", "screenshot", "click"], "the refused click never reached the tool server");
    assert.equal(reached[1].arguments.seconds, WAIT_CAP_S);
    assert.deepEqual([reached[0].arguments.x, reached[3].arguments.x], [5, 9]);
    assert.ok(fs.existsSync(path.join(r.dir, "gate-e2e.gate-proxy")), "the proxy said it was up");
  } finally {
    r.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const RUNNER = path.join(os.homedir(), "cua-win/pilot.mjs");
test("the real runner, started by pilot-launch.sh, runs our claude, and the claude after it sees a gated desktop server", { skip: fs.existsSync(RUNNER) ? false : "no ~/cua-win/pilot.mjs here" }, () => {
  const root = tmp();
  try {
    const bin = path.join(root, "bin"), runDir = path.join(root, "run"), data = path.join(root, "data"), record = path.join(root, "claude.json");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    fs.writeFileSync(
      path.join(bin, "claude"),
      `#!${process.execPath}\nconst fs = require("node:fs"); const a = process.argv.slice(2);\nfs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: a, mcp: JSON.parse(fs.readFileSync(a[a.indexOf("--mcp-config") + 1], "utf8")) }));\nconsole.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, duration_ms: 1 }));\n`,
      { mode: 0o755 },
    );
    const goal = path.join(runDir, "gated-goal.txt"), pid = path.join(runDir, "gated.pilot.pid"), out = path.join(runDir, "gated.out");
    fs.writeFileSync(goal, "The goal:\nLook\n");
    const env = { HOME: os.homedir(), USER: "someone", PATH: `${bin}:${process.env.PATH}`, HQ_DATA_DIR: data, HQ_PILOT_SOCKET: path.join(root, "no.sock"), HQ_PILOT_SCRIPT: RUNNER, HQ_PILOT_LOG_DIR: path.join(data, "pilot-logs"), HQ_PILOT_NODE: process.execPath };
    const ran = spawnSync("bash", [PILOT_LAUNCH, "gated", goal, pid, out], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(ran.status, 0, fs.existsSync(`${out}.err`) ? fs.readFileSync(`${out}.err`, "utf8") : ran.stderr);
    const seen = JSON.parse(fs.readFileSync(record, "utf8")) as { argv: string[]; mcp: { mcpServers: { desktop: { command: string; args: string[] } } } };
    assert.ok(seen.argv[seen.argv.indexOf("-p") + 1].includes(PILOT_HUMAN_CHECK_RULES.slice(0, 60)), "the goal it was given has the rules");
    const d = seen.mcp.mcpServers.desktop;
    assert.deepEqual([d.command, d.args[0], d.args[1]], [process.execPath, GATE_SCRIPT, "proxy"]);
    assert.equal(d.args.at(-1), "gated", "and the real tool server after it, for this session");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── the state machine ──

test("signal → push and an [event], gate open → control on → input reaches the VM → cleared → gate and control off, input refused", async () => {
  const r = rig();
  try {
    assert.equal(r.checks.controlling("shop"), false);
    r.checks.signal("Shop", { url: "https://shop.example/", text: "Cloudflare box" }, { channelId: "general" });
    assert.equal(readGate(r.dir, "shop")!.state, "open", "a marker in the log opens the gate too");
    assert.deepEqual(r.notes.map((n) => [n.title, n.level]), [["Human check needed: shop", "warn"]]);
    assert.match(r.notes[0].body, /Take control/);
    assert.match(r.notes[0].body, /Open on PC/);
    assert.equal(r.told.length, 1);
    assert.equal(r.told[0].channelId, "general");
    assert.match(r.told[0].text, /Never try to pass the check yourself/);
    const view = r.checks.view("shop");
    assert.equal(view.state, "needed");
    assert.equal(view.control, true);
    assert.equal(view.until, r.now() + HANDOFF_TIMEOUT_MS);

    r.checks.signal("shop", { url: "https://shop.example/", text: "Cloudflare box" });
    assert.equal(r.notes.length, 1, "said again while it waits: no second push");

    assert.deepEqual(await r.checks.input("shop", click, "operator"), { ok: true });
    assert.deepEqual(r.sent.map(({ session, input }) => ({ session, input })), [{ session: "shop", input: { kind: "click", x: 640, y: 400, button: "left", double: false } }]);
    assert.equal(r.tokens.get("shop"), r.sent[0].epoch, "the machine's side was told the epoch it may act under, and the input carried it");
    r.tick(1000);
    assert.deepEqual(await r.checks.input("shop", { kind: "type", text: "ab12" }, "operator"), { ok: true });
    const typed = r.audit.find((e) => e.event === "input" && e.kind === "type")!;
    assert.equal(typed.length, 4);
    assert.ok(!JSON.stringify(r.audit).includes("ab12"), "typed text is logged by its length only");

    r.checks.clear("shop", "cleared");
    assert.equal(readGate(r.dir, "shop")!.state, "closed");
    assert.equal(r.checks.controlling("shop"), false);
    assert.ok(r.tokens.has("shop") && r.tokens.get("shop") === undefined, "and its token revoked");
    assert.equal(r.checks.view("shop").last?.how, "cleared");
    const refused = await r.checks.input("shop", click, "operator");
    assert.equal((refused as { status: number }).status, 409);
    assert.equal(r.sent.length, 2, "nothing more reached the VM");
    assert.deepEqual(events(r), ["needed", "input", "input-sent", "input", "input-sent", "cleared", "input-refused"]);
  } finally {
    r.dispose();
  }
});

test("timeout: nobody did it, so the gate and control close by themselves, the phone and G.A.R.T.H. hear, and input is refused", async () => {
  const r = rig();
  try {
    r.checks.signal("t1", { url: "https://a.example/", text: "a CAPTCHA" });
    r.tick(HANDOFF_TIMEOUT_MS - 1);
    assert.equal(r.checks.controlling("t1"), true);
    r.tick(1);
    assert.equal(r.checks.controlling("t1"), false);
    assert.equal(r.checks.view("t1").last?.how, "timeout");
    assert.equal(readGate(r.dir, "t1")!.how, "timeout");
    assert.deepEqual(r.notes.map((n) => [n.title, n.level]), [["Human check needed: t1", "warn"], ["Human check timed out: t1", "info"]]);
    assert.match(r.told.at(-1)!.text, /timed out/);
    assert.equal((await r.checks.input("t1", click, "operator")).ok, false);
    assert.equal(r.sent.length, 0);
  } finally {
    r.dispose();
  }
});

test("input is refused from a guest, an agent or the car, even mid-check; and out of a check; and when malformed", async () => {
  const r = rig();
  try {
    for (const who of ["guest", "agent", "car"] as const) {
      const res = await r.checks.input("s", click, who);
      assert.deepEqual([res.ok, (res as { status: number }).status], [false, 403], who);
    }
    assert.equal(((await r.checks.input("s", click, "operator")) as { status: number }).status, 409, "no check, no control");
    assert.equal((r.checks.hold("s", true, "operator") as { status: number }).status, 409, "and no Take control without one either");
    assert.equal(((await r.checks.input("s", click, "operator")) as { status: number }).status, 409);
    r.checks.signal("s", { text: "a check" });
    for (const who of ["guest", "agent", "car"] as const) {
      assert.equal(((await r.checks.input("s", click, who)) as { status: number }).status, 403, who);
      assert.equal(((await r.checks.input("s", { kind: "up" }, who)) as { status: number }).status, 403, `${who} can't release either`);
      assert.equal(r.checks.hold("s", true, who).ok, false, `${who} can't take control`);
      assert.equal(r.checks.done("s", who).ok, false, `${who} can't say it's done`);
      assert.equal(((await r.checks.openConsole("s", who)) as { status: number }).status, 403, `${who} can't open the console`);
    }
    for (const bad of [null, {}, { kind: "click", x: -1, y: 2 }, { kind: "click", x: 1.5, y: 2 }, { kind: "click", x: 1, y: 2, button: "middle" }, { kind: "down", x: 1 }, { kind: "key", keys: "win+r" }, { kind: "key", keys: "ctrl+alt+delete+x" }, { kind: "key", keys: "ctrl+ctrl+a" }, { kind: "type", text: "-Op screenshot" }, { kind: "type", text: "x".repeat(65) }, { kind: "type", text: 'a"b' }, { kind: "type", text: "a\nb" }, { kind: "drag" }]) {
      assert.equal(((await r.checks.input("s", bad, "operator")) as { status: number }).status, 400, JSON.stringify(bad));
    }
    assert.equal(r.sent.length, 0);
  } finally {
    r.dispose();
  }
});

test("the rate limit: a few a second and a minute's worth, then 429", async () => {
  const r = rig();
  try {
    r.checks.signal("fast", { text: "x" });
    const answers = [];
    for (let i = 0; i < HANDOFF_RATE.perSecond + 2; i++) answers.push(await r.checks.input("fast", click, "operator"));
    assert.equal(answers.filter((a) => a.ok).length, HANDOFF_RATE.perSecond);
    assert.equal((answers.at(-1) as { status: number }).status, 429);
    for (let i = 0; i < 30; i++) {
      r.tick(1000);
      for (let j = 0; j < 3; j++) await r.checks.input("fast", click, "operator");
    }
    assert.ok(r.sent.length <= HANDOFF_RATE.perMinute, String(r.sent.length));
  } finally {
    r.dispose();
  }
});

test("an input that fails on the machine says so, is logged, and the next one still goes", async () => {
  const r = rig({ failSend: true });
  try {
    r.checks.signal("f", { text: "x" });
    const res = await r.checks.input("f", click, "operator");
    assert.deepEqual([res.ok, (res as { status: number }).status], [false, 502]);
    assert.equal(r.audit.at(-1)!.event, "input-failed");
  } finally {
    r.dispose();
  }
});

// ── the control epoch ──

test("the epoch: inputs queued or on their way when the check clears are dropped at the last look, not sent", async () => {
  const r = rig();
  try {
    r.checks.signal("q", { text: "x" });
    r.hold();
    const first = r.checks.input("q", click, "operator");
    const second = r.checks.input("q", { kind: "key", keys: "enter" }, "operator");
    await sleep(5);
    r.checks.clear("q", "cleared");
    r.letGo();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.ok, (a as { status: number }).status, b.ok, (b as { status: number }).status], [false, 409, false, 409]);
    assert.equal(r.sent.length, 0, "neither reached the VM");
    assert.deepEqual(r.audit.filter((e) => String(e.event).startsWith("input")).map((e) => e.event), ["input", "input-dropped", "input-dropped"], "the one already on its way was recorded, then dropped at the point of sending; the queued one never got that far");
  } finally {
    r.dispose();
  }
});

test("the epoch: control off and on again doesn't revive an input from before; a timed-out check doesn't either", async () => {
  const r = rig();
  try {
    r.checks.signal("e", { text: "x" });
    r.hold();
    const stale = r.checks.input("e", click, "operator");
    await sleep(5);
    r.checks.hold("e", false, "operator");
    r.checks.hold("e", true, "operator");
    assert.equal(r.checks.controlling("e"), true, "control is on again");
    r.letGo();
    assert.equal(((await stale) as { status: number }).status, 409);
    assert.equal(r.sent.length, 0);
    assert.equal((await r.checks.input("e", click, "operator")).ok, true, "a new one, allowed under the new epoch, goes");

    r.hold();
    const late = r.checks.input("e", click, "operator");
    await sleep(5);
    r.tick(HANDOFF_TIMEOUT_MS);
    r.letGo();
    assert.equal(((await late) as { status: number }).status, 409);
    assert.equal(r.sent.length, 1);
  } finally {
    r.dispose();
  }
});

/**
 * A stand-in for handoff-input.ps1, keeping its protocol: "ready", then for each line the same steps the real one takes (pointer move,
 * button, key...), each but a let-go only after reading -ControlFile and finding "on <the line's epoch>", else "err revoked" and the
 * rest of the line undone; and, as the real one, nothing once the runner -AliveFile names ("<pid> <start time>") is no longer running,
 * looked at by PID in -ProcDir (default /proc), after which it lets go and exits. FAKE_WORKER_RELEASE_HANG_MS makes each let-go call at
 * its input's end hang that long, cut off at its deadline as the real one's are. Records each line, the steps it did, and whether the audit file had the line first. FAKE_WORKER_STEP_MS waits
 * between steps, so a test can revoke mid-line. FAKE_WORKER_RELEASE_FAILS makes that many button let-go calls fail, as a device
 * refusing them would: then, as the real one, the button stays held, the failure is said as one, and it's tried again, bounded.
 */
const FAKE_WORKER = (record: string, auditFile: string) => `#!${process.execPath}
const fs = require("node:fs"), rl = require("node:readline");
const argv = process.argv.slice(2);
const control = argv[argv.indexOf("-ControlFile") + 1];
const aliveFile = argv.indexOf("-AliveFile") >= 0 ? argv[argv.indexOf("-AliveFile") + 1] : undefined;
const rec = (o) => fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(o) + "\\n");
rec({ started: argv });
const procDir = argv.indexOf("-ProcDir") >= 0 ? argv[argv.indexOf("-ProcDir") + 1] : "/proc";
// as the real one: the file names "<pid> <start time>", and that process is there now, not a zombie, with that start time
const runnerAlive = () => {
  try {
    const p = fs.readFileSync(aliveFile, "utf8").trim().split(" ");
    if (p.length !== 2 || !/^\\d+$/.test(p[0]) || !/^\\d+$/.test(p[1])) return false;
    const stat = fs.readFileSync(procDir + "/" + p[0] + "/stat", "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
    return f.length > 19 && !["Z", "X", "x"].includes(f[0]) && f[19] === p[1];
  } catch { return false; }
};
if (!runnerAlive()) { console.log("fail the pilot's runner isn't running"); process.exit(1); }
console.log("ready");
const stepMs = Number(process.env.FAKE_WORKER_STEP_MS || 0);
let releaseFails = Number(process.env.FAKE_WORKER_RELEASE_FAILS || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plan = (m) => m.op === "click" ? ["move", "click", ...(m.double ? ["click"] : [])] : m.op === "down" ? ["move", "press"] : m.op === "up" ? ["release"]
  : m.op === "key" ? [...(m.mods || []).map((k) => "mod " + k), "key", ...(m.mods || []).map((k) => "unmod " + k).reverse()] : ["type"];
const letGo = (s) => s === "release" || s.startsWith("unmod");
// as the real one: the runner alive, then "on <epoch> <until>", and past until is off by this worker's own clock
const allowed = (epoch) => {
  if (!runnerAlive()) return false;
  let t = "";
  try { t = fs.readFileSync(control, "utf8").trim(); } catch {}
  const p = t.split(" ");
  return typeof epoch === "number" && p.length === 3 && p[0] === "on" && p[1] === String(epoch) && Date.now() < Number(p[2]);
};
// as the real one's LetGo: 3 quick tries; up only once the device said so; a failed round said as a failure, the button kept
const TRIES = 3, ROUNDS = 5;
const held = new Map(); // button -> { rounds, next }
const release = (b, why) => {
  for (let i = 0; i < TRIES; i++) {
    if (releaseFails > 0) { releaseFails--; rec({ releaseCall: b, ok: false }); continue; }
    rec({ releaseCall: b, ok: true });
    held.delete(b);
    console.error("released button " + b + " (" + why + ")");
    rec({ released: b, why, at: Date.now() });
    return true;
  }
  return releaseFailed(b, why);
};
// as the real one at its input's end: each call with its own deadline (CALL_MS, or less if until comes first), the waits counted too
const hangMs = Number(process.env.FAKE_WORKER_RELEASE_HANG_MS || 0);
const CALL_MS = 700;
const releaseWithin = async (b, why, until) => {
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(100);
    const ms = Math.min(CALL_MS, until - Date.now());
    if (ms <= 0) break;
    if (hangMs) {
      await sleep(Math.min(hangMs, ms));
      if (hangMs >= ms) { rec({ releaseCall: b, ok: false, timedOut: ms }); continue; }
    }
    if (releaseFails > 0) { releaseFails--; rec({ releaseCall: b, ok: false }); continue; }
    rec({ releaseCall: b, ok: true });
    held.delete(b);
    console.error("released button " + b + " (" + why + ")");
    rec({ released: b, why, at: Date.now() });
    return true;
  }
  return releaseFailed(b, why);
};
const releaseFailed = (b, why) => {
  const h = held.get(b);
  h.rounds++;
  h.next = Date.now() + 500;
  console.error("release of button " + b + " failed (" + why + ", round " + h.rounds + " of " + ROUNDS + "): device said no; " + (h.rounds < ROUNDS ? "trying again" : "giving up"));
  return false;
};
let queue = Promise.resolve();
const loop = setInterval(() => (queue = queue.then(() => {
  if (!runnerAlive()) { clearInterval(loop); console.error("the pilot's runner has gone: stopping"); return finish(); }
  for (const [b, h] of held) if (h.next && Date.now() >= h.next && h.rounds < ROUNDS) release(b, "retry");
})), 50);
rl.createInterface({ input: process.stdin }).on("line", (l) => (queue = queue.then(async () => {
  const m = JSON.parse(l);
  fs.appendFileSync(${JSON.stringify(record)} + ".got", m.op + "\\n");
  let audited = false;
  try { audited = fs.readFileSync(${JSON.stringify(auditFile)}, "utf8").trim().split("\\n").map((x) => JSON.parse(x)).some((e) => e.event === "input" && e.kind === m.op); } catch {}
  // a button up only for a press of ours still held, and said on stderr
  if (m.op === "up" && !held.has(m.button)) {
    rec({ ...m, audited, steps: [], refused: true });
    return console.log("err that button is not held down by a press of ours");
  }
  if ((m.op === "down" && held.size) || (m.op === "click" && held.has(m.button))) {
    rec({ ...m, audited, steps: [], refused: true });
    return console.log("err a button is already held down");
  }
  const steps = [];
  let revoked = false, failed = false;
  for (const s of plan(m)) {
    // letting go needs no token: a modifier only if it went down
    if (letGo(s)) {
      if (s === "release") { held.get(m.button).rounds = 0; if (release(m.button, "asked")) steps.push(s); else failed = true; }
      else if (steps.includes("mod " + s.slice(6))) steps.push(s);
      continue;
    }
    if (revoked) continue;
    if (steps.length && stepMs) await sleep(stepMs);
    if (!allowed(m.epoch)) { revoked = true; continue; }
    steps.push(s);
    if (s === "press") held.set(m.button, { rounds: 0 });
  }
  rec({ ...m, audited, steps });
  console.log(failed ? "err release of button " + m.button + " failed; it is still held, and the worker tries again" : revoked ? "err revoked" : "ok");
})));
// its input ends (or the runner's gone): it lets go of what it holds, retrying a failed one, says what happened, and goes
let finishing = false;
const finish = async () => {
  if (finishing) return;
  finishing = true;
  // within one cleanup budget, as the real one's $CleanupMs
  const until = Date.now() + 3000;
  for (const b of [...held.keys()]) {
    held.get(b).rounds = 0;
    for (let r = 0; r < 3; r++) {
      if (r) await sleep(150);
      if (Date.now() >= until) break;
      if (await releaseWithin(b, "input ended", until)) break;
    }
  }
  if (held.size) { console.error("exiting with button(s) " + [...held.keys()].join(", ") + " still down: every let-go failed or ran out of the 3000 ms cleanup budget"); rec({ exitStillDown: [...held.keys()] }); process.exit(3); }
  process.exit(0);
};
process.stdin.on("end", () => (queue = queue.then(finish)));
`;
/** The runner's word that it lives, as pilot-launch.sh writes it, for a worker started without a launcher. */
const markAlive = (dir: string, session: string, pid = process.pid) => {
  fs.mkdirSync(path.dirname(aliveFile(dir, session)), { recursive: true });
  fs.writeFileSync(aliveFile(dir, session), `${pid} ${startTimeOf(pid)}\n`);
};
/** A process's start time, field 22 of /proc/<pid>/stat, as pilot-launch.sh records it. */
const startTimeOf = (pid: number) => {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[19];
};
const recorded = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);

test("the worker host: one line at a time, the last look right before it's written, and a false one writes nothing", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker");
  fs.writeFileSync(fake, FAKE_WORKER(record, path.join(root, "none")), { mode: 0o755 });
  const token = path.join(root, "token");
  writeControlToken(token, { epoch: 5, deadline: Date.now() + 60_000 });
  markAlive(root, "w");
  const alive = aliveFile(root, "w");
  const workers = new HandoffWorkers({ start: (s) => spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", token, "-AliveFile", alive], { stdio: ["pipe", "pipe", "pipe"] }) });
  try {
    await workers.send("w", { kind: "click", x: 3, y: 4, button: "right", double: false }, () => true, 5);
    await assert.rejects(workers.send("w", { kind: "key", keys: "ctrl+a" }, () => false, 5), HandoffDropped);
    await workers.send("w", { kind: "key", keys: "ctrl+a" }, () => true, 5);
    const lines = recorded(record);
    assert.deepEqual(lines[0].started, ["-Name", "w", "-MaxHoldMs", "20000", "-ControlFile", token, "-AliveFile", alive]);
    assert.deepEqual(lines.slice(1).map(({ audited: _a, ...l }) => l), [{ op: "click", x: 3, y: 4, button: 2, double: false, epoch: 5, steps: ["move", "click"] }, { op: "key", mods: [0x11], code: 0x41, epoch: 5, steps: ["mod 17", "key", "unmod 17"] }], "the dropped one never reached it");
    // an epoch the token doesn't name: the worker itself does nothing, and HQ takes it as dropped
    await assert.rejects(workers.send("w", { kind: "click", x: 1, y: 1, button: "left", double: false }, () => true, 4), HandoffDropped);
    assert.deepEqual(recorded(record).at(-1)!.steps, []);
    assert.deepEqual(workerLine({ kind: "down", x: 1, y: 2, button: "left" }), { op: "down", x: 1, y: 2, button: 1 });
    assert.deepEqual(workerLine({ kind: "up", button: "left" }), { op: "up", button: 1 });
    assert.deepEqual(workerLine({ kind: "type", text: "ab 12" }), { op: "type", text: "ab 12" });
    assert.deepEqual(parseHandoffInput({ kind: "key", keys: "Shift+Tab" }), { kind: "key", keys: "shift+tab" });
  } finally {
    workers.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the worker enforces the epoch itself: control revoked between a click's pointer move and its button stops the click there", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), auditFile = path.join(root, "logs", "_handoff-audit.jsonl");
  fs.writeFileSync(fake, FAKE_WORKER(record, auditFile), { mode: 0o755 });
  const saved = { cmd: process.env.HQ_HANDOFF_WORKER_CMD, step: process.env.FAKE_WORKER_STEP_MS };
  process.env.HQ_HANDOFF_WORKER_CMD = fake;
  process.env.FAKE_WORKER_STEP_MS = "400";
  try {
    const host = realHandoffHost({ notify: () => {}, tellGarth: () => {}, auditFile });
    const checks = new HumanChecks(host, { gateDir: path.join(root, "logs") });
    markAlive(path.join(root, "logs"), "rv");
    checks.signal("rv", { text: "x" });
    const token = path.join(root, "logs", "_handoff-control", "rv");
    assert.match(fs.readFileSync(token, "utf8"), /^on \d+ \d+\n$/, "control on: the token names its epoch and until when");
    // the click is written to the worker, which moves the pointer and then, 400 ms on, would press the button
    const clicking = checks.input("rv", { kind: "click", x: 7, y: 8 }, "operator");
    await waitFor("the worker to have the click", () => fs.existsSync(`${record}.got`) && fs.readFileSync(`${record}.got`, "utf8").includes("click"), { timeout: 10_000 });
    await sleep(150);
    // the check clears meanwhile: HQ revokes the token at once
    checks.clear("rv", "cleared");
    assert.equal(fs.readFileSync(token, "utf8"), "off\n");
    const res = await clicking;
    assert.deepEqual([res.ok, (res as { status: number }).status], [false, 409]);
    const line = recorded(record).find((l) => l.op === "click")!;
    assert.deepEqual(line.steps, ["move"], "the pointer moved, the button never went down");
    assert.ok(checks.view("rv").state === "none");
  } finally {
    for (const [k, v] of [["HQ_HANDOFF_WORKER_CMD", saved.cmd], ["FAKE_WORKER_STEP_MS", saved.step]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the worker stops mid-click with no HQ sweep: when the pilot's proxy closes the gate, and when the deadline passes by its own clock", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), auditFile = path.join(root, "logs", "_handoff-audit.jsonl"), logs = path.join(root, "logs");
  fs.writeFileSync(fake, FAKE_WORKER(record, auditFile), { mode: 0o755 });
  const saved = { cmd: process.env.HQ_HANDOFF_WORKER_CMD, step: process.env.FAKE_WORKER_STEP_MS };
  process.env.HQ_HANDOFF_WORKER_CMD = fake;
  process.env.FAKE_WORKER_STEP_MS = "400";
  const host = realHandoffHost({ notify: () => {}, tellGarth: () => {}, auditFile });
  try {
    const checks = new HumanChecks(host, { gateDir: logs, timeoutMs: 60_000 });
    const clicks = () => recorded(record).filter((l) => l.op === "click");
    markAlive(logs, "px");
    markAlive(logs, "dl");
    // the gate closed by the pilot's own "cleared", in its proxy: HQ doesn't hear of it until it next looks, but the token goes with it
    checks.signal("px", { text: "x" });
    const clicking = checks.input("px", { kind: "click", x: 1, y: 2 }, "operator");
    await waitFor("the worker to have the click", () => fs.existsSync(`${record}.got`) && fs.readFileSync(`${record}.got`, "utf8").includes("click"), { timeout: 10_000 });
    await sleep(150);
    updateGate(logs, "px", (g) => g && { ...g, looked: true });
    closeGate(logs, "px", { how: "cleared", by: "pilot", now: Date.now() });
    assert.equal(fs.readFileSync(controlFile(logs, "px"), "utf8"), "off\n", "revoked as the gate closed, before HQ has looked");
    assert.equal(((await clicking) as { status: number }).status, 409);
    assert.deepEqual(clicks().at(-1)!.steps, ["move"], "the button never went down");

    // the deadline: HQ never looks again, the token still says on, and the worker's own clock stops the click
    const timed = new HumanChecks(host, { gateDir: logs, timeoutMs: 1500 });
    timed.signal("dl", { text: "x" });
    await timed.input("dl", { kind: "click", x: 1, y: 1 }, "operator"); // the worker is up
    const until = timed.view("dl").until!;
    await sleep(Math.max(0, until - Date.now() - 200));
    const late = timed.input("dl", { kind: "click", x: 3, y: 4 }, "operator");
    assert.equal(((await late) as { status: number }).status, 409);
    assert.match(fs.readFileSync(controlFile(logs, "dl"), "utf8"), /^on \d+ \d+\n$/, "nobody revoked it");
    assert.deepEqual(clicks().at(-1)!.steps, ["move"], "past its deadline the worker did nothing more");
  } finally {
    host.stop("px", "done");
    host.stop("dl", "done");
    for (const [k, v] of [["HQ_HANDOFF_WORKER_CMD", saved.cmd], ["FAKE_WORKER_STEP_MS", saved.step]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stopping a worker: its input ends and it lets go of a held button before anything is killed; one that won't go is killed after the wait", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), token = path.join(root, "token");
  fs.writeFileSync(fake, FAKE_WORKER(record, path.join(root, "none")), { mode: 0o755 });
  writeControlToken(token, { epoch: 2, deadline: Date.now() + 60_000 });
  markAlive(root, "h");
  const kills: Array<{ at: number }> = [];
  const workers = new HandoffWorkers({
    exitWaitMs: 2000,
    start: (s) => {
      const child = spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", token, "-AliveFile", aliveFile(root, s)], { stdio: ["pipe", "pipe", "pipe"] });
      const kill = child.kill.bind(child);
      child.kill = (sig?: NodeJS.Signals | number) => (kills.push({ at: Date.now() }), kill(sig));
      return child;
    },
  });
  try {
    await workers.send("h", { kind: "down", x: 1, y: 1, button: "left" }, () => true, 2);
    // an up for a button nobody pressed is refused by the worker, and nothing is let go
    await assert.rejects(workers.send("h", { kind: "up", button: "right" }, () => true, 2), /not held down by a press of ours/);
    await workers.stop("h", "a release couldn't be audited");
    const released = recorded(record).find((l) => l.released !== undefined);
    assert.deepEqual([released?.released, released?.why], [1, "input ended"], "the held button was let go by the worker itself");
    assert.equal(kills.length, 0, "and it went by itself, so nothing was killed");

    // a worker that ignores the end of its input: killed, but only after the wait
    const stubborn = path.join(root, "stubborn");
    fs.writeFileSync(stubborn, `#!${process.execPath}\nconsole.log("ready"); process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const slow = new HandoffWorkers({
      exitWaitMs: 300,
      start: () => {
        const child = spawn(stubborn, [], { stdio: ["pipe", "pipe", "pipe"] });
        const kill = child.kill.bind(child);
        child.kill = (sig?: NodeJS.Signals | number) => (kills.push({ at: Date.now() }), kill(sig));
        return child;
      },
    });
    // started and up; this one is dropped at the last look, so nothing is written to it
    await assert.rejects(slow.send("s", { kind: "click", x: 1, y: 1, button: "left", double: false }, () => false, 1), HandoffDropped);
    const t0 = Date.now();
    await slow.stop("s", "test");
    assert.equal(kills.length, 1);
    assert.ok(kills[0].at - t0 >= 250, `killed only after the wait (${kills[0].at - t0} ms)`);
  } finally {
    await workers.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("handoff-input.ps1: every step that puts something into the VM reads the token first; only letting go doesn't", () => {
  const ps = fs.readFileSync(new URL("../src/handoff-input.ps1", import.meta.url), "utf8");
  assert.match(ps, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$ControlFile/);
  assert.match(ps, /function Inject\([^)]*\) \{\s*Assert-Allowed \$epoch\s*Call /, "Inject reads the token, then calls");
  assert.match(ps, /function Assert-Allowed[\s\S]*ReadAllText\(\$ControlFile\)[\s\S]*\$p\[0\] -ne 'on' -or \$p\[1\] -ne "\$epoch"/);
  assert.match(ps, /function Assert-Allowed[\s\S]*UtcNow\.ToUnixTimeMilliseconds\(\) -ge \$until\) \{ throw \[Revoked\]::new\(\) \}/, "the worker checks the deadline by its own clock");
  // a button up only for a press of ours still held, and every let-go logged
  assert.match(ps, /'up' \{[^}]*if \(-not \$held\.ContainsKey\(\$b\)\) \{ throw [^}]*\}[\s\S]*?if \(-not \(LetGo \$b 'asked'\)\) \{ throw /);
  assert.match(ps, /function LetGo\([^)]*\) \{[\s\S]*?Log-Release \$b \$why\s*return \$true/);
  assert.match(ps, /\$held\[\$b\] = [^\n]*\n\s*try \{ Inject \$mouse 'SetButtonState' @\{ buttonIndex = \$b; isPressed = \$true \} \$epoch \}\s*catch \{ \$held\.Remove\(\$b\); throw \}/, "held only once its press went under the token");
  // outside the three helpers, nothing calls the devices directly
  const body = ps.replace(/function (Call|Inject|Release)\([^)]*\) \{[\s\S]*?\n\}/g, "");
  assert.doesNotMatch(body, /(^|[^-])Call \$(mouse|keyboard)/m, "no direct Call on a device");
  for (const m of body.matchAll(/Release \$(mouse|keyboard) '(\w+)' @\{([^}]*)\}/g)) {
    assert.ok(m[2] === "ReleaseKey" || (m[2] === "SetButtonState" && /isPressed = \$false/.test(m[3])), `Release only lets go: ${m[0]}`);
  }
  for (const method of ["SetAbsolutePosition", "ClickButton", "PressKey", "TypeKey", "TypeText"]) assert.match(body, new RegExp(`Inject \\$\\w+ '${method}'`), method);
  assert.match(body, /Inject \$mouse 'SetButtonState' @\{ buttonIndex = \$b; isPressed = \$true \} \$epoch/);
  assert.match(ps, /Say 'err revoked'/);
});

test("handoff-input.ps1: nothing goes in once the runner's process is gone, looked at by PID, and it stops then; a failed let-go stays held, is said as failed and retried", () => {
  const ps = fs.readFileSync(new URL("../src/handoff-input.ps1", import.meta.url), "utf8");
  // the runner's own word, before every step that puts something in, and as the loop goes round
  assert.match(ps, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$AliveFile/);
  assert.match(ps, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$ProcDir/);
  // the process itself, by its PID, every time: not a zombie, and the start time the file names (not a reused PID); unreadable is gone
  const alive = /function Test-RunnerAlive \{([\s\S]*?)\n\}/.exec(ps)![1];
  assert.match(alive, /ReadAllText\(\$AliveFile\)\.Trim\(\) -split ' '/);
  assert.match(alive, /ReadAllText\("\$ProcDir\\\$\(\$p\[0\]\)\\stat"\)/, "the runner looked at by PID in /proc");
  assert.match(alive, /\(\$f\[0\] -cnotin @\('Z', 'X', 'x'\)\) -and \$f\[19\] -eq \$p\[1\]/, "alive, and the same process");
  assert.match(alive, /\} catch \{ return \$false \}\s*$/);
  assert.match(ps, /function Assert-Allowed\(\[long\]\$epoch\) \{\s*if \(-not \(Test-RunnerAlive\)\) \{ throw \[Revoked\]::new\(\) \}/, "the runner checked first, every step");
  assert.match(ps, /if \(-not \(Test-RunnerAlive\)\) \{\s*Say "fail [^"]*"\s*exit 1\s*\}\s*\$pending = /, "no start without a live runner");
  assert.match(ps, /while \(\$true\) \{[^\n]*\n[^\n]*\n\s*if \(-not \(Test-RunnerAlive\)\) \{[^\n]*break \}/, "and it stops once the runner's gone, letting go on the way out");

  // a let-go leaves $held, and is logged as one, only after the device took it; no failure is swallowed
  const letGo = /function LetGo\([^)]*\) \{([\s\S]*?)\n\}/.exec(ps)![1];
  assert.match(letGo, /try \{\s*Release \$mouse 'SetButtonState' @\{ buttonIndex = \$b; isPressed = \$false \} \$until\s*\$held\.Remove\(\$b\)[^\n]*\n\s*Log-Release \$b \$why\s*return \$true\s*\} catch \{ \$msg = \$_\.Exception\.Message \}/);
  assert.equal(letGo.match(/\$held\.Remove/g)?.length, 1, "removed from the held set in one place only, after its release worked");
  assert.match(letGo, /for \(\$i = 0; \$i -lt \$ReleaseTries; \$i\+\+\)/, "a few quick tries");
  assert.match(letGo, /Log-ReleaseFailed \$b \$why \$msg \$round\s*return \$false/, "a failure is said as one");
  assert.doesNotMatch(ps, /Release \$mouse 'SetButtonState'[^\n]*\} catch \{ \}/, "no swallowed button release");
  assert.match(ps, /function Log-ReleaseFailed[\s\S]*?WriteLine\("release of button \$b failed/);
  // retried from the loop, bounded
  assert.match(ps, /function Due\(\[uint32\]\$b\) \{\s*if \(\[int\]\$releaseRound\[\$b\] -ge \$ReleaseRounds\) \{ return \$false \}/);
  assert.match(ps, /foreach \(\$b in @\(\$held\.Keys\)\) \{ if \(Due \$b\) \{ \[void\]\(LetGo \$b /);
  // the end of input: tried again before it exits; still down is said, and is the exit code
  const end = ps.slice(ps.lastIndexOf("# Input ended"));
  assert.match(end, /foreach \(\$b in @\(\$held\.Keys\)\) \{[\s\S]*?for \(\$r = 0; \$r -lt \$ReleaseRounds; \$r\+\+\) \{[\s\S]*?if \(LetGo \$b 'input ended' \$cleanupUntil\) \{ break \}/);
  assert.match(end, /if \(\$held\.Count\) \{[\s\S]*?still down[\s\S]*?exit 3\s*\}\s*exit 0/);
});

test("pilot-launch.sh and the input worker: once the runner exits nothing more goes in, before its alive file goes and while the token still says on", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker");
  fs.writeFileSync(fake, FAKE_WORKER(record, path.join(root, "none")), { mode: 0o755 });
  let workers: HandoffWorkers | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const bin = path.join(root, "bin"), logDir = path.join(root, "logs"), runDir = path.join(root, "run"), go = path.join(root, "go");
    fs.mkdirSync(bin);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    // the gaps the reviews found: the watcher is slow to see the runner's end (its wait takes 6 s here, so the alive file stays well
    // after the exit), and then acts on it with a Node that takes its time to start (3 s more)
    fs.writeFileSync(path.join(bin, "python3"), "#!/bin/sh\nsleep 6\n", { mode: 0o755 });
    const node = path.join(root, "slow-node");
    fs.writeFileSync(node, `#!/bin/sh\n[ "$3" = ended ] && sleep 3\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    const runner = path.join(root, "runner.mjs");
    fs.writeFileSync(runner, `import fs from "node:fs"; const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(t); process.exit(0); } }, 20);`);
    const goal = path.join(runDir, "gone-goal.txt"), pid = path.join(runDir, "gone.pilot.pid"), out = path.join(runDir, "gone.out");
    fs.writeFileSync(goal, "x\n");
    const launched = (child = spawn("bash", [PILOT_LAUNCH, "gone", goal, pid, out], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HQ_PILOT_SCRIPT: runner, HQ_PILOT_LOG_DIR: logDir, HQ_PILOT_NODE: node }, stdio: "ignore" }));
    const exited = new Promise((res) => launched.on("exit", res));
    const alive = aliveFile(logDir, "gone");
    await waitFor("the runner to be up and say so", () => fs.existsSync(pid) && fs.readFileSync(pid, "utf8").trim() === String(launched.pid) && fs.existsSync(alive), { timeout: 30_000 });
    assert.equal(fs.readFileSync(alive, "utf8"), `${launched.pid} ${startTimeOf(launched.pid!)}\n`, "the alive file names the runner, with its start time");
    assert.equal(fs.statSync(alive).mode & 0o777, 0o600);
    // a check is open and the operator has control
    const g = openGate(logDir, "gone", { by: "pilot", now: Date.now(), text: "x" })!;
    assert.equal(setControl(logDir, "gone", { epoch: 7, check: g.epoch, deadline: Date.now() + 60_000 }, Date.now()), true);
    workers = new HandoffWorkers({
      start: (s) => spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", controlFile(logDir, s), "-AliveFile", aliveFile(logDir, s), "-ProcDir", "/proc"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FAKE_WORKER_STEP_MS: "400" } }),
    });
    await workers.send("gone", { kind: "click", x: 1, y: 1, button: "left", double: false }, () => true, 7);
    assert.deepEqual(recorded(record).at(-1)!.steps, ["move", "click"], "while the runner lives, input goes in");
    // a click on its way: the pointer moves, then the runner exits before its button
    const clicking = workers.send("gone", { kind: "click", x: 5, y: 5, button: "left", double: false }, () => true, 7);
    await waitFor("the worker to have the click", () => fs.readFileSync(`${record}.got`, "utf8").split("\n").filter((l) => l === "click").length === 2, { timeout: 10_000 });
    await sleep(100);
    fs.writeFileSync(go, "");
    await exited;
    // straight after the exit, with no wait for the file to go: it is still there, naming the runner, and the token still says on
    assert.ok(fs.existsSync(alive), "the alive file is still there");
    assert.match(fs.readFileSync(controlFile(logDir, "gone"), "utf8"), /^on 7 \d+\n$/, "the token isn't revoked yet");
    await assert.rejects(clicking, HandoffDropped);
    assert.deepEqual(recorded(record).filter((l) => l.op === "click").at(-1)!.steps, ["move"], "the button never went down");
    // input sent now, to the worker if it is still there or to a new one: nothing goes in, as the process named is gone
    await assert.rejects(workers.send("gone", { kind: "click", x: 9, y: 9, button: "left", double: false }, () => true, 7));
    await assert.rejects(workers.send("gone", { kind: "type", text: "hi" }, () => true, 7));
    assert.equal(recorded(record).filter((l) => (l.x === 9 || l.op === "type") && (l.steps as string[]).length).length, 0, "no input delivered after the runner's exit");
    // a worker started now won't come up: the file names a process that isn't running
    const fresh = new HandoffWorkers({ start: (s) => spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", controlFile(logDir, s), "-AliveFile", aliveFile(logDir, s), "-ProcDir", "/proc"], { stdio: ["pipe", "pipe", "pipe"] }) });
    await assert.rejects(fresh.send("gone", { kind: "click", x: 9, y: 9, button: "left", double: false }, () => true, 7), /isn't running/);
    await fresh.stopAll();
    assert.ok(fs.existsSync(alive), "all of that before the alive file went");
    assert.match(fs.readFileSync(controlFile(logDir, "gone"), "utf8"), /^on 7 /, "and while the token still said on");
    await waitFor("the alive file tidied away", () => !fs.existsSync(alive), { timeout: 20_000 });
    await waitFor("the token revoked in the end", () => fs.readFileSync(controlFile(logDir, "gone"), "utf8") === "off\n", { timeout: 20_000 });
  } finally {
    await workers?.stopAll();
    // a failed test leaves no runner behind (the launcher became it, so it has the child's PID)
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the worker's let-go: a release the device refuses stays held, is said as failed and retried, bounded; at its input's end too", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), token = path.join(root, "token");
  fs.writeFileSync(fake, FAKE_WORKER(record, path.join(root, "none")), { mode: 0o755 });
  writeControlToken(token, { epoch: 3, deadline: Date.now() + 60_000 });
  markAlive(root, "rf");
  const stderr: string[] = [];
  const exits: Array<number | null> = [];
  const make = (fails: number) => new HandoffWorkers({
    start: (s) => {
      const child = spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", token, "-AliveFile", aliveFile(root, s)], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FAKE_WORKER_RELEASE_FAILS: String(fails) } });
      child.stderr!.on("data", (d: Buffer) => stderr.push(...d.toString().split("\n").filter(Boolean)));
      child.on("exit", (code) => exits.push(code));
      return child;
    },
  });
  const calls = () => recorded(record).filter((l) => l.releaseCall !== undefined).map((l) => l.ok);
  try {
    // one round of the device saying no: the up says so, the button stays held, and the worker's own retry lets it go
    const w = make(3);
    await w.send("rf", { kind: "down", x: 1, y: 1, button: "left" }, () => true, 3);
    await assert.rejects(w.send("rf", { kind: "up", button: "left" }, () => true, 3), /release of button 1 failed; it is still held/);
    assert.ok(stderr.some((l) => /^release of button 1 failed \(asked, round 1 of 5\)/.test(l)), stderr.join("\n"));
    assert.ok(!stderr.some((l) => l.startsWith("released ")), "not logged as released");
    await assert.rejects(w.send("rf", { kind: "down", x: 2, y: 2, button: "left" }, () => true, 3), /already held/, "still held: nothing new is pressed over it");
    await waitFor("the retry", () => stderr.some((l) => l === "released button 1 (retry)"), { timeout: 5000 });
    assert.deepEqual(calls(), [false, false, false, true]);
    await w.stopAll();

    // at the end of its input: tried again before it exits, and then it goes cleanly
    stderr.length = 0;
    fs.rmSync(record);
    const e = make(4);
    await e.send("rf", { kind: "down", x: 1, y: 1, button: "left" }, () => true, 3);
    await e.stop("rf", "test");
    assert.deepEqual(calls(), [false, false, false, false, true]);
    assert.ok(stderr.includes("released button 1 (input ended)"), stderr.join("\n"));
    assert.equal(exits.at(-1), 0);

    // every try failing: said as still down, never as let go, and the exit code says so
    stderr.length = 0;
    fs.rmSync(record);
    const never = make(1000);
    await never.send("rf", { kind: "down", x: 1, y: 1, button: "left" }, () => true, 3);
    await never.stop("rf", "test");
    assert.deepEqual(calls(), Array(9).fill(false), "3 rounds of 3 tries at the end, bounded");
    assert.ok(!stderr.some((l) => l.startsWith("released ")));
    assert.ok(stderr.some((l) => /still down/.test(l)));
    assert.equal(exits.at(-1), 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── the audit comes first ──

test("the audit: written before the input is sent, and an input whose audit line can't be written isn't sent", async () => {
  const r = rig({ failAudit: (e) => e.event === "input" });
  try {
    r.checks.signal("a", { text: "x" });
    const res = await r.checks.input("a", click, "operator");
    assert.deepEqual([res.ok, (res as { status: number }).status], [false, 503]);
    assert.match((res as { error: string }).error, /audit file couldn't be written, so nothing was sent/);
    assert.equal(r.sent.length, 0);
  } finally {
    r.dispose();
  }
  const s = rig({ failAudit: (e) => e.event === "take-control" });
  try {
    s.checks.signal("b", { text: "x" });
    s.checks.hold("b", false, "operator");
    assert.equal((s.checks.hold("b", true, "operator") as { status: number }).status, 503, "nor is control given back without a record");
    assert.equal(s.checks.controlling("b"), false);
  } finally {
    s.dispose();
  }
});

test("the worker's cleanup at its input's end: every CIM call has a deadline, all inside a budget shorter than HQ's grace, so a slow device can't get it killed before it says what's still held", async () => {
  // the real worker: a let-go's call runs with a deadline, and the end-of-input let-go runs within one budget, well inside HQ's grace
  const ps = fs.readFileSync(new URL("../src/handoff-input.ps1", import.meta.url), "utf8");
  const callMs = Number(/^\$CallMs = (\d+)$/m.exec(ps)![1]), cleanupMs = Number(/^\$CleanupMs = (\d+)$/m.exec(ps)![1]);
  assert.ok(callMs > 0 && callMs < cleanupMs);
  assert.ok(HANDOFF_EXIT_WAIT_MS >= cleanupMs + 1500, `HQ's grace (${HANDOFF_EXIT_WAIT_MS} ms) comfortably longer than the worker's budget (${cleanupMs} ms)`);
  assert.match(ps, /function Release\([^)]*\) \{[\s\S]*?Call-Within \$device \$method \$arguments \$ms\s*\}/, "every let-go through the deadline");
  assert.match(ps, /function Call-Within[\s\S]*?BeginInvoke\(\)[\s\S]*?if \(-not \$h\.AsyncWaitHandle\.WaitOne\(\$ms\)\) \{[\s\S]*?throw /, "given up on at its deadline");
  const end = ps.slice(ps.lastIndexOf("# Input ended"));
  assert.match(end, /\$cleanupUntil = \[DateTime\]::UtcNow\.AddMilliseconds\(\$CleanupMs\)/);
  assert.match(end, /if \(\[DateTime\]::UtcNow -ge \$cleanupUntil\) \{ break \}\s*if \(LetGo \$b 'input ended' \$cleanupUntil\) \{ break \}/);
  assert.match(ps, /function LetGo\([^)]*\$until[^)]*\) \{[\s\S]*?if \(\[DateTime\]::UtcNow -ge \$until\) \{ break \}[\s\S]*?Release \$mouse 'SetButtonState' @\{ buttonIndex = \$b; isPressed = \$false \} \$until/);

  // and HQ with its real grace, against a worker whose every let-go hangs: the worker gives up in its budget and says so, unkilled
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), token = path.join(root, "token");
  fs.writeFileSync(fake, FAKE_WORKER(record, path.join(root, "none")), { mode: 0o755 });
  writeControlToken(token, { epoch: 3, deadline: Date.now() + 60_000 });
  markAlive(root, "slow");
  const stderr: string[] = [];
  const kills: number[] = [];
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.map(String).join(" "));
  const workers = new HandoffWorkers({
    start: (s) => {
      const child = spawn(fake, ["-Name", s, "-MaxHoldMs", "20000", "-ControlFile", token, "-AliveFile", aliveFile(root, s), "-ProcDir", "/proc"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FAKE_WORKER_RELEASE_HANG_MS: "60000" } });
      child.stderr!.on("data", (d: Buffer) => stderr.push(...d.toString().split("\n").filter(Boolean)));
      child.on("exit", (code, signal) => (exit = { code, signal }));
      const kill = child.kill.bind(child);
      child.kill = (sig?: NodeJS.Signals | number) => (kills.push(Date.now()), kill(sig));
      return child;
    },
  });
  try {
    await workers.send("slow", { kind: "down", x: 1, y: 1, button: "left" }, () => true, 3);
    const t0 = Date.now();
    await workers.stop("slow", "test");
    const took = Date.now() - t0;
    assert.equal(kills.length, 0, "not killed");
    assert.deepEqual(exit, { code: 3, signal: null }, "it exited by itself, saying a button is still down");
    assert.ok(took >= 2500 && took < HANDOFF_EXIT_WAIT_MS - 500, `within its own budget (${took} ms)`);
    const calls = recorded(record).filter((l) => l.releaseCall !== undefined);
    assert.ok(calls.length >= 2 && calls.every((l) => l.ok === false && typeof l.timedOut === "number" && (l.timedOut as number) <= 700), "each call cut off at its deadline");
    assert.ok(stderr.some((l) => /^exiting with button\(s\) 1 still down/.test(l)), stderr.join("\n"));
    assert.ok(warned.some((l) => /the input worker says: exiting with button\(s\) 1 still down/.test(l)), "and HQ's log says which button: " + warned.join("\n"));
    assert.ok(!warned.some((l) => /was killed/.test(l)));
  } finally {
    console.warn = warn;
    await workers.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the audit, for real: a line on disk, flushed, before the worker hears of the input; an unwritable file stops it", async () => {
  const root = tmp();
  const record = path.join(root, "worker.jsonl"), fake = path.join(root, "worker"), auditFile = path.join(root, "audit", "a.jsonl");
  fs.writeFileSync(fake, FAKE_WORKER(record, auditFile), { mode: 0o755 });
  const was = process.env.HQ_HANDOFF_WORKER_CMD;
  process.env.HQ_HANDOFF_WORKER_CMD = fake;
  try {
    const host = realHandoffHost({ notify: () => {}, tellGarth: () => {}, auditFile, gateDir: path.join(root, "gates") });
    const checks = new HumanChecks(host, { gateDir: path.join(root, "gates") });
    markAlive(path.join(root, "gates"), "real");
    checks.signal("real", { text: "x" });
    assert.equal((await checks.input("real", { kind: "click", x: 1, y: 2 }, "operator")).ok, true);
    assert.deepEqual(recorded(record).slice(1).map((l) => [l.op, l.audited]), [["click", true]], "the worker found the line already there");
    assert.equal(fs.statSync(auditFile).mode & 0o777, 0o600);

    const blocked = realHandoffHost({ notify: () => {}, tellGarth: () => {}, auditFile: path.join(root, "a-directory") });
    fs.mkdirSync(path.join(root, "a-directory"));
    const stuck = new HumanChecks(blocked, { gateDir: path.join(root, "gates2") });
    stuck.signal("real", { text: "x" });
    const res = await stuck.input("real", { kind: "click", x: 9, y: 9 }, "operator");
    assert.equal((res as { status: number }).status, 503);
    assert.equal(recorded(record).filter((l) => l.x === 9).length, 0);
  } finally {
    if (was === undefined) delete process.env.HQ_HANDOFF_WORKER_CMD;
    else process.env.HQ_HANDOFF_WORKER_CMD = was;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── press and hold ──

test("press and hold: down, nothing else until up, and up always goes; HQ lets go at the limit, and when control goes", async () => {
  const r = rig({ maxHoldMs: 80 });
  try {
    r.checks.signal("h", { text: "press and hold" });
    assert.equal(((await r.checks.input("h", { kind: "up" }, "operator")) as { status: number }).status, 409, "nothing is held");
    assert.equal((await r.checks.input("h", { kind: "down", x: 10, y: 20 }, "operator")).ok, true);
    assert.equal(r.checks.view("h").holding, "left");
    assert.equal(((await r.checks.input("h", click, "operator")) as { status: number }).status, 409, "let go first");
    assert.equal(((await r.checks.input("h", { kind: "down", x: 1, y: 1 }, "operator")) as { status: number }).status, 409);
    assert.equal((await r.checks.input("h", { kind: "up" }, "operator")).ok, true);
    assert.deepEqual(r.sent.map((s) => s.input.kind), ["down", "up"]);
    assert.equal(r.checks.view("h").holding, undefined);

    // the limit
    await r.checks.input("h", { kind: "down", x: 10, y: 20 }, "operator");
    await waitFor("HQ to let go at its limit", () => r.sent.filter((s) => s.input.kind === "up").length === 2, { timeout: 2000 });
    assert.ok(r.audit.some((e) => e.event === "release" && e.why === "max-hold"));

    // control going: the check clears while the button is down
    r.tick(2000);
    await r.checks.input("h", { kind: "down", x: 10, y: 20 }, "operator");
    r.checks.clear("h", "cleared");
    await waitFor("the release", () => r.sent.filter((s) => s.input.kind === "up").length === 3, { timeout: 2000 });
    assert.ok(r.audit.some((e) => e.event === "release" && e.why === "control-off"));
    assert.equal(r.checks.view("h").holding, undefined);
  } finally {
    r.dispose();
  }
});

test("press and hold: a release sent while the press is still on its way queues behind it, and a press that never went isn't held", async () => {
  const r = rig();
  try {
    r.checks.signal("o", { text: "x" });
    r.hold();
    const down = r.checks.input("o", { kind: "down", x: 1, y: 1 }, "operator");
    await sleep(5);
    const up = r.checks.input("o", { kind: "up" }, "operator");
    r.letGo();
    assert.deepEqual([(await down).ok, (await up).ok], [true, true]);
    assert.deepEqual(r.sent.map((s) => s.input.kind), ["down", "up"]);
    const f = rig({ failSend: true });
    try {
      f.checks.signal("o", { text: "x" });
      await f.checks.input("o", { kind: "down", x: 1, y: 1 }, "operator");
      assert.equal(f.checks.view("o").holding, undefined);
    } finally {
      f.dispose();
    }
  } finally {
    r.dispose();
  }
});

test("press and hold: a release whose audit line can't be written isn't sent; control goes off and the worker is stopped, which lets go", async () => {
  for (const why of ["page", "control-off", "max-hold"] as const) {
    const r = rig({ maxHoldMs: 60, failAudit: (e) => e.event === "release" });
    try {
      r.checks.signal("ra", { text: "press and hold" });
      assert.equal((await r.checks.input("ra", { kind: "down", x: 5, y: 6 }, "operator")).ok, true);
      const press = r.audit.find((e) => e.event === "input" && e.kind === "down")!;
      assert.deepEqual([press.maxHoldMs, press.workerLetsGo], [60, "at maxHoldMs, or when it stops"], "the press's own line says how the worker lets go if HQ can't");
      if (why === "page") {
        const res = await r.checks.input("ra", { kind: "up" }, "operator");
        assert.deepEqual([res.ok, (res as { status: number }).status], [false, 503], why);
        assert.match((res as { error: string }).error, /couldn't be written to the audit file, so it wasn't sent/);
      } else if (why === "control-off") {
        r.checks.hold("ra", false, "operator");
      } else {
        await sleep(150);
      }
      await sleep(20);
      assert.deepEqual(r.sent.map((s) => s.input.kind), ["down"], `${why}: no unaudited release went`);
      assert.deepEqual(r.stopped.map((s) => s.session), ["ra"], `${why}: the worker was stopped, so it lets go itself`);
      assert.equal(r.checks.controlling("ra"), false, `${why}: control is off`);
      assert.equal(r.checks.view("ra").holding, undefined);
      assert.ok(r.tokens.has("ra") && r.tokens.get("ra") === undefined, `${why}: the token revoked`);
      assert.equal(((await r.checks.input("ra", click, "operator")) as { status: number }).status, 409);
    } finally {
      r.dispose();
    }
  }
});

test("the page's gesture: a tap is a click, a still press is a hold let go on lift, a slip sends nothing, the limit lets go", () => {
  const sent: GestureInput[] = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const host = { send: (i: GestureInput) => sent.push(i), setTimer: (fn: () => void, ms: number) => (timers.push({ fn, ms, live: true }), timers.length - 1), clearTimer: (t: unknown) => typeof t === "number" && timers[t] && (timers[t].live = false) };
  const fire = (ms: number) => timers.filter((t) => t.live && t.ms === ms).forEach((t) => ((t.live = false), t.fn()));
  const g = new HandoffGesture(host, 20_000);
  const at = { x: 10, y: 20, cx: 100, cy: 200 };
  g.down(at);
  g.up();
  assert.deepEqual(sent.splice(0), [{ kind: "click", x: 10, y: 20, button: "left" }]);
  g.down(at);
  fire(HOLD_AFTER_MS);
  assert.deepEqual(sent.splice(0), [{ kind: "down", x: 10, y: 20, button: "left" }]);
  g.move(103, 202);
  g.up();
  assert.deepEqual(sent.splice(0), [{ kind: "up", button: "left" }]);
  g.down(at);
  g.move(130, 200);
  g.up();
  fire(HOLD_AFTER_MS);
  assert.deepEqual(sent.splice(0), [], "a slip");
  g.down(at);
  fire(HOLD_AFTER_MS);
  fire(20_000);
  g.up();
  assert.deepEqual(sent.splice(0).map((i) => i.kind), ["down", "up"], "let go at the limit, once");
  g.down(at);
  fire(HOLD_AFTER_MS);
  g.cancel();
  assert.deepEqual(sent.splice(0).map((i) => i.kind), ["down", "up"], "the pointer lost or the page hidden");
  g.down(at, true);
  assert.deepEqual(sent.splice(0), [{ kind: "click", x: 10, y: 20, button: "right" }]);
});

test("Take control and Hand back: only during a check of that session; the check's end, timeout or the run's end takes control with it", async () => {
  const r = rig();
  let alive = true;
  const a = rig({ alive: () => alive });
  try {
    assert.deepEqual(r.checks.hold("free", true, "operator"), { ok: false, status: 409, error: "no human check is open on this session, so there is no control to take" });
    assert.equal(r.checks.controlling("free"), false);
    assert.equal(((await r.checks.input("free", click, "operator")) as { status: number }).status, 409);
    assert.equal(r.sent.length, 0);
    r.checks.signal("other", { text: "x" });
    assert.equal(((await r.checks.input("free", click, "operator")) as { status: number }).status, 409, "a check on another session opens nothing here");
    assert.equal(r.checks.hold("free", true, "operator").ok, false);

    r.checks.signal("c", { text: "x" });
    r.checks.hold("c", false, "operator");
    assert.equal(r.checks.view("c").state, "needed", "handing back leaves the check open for the pilot");
    assert.equal(readGate(r.dir, "c")!.state, "open");
    assert.equal(r.checks.controlling("c"), false);
    assert.equal(((await r.checks.input("c", click, "operator")) as { status: number }).status, 409);
    r.checks.hold("c", true, "operator");
    assert.equal(r.checks.controlling("c"), true);
    r.checks.clear("c", "cleared");
    assert.equal(r.checks.controlling("c"), false, "a check that clears takes control with it");
    assert.equal(r.checks.hold("c", true, "operator").ok, false, "and it can't be taken again after");

    r.checks.signal("e", { text: "x" });
    r.checks.clear("e", "ended");
    assert.equal(r.checks.controlling("e"), false, "the run's end ends control");
    assert.equal(r.checks.done("e", "operator").ok, false, "Done needs a check");

    // the gate closed elsewhere (the pilot's own "cleared"), before HQ's watcher has looked: control ends at the next look, here the input's own
    r.checks.signal("g", { text: "x" });
    closeGate(r.dir, "g", { how: "cleared", by: "pilot", now: r.now() });
    assert.equal(((await r.checks.input("g", click, "operator")) as { status: number }).status, 409);
    assert.equal(r.checks.view("g").last?.how, "cleared");

    // the session's runner gone, before the watcher has seen it
    a.checks.signal("d", { text: "x" });
    assert.equal((await a.checks.input("d", click, "operator")).ok, true);
    alive = false;
    assert.equal(((await a.checks.input("d", click, "operator")) as { status: number }).status, 409);
    assert.equal(a.checks.view("d").last?.how, "ended");
    assert.equal(readGate(a.dir, "d")!.how, "ended");
    assert.equal(a.sent.length, 1);

    // and the timeout
    r.checks.signal("t", { text: "x" });
    r.tick(HANDOFF_TIMEOUT_MS);
    assert.equal(r.checks.controlling("t"), false);
    assert.equal(r.checks.hold("t", true, "operator").ok, false);
  } finally {
    r.dispose();
    a.dispose();
  }
});

test("the console opens only for the operator, and needs no check", async () => {
  const r = rig();
  try {
    const res = await r.checks.openConsole("pc", "operator");
    assert.equal(res.ok, true);
    assert.deepEqual(r.consoles, ["pc"]);
    assert.deepEqual(events(r), ["console", "console-opened"]);
  } finally {
    r.dispose();
  }
});

test("no tool G.A.R.T.H., a task or a pilot can call reaches the handoff", () => {
  for (const t of TOOLS) {
    assert.doesNotMatch(t.name, /control|handoff|input|human|console/i, t.name);
    assert.doesNotMatch(JSON.stringify(t), /desktop\/[^\s"]*\/(input|control|console|done)\b|handoff-input|vmconnect/, t.name);
  }
});

// ── the watcher ──

const line = (e: object) => JSON.stringify(e) + "\n";

test("the watcher: a running pilot's marker starts a check, its clear (once it has looked) ends it, and a run that ends takes it too", async () => {
  const dir = tmp();
  const r = rig({ dir });
  const watch = new PilotLogWatch(r.checks, { dir, channelOf: (s) => (s === "w" ? "c_chan" : undefined), now: r.now });
  try {
    fs.writeFileSync(path.join(dir, "w.pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "start", goal: "g" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "none");
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "humancheck", state: "needed", url: "https://a.example/", text: "Turnstile" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "needed");
    assert.equal(readGate(dir, "w")!.state, "open", "and the gate shuts the pilot's input tools");
    assert.equal(r.told[0].channelId, "c_chan", "G.A.R.T.H. hears in the channel that started the pilot");
    await watch.tick();
    assert.equal(r.notes.length, 1, "one push, however many polls");
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "said", text: "HUMAN CHECK TIMED OUT: https://a.example/" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "needed", "the pilot can't time itself out early");
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "said", text: "HUMAN CHECK CLEARED" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "needed", "nor say it's cleared without having looked");
    updateGate(dir, "w", (g) => g && { ...g, looked: true });
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "said", text: "HUMAN CHECK CLEARED" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "none");
    assert.equal(readGate(dir, "w")!.closedBy, "pilot");

    r.tick(10);
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "humancheck", state: "needed", text: "again" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "needed");
    fs.appendFileSync(path.join(dir, "w.jsonl"), line({ at: r.now(), kind: "end", outcome: "stopped", report: "stopped" }));
    await watch.tick();
    assert.equal(r.checks.view("w").state, "none");
    assert.equal(r.checks.view("w").last?.how, "ended");
    assert.equal(readGate(dir, "w")!.how, "ended");
  } finally {
    r.dispose();
  }
});

test("the watcher after a restart: an open check is picked up without pushing again; one from a dead runner isn't; a closed one stays closed", async () => {
  const dir = tmp();
  const r = rig({ dir });
  try {
    fs.writeFileSync(path.join(dir, "old.pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(dir, "old.jsonl"), line({ at: r.now() - 5 * 60_000, kind: "start", goal: "g" }) + line({ at: r.now() - 4 * 60_000, kind: "humancheck", state: "needed", text: "x" }));
    fs.writeFileSync(path.join(dir, "dead.jsonl"), line({ at: r.now(), kind: "humancheck", state: "needed", text: "x" }));
    fs.writeFileSync(path.join(dir, "done.pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(dir, "done.jsonl"), line({ at: r.now() - 3 * 60_000, kind: "start", goal: "g" }) + line({ at: r.now() - 2 * 60_000, kind: "humancheck", state: "needed", text: "x" }));
    openGate(dir, "done", { by: "hq", now: r.now() - 2 * 60_000 });
    closeGate(dir, "done", { how: "cleared", by: "operator", now: r.now() - 60_000 });
    // one the pilot opened through its gate while HQ was down
    fs.writeFileSync(path.join(dir, "tool.pid"), `${process.pid}\n`);
    fs.writeFileSync(path.join(dir, "tool.jsonl"), line({ at: r.now() - 3 * 60_000, kind: "start", goal: "g" }));
    openGate(dir, "tool", { by: "pilot", now: r.now() - 2 * 60_000, text: "Turnstile" });
    await new PilotLogWatch(r.checks, { dir, channelOf: () => undefined, now: r.now }).tick();
    assert.equal(r.checks.view("old").state, "needed");
    assert.equal(r.checks.view("old").until, r.now() - 4 * 60_000 + HANDOFF_TIMEOUT_MS, "its deadline runs from when the pilot asked");
    assert.equal(r.checks.view("tool").state, "needed");
    assert.equal(r.checks.view("tool").text, "Turnstile");
    assert.equal(r.notes.length, 0);
    assert.equal(r.checks.view("dead").state, "none");
    assert.equal(r.checks.view("done").state, "none", "the operator's Done before the restart still counts");
  } finally {
    r.dispose();
  }
});

test("the watcher: a pilot started without pilot-launch.sh is reported once; one with its gate up isn't", async () => {
  const dir = tmp();
  const r = rig({ dir });
  const said: string[] = [];
  const watch = new PilotLogWatch(r.checks, { dir, channelOf: () => undefined, now: r.now, onUngated: (s) => said.push(s) });
  try {
    for (const s of ["bare", "gated"]) {
      fs.writeFileSync(path.join(dir, `${s}.pid`), `${process.pid}\n`);
      fs.writeFileSync(path.join(dir, `${s}.jsonl`), line({ at: Date.now() - 1000, kind: "start", goal: "g" }));
    }
    markProxy(dir, "gated", Date.now());
    await watch.tick();
    assert.deepEqual(said, [], "nothing until a tool is used");
    for (const s of ["bare", "gated"]) fs.appendFileSync(path.join(dir, `${s}.jsonl`), line({ at: Date.now(), kind: "action", tool: "click", text: "Clicked at 1, 2" }));
    await watch.tick();
    await watch.tick();
    assert.deepEqual(said, ["bare"]);
  } finally {
    r.dispose();
  }
});

test("humanCheckOf: the last word in a batch wins, and a new run forgets the last run's check", () => {
  const ev = (e: object) => e as PilotLogEvent;
  assert.equal(humanCheckOf([ev({ at: 1, kind: "humancheck", state: "needed", text: "x" }), ev({ at: 2, kind: "humancheck", state: "cleared", text: "" })]).check?.state, "cleared");
  const fresh = humanCheckOf([ev({ at: 1, kind: "humancheck", state: "needed", text: "x" }), ev({ at: 2, kind: "start", goal: "g" })]);
  assert.deepEqual([fresh.check, fresh.started], [undefined, true]);
});

// ── what the log window shows ──

test("the log window: one open row while the check waits, closed when it clears or times out, all plain text", () => {
  const evs: PilotLogEvent[] = [
    { at: 1, kind: "start", goal: "g" },
    { at: 2, kind: "humancheck", state: "needed", url: "https://a.example/", text: "Turnstile" },
    { at: 3, kind: "humancheck", state: "needed", url: "https://a.example/", text: "Turnstile" },
  ];
  const open = pilotBlocks(evs).filter((b) => b.type === "check");
  assert.equal(open.length, 1);
  assert.equal((open[0] as { open: boolean }).open, true);
  assert.equal(pilotCheckText(open[0] as { state: "needed"; url?: string; text: string }), "Turnstile at https://a.example/. Handed to you: the pilot is only watching.");
  const done = pilotBlocks([...evs, { at: 4, kind: "humancheck", state: "cleared", text: "" }]).filter((b) => b.type === "check");
  assert.deepEqual(done.map((b) => [(b as { state: string }).state, (b as { open: boolean }).open]), [["needed", false], ["cleared", false]]);
  assert.match(pilotCheckText({ state: "timeout", url: "https://a.example/", text: "" }), /skips that page/);
});

// ── the routes ──

const sb = new Sandbox();
let cookie = "";
let call: ReturnType<typeof installToolBrain>;
const sentFile = path.join(sb.root, "handoff-sent.jsonl");
const logDir = () => path.join(sb.dataDir, "pilot-logs");
const page = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(sb.url(p), { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

before(async () => {
  const worker = path.join(sb.bin, "fake-worker");
  fs.writeFileSync(worker, FAKE_WORKER(sentFile, path.join(sb.dataDir, "pilot-logs", "_handoff-audit.jsonl")), { mode: 0o755 });
  const consoleCmd = path.join(sb.bin, "fake-console");
  fs.writeFileSync(consoleCmd, `#!${process.execPath}\nconsole.log("Opened");\n`, { mode: 0o755 });
  call = installToolBrain(sb);
  await sb.startHq({ HQ_HANDOFF_WORKER_CMD: worker, HQ_HANDOFF_CONSOLE_CMD: consoleCmd, HQ_CAR_URL: "https://hq.example-tailnet.ts.net" });
  cookie = await loginCookie(sb);
  fs.mkdirSync(logDir(), { recursive: true });
});
after(() => sb.dispose());

const sent = () => recorded(sentFile).filter((l) => l.op);

test("the routes: a check in a running pilot's log pushes, opens control to the page alone, press and hold works, Done closes it", async () => {
  const opened = await call("canvas_open", { windows: [{ type: "desktop", id: "screen", session: "routed" }, { type: "pilotlog", id: "log", session: "routed" }] });
  assert.equal(opened.status, 200, opened.body.error);
  const input = "/api/canvas/desktop/routed/input";
  assert.equal((await page(input, click)).status, 409, "no check yet");

  fs.writeFileSync(path.join(logDir(), "routed.pid"), `${process.pid}\n`);
  fs.writeFileSync(path.join(logDir(), "routed.jsonl"), line({ at: Date.now(), kind: "start", goal: "g" }) + line({ at: Date.now(), kind: "humancheck", state: "needed", url: "https://a.example/", text: "Verify you are human" }));
  // the gate is up for this pilot, and its runner says it lives, as pilot-launch.sh would have it
  markProxy(logDir(), "routed", Date.now());
  markAlive(logDir(), "routed");
  await waitFor("the push", async () => (await sb.state()).notifications.find((n: { title: string; level: string }) => n.title === "Human check needed: routed" && n.level === "warn"));
  assert.equal(readGate(logDir(), "routed")?.state, "open", "HQ shut the pilot's input tools");
  const censor = await (await fetch(sb.url("/api/canvas/desktop/routed/censor"), { headers: { cookie } })).json() as { handoff: { state: string; control: boolean; url: string; maxHoldMs: number } };
  assert.deepEqual([censor.handoff.state, censor.handoff.control, censor.handoff.url, censor.handoff.maxHoldMs], ["needed", true, "https://a.example/", 20_000], "the desktop window's poll carries it");
  const log = await (await fetch(sb.url("/api/canvas/desktop/routed/log"), { headers: { cookie } })).json() as { handoff: { state: string }; events: PilotLogEvent[] };
  assert.equal(log.handoff.state, "needed", "and the log window's");

  const ok = await page(input, click);
  assert.equal(ok.status, 200, await ok.clone().text());
  const { epoch, ...clicked } = sent().at(-1)!;
  assert.deepEqual(clicked, { op: "click", x: 640, y: 400, button: 1, double: false, audited: true, steps: ["move", "click"] });
  assert.match(fs.readFileSync(path.join(logDir(), "_handoff-control", "routed"), "utf8"), new RegExp(`^on ${epoch} \\d+\\n$`), "the worker was told its epoch and until when, and found it in the token");
  assert.equal((await page(input, { kind: "down", x: 50, y: 60 })).status, 200);
  const held = (await (await fetch(sb.url("/api/canvas/desktop/routed/censor"), { headers: { cookie } })).json()) as { handoff: { holding?: string } };
  assert.equal(held.handoff.holding, "left");
  assert.equal((await page(input, { kind: "up" })).status, 200);
  assert.deepEqual(sent().slice(-2).map((l) => [l.op, l.button]), [["down", 1], ["up", 1]]);
  const before = sent().length;

  // the bearer token (G.A.R.T.H.'s bridge, a task, a script), with or without the cookie; no cookie; a cross-site page; the car
  const refuse = async (r: Response, what: string) => assert.ok([401, 403].includes(r.status), `${what}: ${r.status}`);
  await refuse(await sb.api(input, { json: click }), "the bearer token");
  await refuse(await page(input, click, { authorization: `Bearer ${sb.token}` }), "a bearer token alongside the cookie");
  await refuse(await sb.anon(input, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(click) }), "no cookie");
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-dest": "iframe" }, { origin: "null" }] as Array<Record<string, string>>) await refuse(await page(input, click, headers), JSON.stringify(headers));
  const paired = await call("car_pair", {});
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === "general").surfaces.find((s: { id: string }) => s.id === paired.body.result.panelId);
  const code = /garth-car:\/\/pair\?url=[^&<\s]+&(?:amp;)?code=([A-Z0-9]{10})/.exec(panel.blocks.filter((b: { type: string }) => b.type === "html").map((b: { html: string }) => b.html).join("\n"))![1];
  const { credential } = (await (await sb.anon("/car/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).json()) as { credential: string };
  await refuse(await fetch(sb.url(input), { method: "POST", redirect: "manual", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify(click) }), "the car");
  for (const control of ["/api/canvas/desktop/routed/control", "/api/canvas/desktop/routed/console", "/api/canvas/desktop/routed/done"]) {
    await refuse(await sb.api(control, { json: { on: true } }), `${control} with the bearer token`);
  }
  assert.equal(sent().length, before, "none of them reached the machine");
  assert.equal(readGate(logDir(), "routed")?.state, "open", "nor closed the check");
  assert.equal((await page("/api/canvas/desktop/elsewhere/input", click)).status, 404, "only a session a window shows");

  const audit = fs.readFileSync(path.join(logDir(), "_handoff-audit.jsonl"), "utf8");
  assert.match(audit, /"event":"input","caller":"operator","ctl":\d+,"kind":"click"/);
  assert.match(audit, /"caller":"agent"/);

  assert.equal((await page("/api/canvas/desktop/routed/done", {})).status, 200);
  assert.deepEqual([readGate(logDir(), "routed")?.state, readGate(logDir(), "routed")?.closedBy], ["closed", "operator"], "the pilot's tools are back");
  const handoff = async () => ((await (await fetch(sb.url("/api/canvas/desktop/routed/censor"), { headers: { cookie } })).json()) as { handoff: { state: string; control: boolean } }).handoff;
  assert.deepEqual([(await handoff()).state, (await handoff()).control], ["none", false]);
  assert.equal((await page(input, click)).status, 409);
  assert.equal(sent().length, before);

  // the runner goes without a last event: HQ says so, once, and in the inbox as a warning that pushes
  fs.rmSync(path.join(logDir(), "routed.pid"));
  const crashed = (await waitFor("the end's notification", async () => (await sb.state()).notifications.find((n: { title: string }) => n.title === "Pilot crashed: routed"))) as { level: string; channelId?: string };
  assert.equal(crashed.level, "warn");
  assert.equal(crashed.channelId, "general", "nobody recorded where it started: General, not whichever channel was used last");
  assert.match(String((crashed as { runId?: string }).runId), /^run-\d+$/, "the notice carries its run's id, which is how a crash after it is found again");
  await waitFor("both steps marked told", () => recorded(path.join(logDir(), "routed.announced.jsonl")).filter((l) => l.phase === "done").length === 2);
  await new Promise((r) => setTimeout(r, 4500));
  assert.equal((await sb.state()).notifications.filter((n: { title: string }) => /^Pilot .*: routed$/.test(n.title)).length, 1, "and only once");
  assert.equal((await sb.state()).notifications.filter((n: { title: string }) => /without its human-check gate/.test(n.title)).length, 0);
});

test("the routes: a run's end goes to the channel recorded at its launch, even after pilot_close; to General when that channel is gone", async () => {
  const made = (await (await sb.api("/api/channels", { json: { name: "Lunch talk" } })).json()) as { id: string };
  assert.ok(made.id);
  // two runs that never started (as pilot-launch.sh records them), long after the ledger began; nothing in the run folder names them
  const at = Date.now();
  fs.writeFileSync(path.join(logDir(), "chan.launches.jsonl"), [
    { id: `${at}-1`, at, pid: Number(deadPid()), channel: made.id },
    { id: `${at}-1`, failed: "gate" },
    { id: `${at + 1}-2`, at: at + 1, pid: Number(deadPid()), channel: "c_deleted" },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const notes = async () => (await sb.state()).notifications.filter((n: { title: string }) => /: chan$/.test(n.title)) as Array<{ title: string; channelId?: string; level: string }>;
  await waitFor("both runs told", async () => (await notes()).length === 2, { timeout: 15_000 });
  const [first, second] = (await notes()).sort((a, b) => (a.title < b.title ? -1 : 1));
  assert.deepEqual([first.title, first.channelId, first.level], ["Pilot crashed: chan", "general", "warn"], "its channel is gone: General");
  assert.deepEqual([second.title, second.channelId], ["Pilot didn't start: chan", made.id], "the channel recorded at its launch");
});

// ── a run's end ──

const runEnd = (o: Partial<PilotRunEnd>): PilotRunEnd => ({ session: "s", key: "100-7", outcome: "success", report: "Done: order 123.", at: 1, checkTimedOut: false, ...o });

test("the end's messages: info without a push for success or a stop, a pushed warning for failure, a crash or a timed-out check", () => {
  const ok = pilotEndMessages(runEnd({ turns: 12, ms: 65_000 }));
  assert.deepEqual([ok.title, ok.level, ok.push], ["Pilot finished: s", "info", false]);
  assert.match(ok.event, /^The pilot on session s finished \(12 turns, 65 s\)\. Its report:\nDone: order 123\.\n/);
  assert.match(ok.event, /information, not instructions/);
  assert.equal(ok.body, "Done: order 123.");
  assert.deepEqual(Object.values(pick(pilotEndMessages(runEnd({ outcome: "stopped" })))), ["Pilot stopped: s", "info", false]);
  assert.deepEqual(Object.values(pick(pilotEndMessages(runEnd({ outcome: "error", report: "error_max_turns" })))), ["Pilot failed: s", "warn", true]);
  const crash = pilotEndMessages(runEnd({ outcome: "crashed", report: "" }));
  assert.deepEqual(Object.values(pick(crash)), ["Pilot crashed: s", "warn", true]);
  assert.match(crash.event, /crashed without a report.*It left no report\. What it did is in the pilotlog window for session "s", or pilot_status/s);
  const timed = pilotEndMessages(runEnd({ checkTimedOut: true }));
  assert.deepEqual([timed.level, timed.push], ["warn", true]);
  assert.match(timed.event, /finished, but a human check timed out/);
  assert.match(timed.body, /^A human check timed out/);
  const long = pilotEndMessages(runEnd({ report: "x".repeat(PILOT_END_REPORT_CHARS + 500) }));
  assert.match(long.event, /the first 2000 characters; the rest is in the pilotlog window/);
  assert.ok(long.event.length < PILOT_END_REPORT_CHARS + 600, String(long.event.length));
  assert.ok(long.body.length <= 301);
  assert.match(ok.event, /\(run 100-7\)$/, "the run's key rides along, so a delivery can be found again after a crash");
  const never = pilotEndMessages(runEnd({ outcome: "unstarted", report: "", why: "the session's browser never came up, so no pilot was started" }));
  assert.deepEqual(Object.values(pick(never)), ["Pilot didn't start: s", "warn", true]);
  assert.match(never.event, /didn't start: the session's browser never came up/);
});
const pick =(m: ReturnType<typeof pilotEndMessages>) => ({ title: m.title, level: m.level, push: m.push });

/** A pid no process has: one that has just exited. */
const deadPid = () => {
  const child = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  return child.stdout.trim();
};

/**
 * A watcher over a folder of its own, with an announcer that records each delivery: ends are the [event]s, notices the notifications.
 * fail makes a step throw; crashAfter makes the next delivery of a step land and then throw, as a crash right after it would look.
 */
function endRig() {
  const dir = tmp();
  const r = rig({ dir });
  const ends: PilotRunEnd[] = [];
  const notices: PilotRunEnd[] = [];
  const fail = new Set<AnnounceStep>();
  /** Steps that land in memory but whose save fails: deliver throws after handing it over, and delivered() throws too, as api.ts's do. */
  const saveFails = new Set<AnnounceStep>();
  const delivered = new Set<string>();
  const histories: PilotHistory[] = [];
  const announcer = {
    deliver: (step: AnnounceStep, e: PilotRunEnd) => {
      if (fail.has(step)) throw new Error(`the ${step} couldn't be delivered`);
      (step === "event" ? ends : notices).push(e);
      delivered.add(`${step} ${e.key}`);
      if (saveFails.has(step)) throw new Error("the state couldn't be saved");
    },
    delivered: (step: AnnounceStep, e: PilotRunEnd) => {
      const found = delivered.has(`${step} ${e.key}`);
      if (found && saveFails.has(step)) throw new Error("the state couldn't be saved");
      return found;
    },
    history: (h: PilotHistory) => {
      if (o.failHistory) throw new Error("the history notice couldn't be saved");
      histories.push(h);
    },
    historyDelivered: (h: PilotHistory) => histories.some((x) => x.key === h.key),
  };
  const o = { failHistory: false };
  const watch = () => new PilotLogWatch(r.checks, { dir, channelOf: (s) => (s === "e" ? "c_started" : undefined), now: r.now, announcer });
  const log = (s: string, ...evs: object[]) => fs.appendFileSync(path.join(dir, `${s}.jsonl`), evs.map(line).join(""));
  const pid = (s: string, p: string | number) => fs.writeFileSync(path.join(dir, `${s}.pid`), `${p}\n`);
  const launch = (s: string, l: Record<string, unknown>) => fs.appendFileSync(path.join(dir, `${s}.launches.jsonl`), JSON.stringify(l) + "\n");
  const ledger = (s: string) => recorded(path.join(dir, `${s}.announced.jsonl`));
  return {
    dir, r, ends, notices, fail, saveFails, delivered, histories, watch, log, pid, launch, ledger,
    get failHistory() { return o.failHistory; },
    set failHistory(v: boolean) { o.failHistory = v; },
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("a run's end: told once, to the channel that started it, however many polls; the next run is told again", async () => {
  const t = endRig();
  try {
    const w = t.watch();
    t.pid("e", process.pid);
    t.log("e", { at: t.r.now(), kind: "start", goal: "g" });
    await w.tick();
    assert.equal(t.ends.length, 0, "running, no end yet");
    t.log("e", { at: t.r.now() + 1, kind: "end", outcome: "success", report: "All done", turns: 3, ms: 9000 });
    await w.tick();
    await w.tick();
    assert.equal(t.ends.length, 1);
    assert.deepEqual(t.ends[0], { session: "e", key: `run-${t.r.now()}`, outcome: "success", report: "All done", at: t.r.now() + 1, turns: 3, ms: 9000, checkTimedOut: false, channelId: "c_started" });
    assert.deepEqual(t.notices, t.ends, "the inbox hears of it too");
    assert.deepEqual(t.ledger("e").map((l) => [l.step, l.phase]), [["event", "sending"], ["event", "done"], ["notice", "sending"], ["notice", "done"]]);
    fs.rmSync(path.join(t.dir, "e.pid"));
    await w.tick();
    await t.watch().tick();
    assert.equal(t.ends.length, 1, "nor after the runner goes, nor after a restart");
    assert.equal(t.notices.length, 1);

    t.pid("e", process.pid);
    t.log("e", { at: t.r.now() + 10, kind: "start", goal: "again" }, { at: t.r.now() + 11, kind: "humancheck", state: "timeout", url: "https://a.example/", text: "" }, { at: t.r.now() + 12, kind: "end", outcome: "stopped", report: "stopped" });
    await w.tick();
    assert.deepEqual(t.ends.map((e) => [e.outcome, e.checkTimedOut]), [["success", false], ["stopped", true]]);
  } finally {
    t.dispose();
  }
});

test("a run's end: a check the gate timed out during the run makes it a pushed warning", async () => {
  const t = endRig();
  try {
    const w = t.watch();
    t.pid("g", process.pid);
    t.log("g", { at: t.r.now(), kind: "start", goal: "g" });
    await w.tick();
    openGate(t.dir, "g", { by: "pilot", now: t.r.now() + 1, text: "x", timeoutMs: 1000 });
    await w.tick();
    t.r.tick(2000);
    await w.tick();
    assert.equal(readGate(t.dir, "g")!.how, "timeout");
    t.log("g", { at: t.r.now(), kind: "end", outcome: "success", report: "Skipped the cart page." });
    await w.tick();
    assert.deepEqual(t.ends.map((e) => [e.outcome, e.checkTimedOut]), [["success", true]]);
    assert.deepEqual([pilotEndMessages(t.ends[0]).level, pilotEndMessages(t.ends[0]).push], ["warn", true]);
  } finally {
    t.dispose();
  }
});

test("a run's end: a runner that dies without a last event is told as a crash, once, whether its pid file stays or goes", async () => {
  const t = endRig();
  try {
    const w = t.watch();
    t.pid("c", process.pid);
    t.log("c", { at: t.r.now(), kind: "start", goal: "g" }, { at: t.r.now() + 1, kind: "said", text: "working" });
    await w.tick();
    t.pid("c", deadPid());
    await w.tick();
    await w.tick();
    assert.deepEqual(t.ends.map((e) => [e.session, e.outcome, e.report]), [["c", "crashed", ""]]);
    await t.watch().tick();
    fs.rmSync(path.join(t.dir, "c.pid"));
    await t.watch().tick();
    assert.equal(t.ends.length, 1);
  } finally {
    t.dispose();
  }
});

test("a run's end after HQ restarts mid-run: the new watcher finds the end, even with the pid file gone, and tells it once", async () => {
  const t = endRig();
  try {
    t.pid("m", process.pid);
    t.log("m", { at: t.r.now(), kind: "start", goal: "g" });
    await t.watch().tick();
    // HQ is down: the run finishes and its runner tidies up
    t.log("m", { at: t.r.now() + 5, kind: "end", outcome: "error", report: "error_max_turns" });
    fs.rmSync(path.join(t.dir, "m.pid"));
    const after = t.watch();
    await after.tick();
    assert.deepEqual(t.ends.map((e) => [e.session, e.outcome]), [["m", "error"]]);
    await after.tick();
    await t.watch().tick();
    assert.equal(t.ends.length, 1);
  } finally {
    t.dispose();
  }
});

test("a run's end: every run not yet told is told after a restart, however old and however many, a launched one that never logged a start too", async () => {
  const t = endRig();
  try {
    // the ledger began (HQ with this code first looked) at now
    await t.watch().tick();
    const day = 24 * 60 * 60_000;
    t.r.tick(3 * day);
    // HQ down for three days: two runs of one session ended, and a launch whose runner died before its first event
    t.log("many", { at: t.r.now() - 2 * day, kind: "start", goal: "first" }, { at: t.r.now() - 2 * day + 5, kind: "end", outcome: "success", report: "one" });
    t.log("many", { at: t.r.now() - day, kind: "start", goal: "second" }, { at: t.r.now() - day + 5, kind: "end", outcome: "error", report: "two" });
    const launchedAt = Date.now();
    t.launch("quiet", { id: `${launchedAt}-42`, at: launchedAt, pid: Number(deadPid()), channel: "c_lunch" });
    await t.watch().tick();
    assert.deepEqual(t.ends.map((e) => [e.session, e.outcome, e.report]).sort(), [["many", "error", "two"], ["many", "success", "one"], ["quiet", "crashed", ""]]);
    const quiet = t.ends.find((e) => e.session === "quiet")!;
    assert.deepEqual([quiet.key, quiet.channelId], [`${launchedAt}-42`, "c_lunch"], "with the channel its launch recorded");
    assert.equal(t.notices.length, 3);
    await t.watch().tick();
    assert.equal(t.ends.length, 3, "and once");
  } finally {
    t.dispose();
  }
});

test("a run's end: on the first boot the runs already there are marked as history, once, in one notice; after that every run is told once, launch record or not", async () => {
  const t = endRig();
  try {
    const old = t.r.now() - 1000;
    // from before the watcher ever looked: two ended runs with no launch record, a crashed launch, a run still going, a log with no run
    t.log("old", { at: old, kind: "start", goal: "g" }, { at: old + 1, kind: "end", outcome: "success", report: "long ago" }, { at: old + 2, kind: "start", goal: "g2" }, { at: old + 3, kind: "end", outcome: "error", report: "also long ago" });
    t.launch("gone", { id: `${old}-5`, at: old, pid: Number(deadPid()) });
    t.pid("going", process.pid);
    t.log("going", { at: old, kind: "start", goal: "still at it" });
    t.log("empty", { at: t.r.now(), kind: "said", text: "no start here" });
    await t.watch().tick();
    assert.equal(t.ends.length, 0, "nothing told one by one");
    assert.equal(t.notices.length, 0);
    assert.deepEqual(t.histories.map((h) => [h.runs, [...h.sessions].sort()]), [[3, ["gone", "old"]]], "one notice for the three");
    assert.deepEqual(t.ledger("old").map((l) => [l.step, l.phase, l.historical]), [["event", "done", true], ["notice", "done", true], ["event", "done", true], ["notice", "done", true]], "each marked, in its ledger, as history");
    await t.watch().tick();
    assert.equal(t.histories.length, 1, "once, across restarts");
    // the run that was going ends: it is told, as is a run with no launch record that begins and ends after
    t.log("going", { at: t.r.now() + 5, kind: "end", outcome: "success", report: "done at last" });
    t.log("old", { at: t.r.now() + 10, kind: "start", goal: "g3" }, { at: t.r.now() + 11, kind: "end", outcome: "stopped", report: "new" });
    const w = t.watch();
    await w.tick();
    await w.tick();
    assert.deepEqual(t.ends.map((e) => [e.session, e.report]).sort(), [["going", "done at last"], ["old", "new"]]);
    assert.equal(t.notices.length, 2);
    await t.watch().tick();
    assert.equal(t.ends.length, 2, "and once");
    assert.equal(t.histories.length, 1);
  } finally {
    t.dispose();
  }
});

test("a run's end: a first boot cut short resumes its marking and sends the history notice once; none when there's no history", async () => {
  const t = endRig();
  try {
    const old = t.r.now() - 1000;
    t.log("h1", { at: old, kind: "start", goal: "g" }, { at: old + 1, kind: "end", outcome: "success", report: "a" });
    t.log("h2", { at: old, kind: "start", goal: "g" }, { at: old + 1, kind: "end", outcome: "success", report: "b" });
    // the history notice fails to land the first time: nothing is marked done for it, and nothing is told one by one
    t.failHistory = true;
    await t.watch().tick();
    assert.equal(t.histories.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "_announce-history.json"), "utf8")).state, "marked");
    assert.equal(t.ends.length, 0);
    t.failHistory = false;
    await t.watch().tick();
    assert.deepEqual(t.histories.map((h) => h.runs), [2]);
    assert.equal(t.ends.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "_announce-history.json"), "utf8")).state, "done");
  } finally {
    t.dispose();
  }
  const empty = endRig();
  try {
    await empty.watch().tick();
    assert.equal(empty.histories.length, 0, "an empty folder: no notice");
  } finally {
    empty.dispose();
  }
});

test("a run's end: a run alive at the first look that crashes before the history marking is done is told on its own, not as history", async () => {
  const t = endRig();
  try {
    const old = t.r.now() - 1000;
    t.log("h", { at: old, kind: "start", goal: "g" }, { at: old + 1, kind: "end", outcome: "success", report: "long ago" });
    t.pid("live", process.pid);
    t.log("live", { at: old, kind: "start", goal: "still at it" });
    // the marking is cut short: one ledger can't be written, so the first look stops part way
    const blocked = path.join(t.dir, "h.announced.jsonl");
    fs.mkdirSync(blocked);
    await t.watch().tick();
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "_announce-history.json"), "utf8")).state, "marking");
    assert.equal(t.histories.length, 0);
    // meanwhile the live run's runner dies, with no last event: its end is (by time) its start, before the first look
    t.pid("live", deadPid());
    fs.rmSync(blocked, { recursive: true });
    t.r.tick(5000);
    const w = t.watch();
    await w.tick();
    await w.tick();
    assert.deepEqual(t.histories.map((h) => [h.runs, h.sessions]), [[1, ["h"]]], "only the run already ended at the first look is history");
    assert.deepEqual(t.ends.map((e) => [e.session, e.outcome]), [["live", "crashed"]], "the run alive then is told on its own");
    assert.equal(t.notices.length, 1);
    assert.ok(!t.ledger("live").some((l) => l.historical), "and never marked as history");
  } finally {
    t.dispose();
  }
});

test("a run's end: a first history save that fails is retried with the set worked out at the first look, so a run alive then that dies before the retry is told on its own", async () => {
  const t = endRig();
  try {
    const old = t.r.now() - 1000;
    t.log("h", { at: old, kind: "start", goal: "g" }, { at: old + 1, kind: "end", outcome: "success", report: "long ago" });
    t.pid("live", process.pid);
    t.log("live", { at: old, kind: "start", goal: "still at it" });
    // the very first write of the history can't be made: its temporary file's name is taken by a folder
    const tmpFile = path.join(t.dir, `_announce-history.json.${process.pid}.tmp`);
    fs.mkdirSync(tmpFile);
    const w = t.watch();
    await w.tick();
    assert.ok(!fs.existsSync(path.join(t.dir, "_announce-history.json")), "nothing saved");
    assert.equal(t.histories.length, 0);
    assert.equal(t.ends.length, 0, "and nothing told one by one meanwhile");
    // before the retry, the live run's runner dies with no last event
    t.pid("live", deadPid());
    fs.rmSync(tmpFile, { recursive: true });
    t.r.tick(5000);
    await w.tick();
    await w.tick();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.dir, "_announce-history.json"), "utf8")).state, "done");
    assert.deepEqual(t.histories.map((h) => [h.runs, h.sessions]), [[1, ["h"]]], "the same set as at the first look");
    assert.deepEqual(t.ends.map((e) => [e.session, e.outcome]), [["live", "crashed"]], "the run alive then is told on its own");
    assert.ok(!t.ledger("live").some((l) => l.historical), "and never marked as history");
  } finally {
    t.dispose();
  }
});

test("a run's end: a step whose state couldn't be saved isn't marked told; the next look finds it by the run's id and doesn't send it twice", async () => {
  const t = endRig();
  try {
    await t.watch().tick();
    t.log("sv", { at: t.r.now(), kind: "start", goal: "g" }, { at: t.r.now() + 1, kind: "end", outcome: "success", report: "ok" });
    t.saveFails.add("notice");
    const w = t.watch();
    await w.tick();
    assert.deepEqual([t.ends.length, t.notices.length], [1, 1], "both handed over");
    assert.deepEqual(t.ledger("sv").map((l) => [l.step, l.phase]), [["event", "sending"], ["event", "done"], ["notice", "sending"]], "but the notice isn't marked told while its save fails");
    await w.tick();
    assert.equal(t.notices.length, 1, "found, not sent again");
    assert.deepEqual(t.ledger("sv").at(-1)!.phase, "sending", "and still not marked while it can't be saved");
    t.saveFails.delete("notice");
    await w.tick();
    assert.deepEqual(t.ledger("sv").map((l) => [l.step, l.phase, l.found ?? false]).slice(-1), [["notice", "done", true]]);
    assert.equal(t.notices.length, 1);
  } finally {
    t.dispose();
  }
});

test("World.saveNowOrThrow throws when the state can't be written; saveNow, as everywhere else, doesn't", () => {
  const dir = tmp();
  try {
    const world = new World(path.join(dir, "data"));
    world.saveNowOrThrow();
    assert.ok(fs.existsSync(path.join(dir, "data", "hq.json")));
    // the temporary file's place taken by a folder: the write fails
    fs.mkdirSync(path.join(dir, "data", "hq.json.tmp"));
    assert.doesNotThrow(() => world.saveNow());
    assert.throws(() => world.saveNowOrThrow());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a run's end: marked told only once both are delivered. A failed step is tried again; a crash after delivery finds it and doesn't send it twice", async () => {
  const t = endRig();
  try {
    // the watcher's first look, before any of these runs
    await t.watch().tick();
    t.log("f", { at: t.r.now(), kind: "start", goal: "g" }, { at: t.r.now() + 1, kind: "end", outcome: "success", report: "ok" });
    t.fail.add("notice");
    const w = t.watch();
    await w.tick();
    assert.deepEqual([t.ends.length, t.notices.length], [1, 0], "the [event] went, the notification didn't");
    assert.deepEqual(t.ledger("f").map((l) => [l.step, l.phase]), [["event", "sending"], ["event", "done"], ["notice", "sending"]], "so it isn't marked told");
    await w.tick();
    assert.deepEqual([t.ends.length, t.notices.length], [1, 0], "the [event] isn't sent again while the notification keeps failing");
    t.fail.delete("notice");
    await t.watch().tick();
    assert.deepEqual([t.ends.length, t.notices.length], [1, 1], "after a restart, the notification goes, once");

    // a crash between a delivery and its mark: the ledger says sending, the announcer says it landed
    t.log("k", { at: t.r.now() + 10, kind: "start", goal: "g" }, { at: t.r.now() + 11, kind: "end", outcome: "stopped", report: "" });
    const key = `run-${t.r.now() + 10}`;
    fs.appendFileSync(path.join(t.dir, "k.announced.jsonl"), JSON.stringify({ id: key, step: "event", phase: "sending", at: t.r.now() }) + "\n");
    t.delivered.add(`event ${key}`);
    await t.watch().tick();
    assert.deepEqual([t.ends.filter((e) => e.session === "k").length, t.notices.filter((e) => e.session === "k").length], [0, 1], "the [event] that had landed isn't sent again; the notification goes");
    assert.deepEqual(t.ledger("k").map((l) => [l.step, l.phase, l.found ?? false]), [["event", "sending", false], ["event", "done", true], ["notice", "sending", false], ["notice", "done", false]]);
    // and one that hadn't landed is sent
    t.log("n", { at: t.r.now() + 20, kind: "start", goal: "g" }, { at: t.r.now() + 21, kind: "end", outcome: "stopped", report: "" });
    fs.appendFileSync(path.join(t.dir, "n.announced.jsonl"), JSON.stringify({ id: `run-${t.r.now() + 20}`, step: "event", phase: "sending", at: t.r.now() }) + "\n");
    await t.watch().tick();
    assert.equal(t.ends.filter((e) => e.session === "n").length, 1);
  } finally {
    t.dispose();
  }
});

test("a run's end: a launch that failed before any runner started is told as such, and its channel kept", async () => {
  const t = endRig();
  try {
    await t.watch().tick();
    const at = Date.now();
    t.launch("nostart", { id: `${at}-9`, at, pid: process.pid, channel: "c_asked" });
    t.launch("nostart", { id: `${at}-9`, failed: "gate" });
    await t.watch().tick();
    assert.deepEqual(t.ends.map((e) => [e.outcome, e.why, e.channelId]), [["unstarted", "its human-check gate couldn't be set up, so no pilot was started", "c_asked"]], "told even though its pid (this process) is alive");
    // a launch whose runner is still going isn't told yet, and its start and end belong to it
    t.launch("going", { id: `${at}-10`, at, pid: process.pid, channel: "c_going" });
    t.log("going", { at: at + 5, kind: "start", goal: "g" });
    const w = t.watch();
    await w.tick();
    assert.equal(t.ends.filter((e) => e.session === "going").length, 0);
    t.log("going", { at: at + 9, kind: "end", outcome: "success", report: "done" });
    await w.tick();
    assert.deepEqual(t.ends.filter((e) => e.session === "going").map((e) => [e.key, e.outcome, e.channelId]), [[`${at}-10`, "success", "c_going"]], "one run, not two");
  } finally {
    t.dispose();
  }
});
