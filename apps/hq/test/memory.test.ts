// memory.ts and the page queues in api.ts: real HQs on throwaway data, with a small heap limit and a test-only allocator
// (fixtures/memory-allocator.mjs), under the real supervisor except where a test says otherwise. Stub brain, no calls, no
// push subscriptions, nothing that reaches a phone. The rules a real heap can't stage (a call starting mid-hold) use
// MemoryWatch directly with a stated level.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { Sandbox, repoRoot, sleep, tempDir, waitFor, type Proc } from "./helpers.ts";

// these are about what happens to turns waiting in the queue, so messages must wait there rather than steer the turn under way
process.env.GARTH_STEER = "off";

const sandboxes: Sandbox[] = [];
const dir = tempDir();
after(async () => {
  for (const s of sandboxes) await s.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

const MB = 1024 * 1024;
const ALLOCATOR = path.join(repoRoot, "apps/hq/test/fixtures/memory-allocator.mjs");

function sandbox() {
  const s = new Sandbox();
  sandboxes.push(s);
  return s;
}

const allocFile = (s: Sandbox) => path.join(s.root, "alloc.json");
const measureFile = (s: Sandbox) => path.join(s.root, "measure.json");
const releaseFile = (s: Sandbox) => path.join(s.root, "release");

/**
 * A small heap and quick checks, with the allocator loaded. The limit V8 reports includes the young generation, which at
 * this size would be a good share of it (at the real 4 GB it is 1%): a small one, so its fractions mean what they do in life.
 */
const lowHeap = (s: Sandbox, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_OPTIONS: `--max-old-space-size=160 --max-semi-space-size=1 --import=${ALLOCATOR}`,
  HQ_TEST_ALLOC_FILE: allocFile(s),
  HQ_TEST_MEASURE_FILE: measureFile(s),
  HQ_MEMORY_CHECK_MS: "200",
  HQ_MEMORY_LOG_MS: "400",
  HQ_MEMORY_MIN_UPTIME_MS: "500",
  HQ_MEMORY_BACKOFF_MS: "3600000",
  SUPERVISE_HANG_MS: "2000",
  ...extra,
});

const allocate = (s: Sandbox, target: number, every = false) => fs.writeFileSync(allocFile(s), JSON.stringify({ target, every }));

/** Retained heap after a forced full collection, in bytes. */
async function retained(s: Sandbox): Promise<number> {
  fs.rmSync(measureFile(s), { force: true });
  fs.writeFileSync(`${measureFile(s)}.req`, "");
  const m = await waitFor("the measurement", () => (fs.existsSync(measureFile(s)) ? JSON.parse(fs.readFileSync(measureFile(s), "utf8")) : null), { timeout: 30_000 });
  return m.heapUsed;
}

type LogLine = Record<string, any>;
function memoryLog(s: Sandbox): LogLine[] {
  const f = path.join(s.dataDir, "memory.jsonl");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}
const events = (s: Sandbox, name: string) => memoryLog(s).filter((l) => l.event === name);
const guard = (s: Sandbox) => {
  const f = path.join(s.dataDir, "memory-guard.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { restarts: [] };
};
const crashLog = (s: Sandbox) => {
  const f = path.join(s.dataDir, "crash-hq.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};
const uiUrl = (s: Sandbox) => `ws://127.0.0.1:${s.port}/ws/ui?token=${s.token}`;
const saved = (s: Sandbox) => JSON.parse(fs.readFileSync(path.join(s.dataDir, "hq.json"), "utf8"));
const notifications = async (s: Sandbox) => (await s.state()).notifications as Array<{ title: string; level: string; body: string }>;

/** The HQ process under a supervisor: its one child, once there is just one. */
function hqPid(sup: Proc) {
  const pids = execFileSync("/usr/bin/pgrep", ["-P", String(sup.pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
  assert.equal(pids.length, 1, `expected one child of the supervisor, got ${pids}`);
  return pids[0];
}

/** Hears a turn starting HOLD and answers only once the release file exists; answers anything else at once. Timestamps every turn. */
function holdingBrain(s: Sandbox) {
  fs.writeFileSync(
    path.join(s.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ started: process.pid }) + "\\n");
const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
const reply = () => { say({ type: "system", subtype: "init" }); say({ type: "result", subtype: "success", is_error: false, result: "ok" }); };
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ turn: text, at: Date.now() }) + "\\n");
  if (!text.startsWith("HOLD")) return reply();
  const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(releaseFile(s))})) { clearInterval(t); reply(); } }, 50);
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
}

const turnRecords = (s: Sandbox): Array<{ turn: string; at: number }> =>
  fs.readFileSync(s.turnsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.turn !== undefined);

/** A turn in flight with two queued behind it, on disk. */
async function busyWithQueue(s: Sandbox, logs: () => string) {
  await s.api("/api/garth", { json: { text: "HOLD this one" } });
  await waitFor("the turn to reach the brain", () => s.turns().includes("HOLD this one"), { logs });
  await s.api("/api/garth", { json: { text: "queued one" } });
  await s.api("/api/garth", { json: { text: "queued two" } });
  await waitFor("the queue on disk", () => saved(s).pendingTurns?.general?.length === 2, { logs });
}

// ── the leak ──

/** About 2 MB of made-up state, the size of the real thing, so each snapshot weighs what it does in life. */
function seedLargeState(s: Sandbox) {
  const now = Date.now();
  const tasks = Array.from({ length: 60 }, (_, i) => ({
    id: `t_${i}`, title: `task ${i}`, instruction: "x".repeat(2000), status: "done", outpostId: "nowhere", harness: "shell",
    createdAt: now - i * 1000, updatedAt: now - i * 1000, result: crypto.randomBytes(14_000).toString("hex"), events: [], eventCount: 0, createdBy: "user",
  }));
  fs.writeFileSync(path.join(s.dataDir, "hq.json"), JSON.stringify({ tasks, notifications: [], channels: [{ id: "general", name: "General", createdAt: now, updatedAt: now, transcript: [] }] }));
}

/** A UI socket whose reader has stopped: the handshake completes, then nothing is ever read. */
function stalledPage(s: Sandbox) {
  return new Promise<net.Socket>((resolve, reject) => {
    const c = net.connect(s.port, "127.0.0.1", () => {
      c.write(`GET /ws/ui?token=${s.token} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n\r\n`);
    });
    c.once("error", reject);
    c.once("data", (d) => {
      if (!d.toString().startsWith("HTTP/1.1 101")) return reject(new Error(d.toString().slice(0, 100)));
      c.pause();
      resolve(c);
    });
  });
}

const setVoice = (s: Sandbox, on: boolean) => s.api("/api/settings", { json: { voiceOn: on } }).then((r) => void r.arrayBuffer());

test("the leak: a page that stops reading can't hold the heap, reading pages are untouched, and it is cut off", async () => {
  const s = sandbox();
  seedLargeState(s);
  const hq = await s.startHq(lowHeap(s, { NODE_OPTIONS: `--max-old-space-size=512 --import=${ALLOCATOR}`, HQ_UI_MAX_QUEUED: String(8 * MB), HQ_UI_STALL_MS: "9000", HQ_UI_UNPACED_SNAPSHOT_MS: "1" }));
  const live = new WebSocket(uiUrl(s));
  let liveGot = 0;
  live.on("message", () => liveGot++);
  await new Promise((r, j) => (live.once("open", r), live.once("error", j)));
  await sleep(1000);
  const before = await retained(s);
  const stalled = await stalledPage(s);
  const liveBefore = liveGot;

  const ROUNDS = 80;
  for (let i = 0; i < ROUNDS; i++) {
    await setVoice(s, i % 2 === 0);
    await sleep(40);
  }
  await waitFor("the page that reads to catch up", () => liveGot - liveBefore >= ROUNDS * 0.8, { logs: hq.logs });
  const during = await retained(s);
  // about 2 MB a change without the cap (160 MB here: 233.7 MB for 120 changes on the old code); the cap allows 8 MB and one snapshot
  assert.ok(during - before < 30 * MB, `retained ${Math.round((during - before) / MB)} MB more with a stalled page`);
  const queued = await waitFor("a log line", () => memoryLog(s).filter((l) => l.ui?.pages === 2).at(-1), { logs: hq.logs });
  assert.ok(queued.ui.maxQueuedBytes <= 8 * MB + 4 * MB, `queued ${queued.ui.maxQueuedBytes}`);
  assert.ok(queued.ui.skipped > 0, "nothing was skipped");
  assert.ok(queued.ui.behind >= 1, "not marked as behind");

  await waitFor("the stalled page to be cut off", () => memoryLog(s).at(-1)?.ui?.cutOff === 1 && memoryLog(s).at(-1)?.ui?.pages === 1, { timeout: 20_000, logs: hq.logs });
  assert.match(hq.logs(), /took nothing for \d+ s with \d+ MB queued; cutting it off/);
  await waitFor("the socket's end at the other side", () => stalled.destroyed || (stalled.resume(), false), { timeout: 10_000 }).catch(() => {});
  stalled.destroy();
  const afterCut = await retained(s);
  assert.ok(afterCut - before < 15 * MB, `still holding ${Math.round((afterCut - before) / MB)} MB after cutting it off`);
  assert.equal(live.readyState, live.OPEN, "the page that reads was cut off too");
  live.terminate();
  await s.stop(hq);
});

test("a page that falls behind and recovers is sent the latest state, and isn't cut off", async () => {
  const s = sandbox();
  seedLargeState(s);
  const hq = await s.startHq(lowHeap(s, { NODE_OPTIONS: `--max-old-space-size=512 --import=${ALLOCATOR}`, HQ_UI_MAX_QUEUED: String(4 * MB), HQ_UI_STALL_MS: "60000", HQ_UI_UNPACED_SNAPSHOT_MS: "1" }));
  const page = new WebSocket(uiUrl(s));
  let last: any = null;
  page.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === "snapshot") last = m.state;
  });
  await new Promise((r, j) => (page.once("open", r), page.once("error", j)));
  await waitFor("the first snapshot", () => last);
  page.pause();
  // enough to fill the kernel's buffers and pass the cap
  for (let i = 0; i < 40; i++) {
    await setVoice(s, i % 2 === 0);
    await sleep(30);
  }
  await setVoice(s, false);
  await waitFor("the page to count as behind", () => memoryLog(s).at(-1)?.ui?.behind === 1, { logs: hq.logs });
  await setVoice(s, true); // what it misses while behind
  await sleep(100);
  page.resume();
  await waitFor("the latest state", () => last?.settings?.voiceOn === true && memoryLog(s).at(-1)?.ui?.behind === 0, { timeout: 20_000, logs: hq.logs });
  assert.equal(page.readyState, page.OPEN);
  assert.equal(memoryLog(s).at(-1)?.ui?.cutOff, 0);
  page.terminate();
  await s.stop(hq);
});

// ── the whole path ──

test("real HQ, real supervisor: a running turn holds everything; then a private snapshot, a drained restart, and the queue survives", async () => {
  const s = sandbox();
  holdingBrain(s);
  const sup = await s.startSupervisedHq(lowHeap(s));
  const first = hqPid(sup);
  await busyWithQueue(s, sup.logs);

  allocate(s, 0.78);
  await waitFor("the restart being held by the turn", () => events(s, "restart_blocked").some((e) => /turn is running/.test(e.reason)), { logs: sup.logs });
  await sleep(1500);
  assert.equal(hqPid(sup), first, "restarted under a running turn");
  assert.equal(guard(s).snapshot, undefined, "a snapshot was taken under a running turn");
  assert.deepEqual(s.turns(), ["HOLD this one"], "queued turns ran while a restart was waiting");

  fs.writeFileSync(releaseFile(s), "");
  await waitFor("the new HQ", async () => hqPid(sup) !== first && (await s.api("/api/auth")).ok, { timeout: 60_000, logs: sup.logs });

  // the snapshot: private, one, and it took longer than the watchdog allows without being killed for it
  const snapDir = path.join(s.secretsDir, "heap-snapshots");
  assert.equal(fs.statSync(s.secretsDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(snapDir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(snapDir), ["latest.heapsnapshot"]);
  assert.equal(fs.statSync(path.join(snapDir, "latest.heapsnapshot")).mode & 0o777, 0o600);
  assert.ok(!path.relative(repoRoot, snapDir).split(path.sep).includes("data") && path.relative(s.dataDir, snapDir).startsWith(".."), "in the data directory");
  const rec = guard(s).snapshot;
  assert.equal(rec.state, "ok", JSON.stringify(rec));
  assert.ok(rec.bytes > 10 * MB, `only ${rec.bytes} bytes`);
  assert.ok(rec.ms > 2000, `the snapshot took ${rec.ms} ms, under the 2000 ms watchdog, so this proves nothing about it`);
  assert.equal(events(s, "snapshot_ok").length, 1);
  assert.ok(!sup.logs().includes("HUNG"), "the watchdog killed it during the snapshot");
  assert.match(sup.logs(), /will block for up to \d+ s \(writing a heap snapshot\)/);

  // a drained restart, not a crash
  assert.equal(crashLog(s), "", "it went through the crash path");
  assert.match(sup.logs(), /asked for a restart: its heap reached \d+% of the limit/);
  assert.match(sup.logs(), /asking Headquarters to finish its current turn and save its queue/);
  assert.match(sup.logs(), /restarting \(its heap reached/);

  // the queue: both turns ran once each, in order, only in the new process
  await waitFor("the queue to run", () => s.turns().includes("queued two"), { logs: sup.logs });
  const newBoot = memoryLog(s).find((l) => l.pid === hqPid(sup))!.ts;
  const recs = turnRecords(s);
  assert.deepEqual(recs.map((r) => r.turn).filter((t) => !t.startsWith("[")), ["HOLD this one", "queued one", "queued two"]);
  for (const r of recs.filter((x) => x.turn.startsWith("queued"))) assert.ok(r.at >= newBoot, `${r.turn} ran before the restart`);

  // it doesn't go round again: the heap is back to normal and stays there
  await sleep(3000);
  assert.equal(guard(s).restarts.length, 1);
  assert.equal(events(s, "restart_requested").length, 1);
  const line = memoryLog(s).filter((l) => l.heapUsed !== undefined).at(-1)!;
  assert.ok(line.heapUsed < 0.5 * line.limit, `still at ${line.heapUsed} of ${line.limit}`);
  for (const k of ["heapUsed", "heapTotal", "external", "arrayBuffers", "rss"]) assert.equal(typeof line[k], "number", k);
  await s.stop(sup);
});

test("real HQ: at 90% the operator is warned once, told plainly that a turn is in the way, and it restarts when the turn ends", async () => {
  const s = sandbox();
  holdingBrain(s);
  const sup = await s.startSupervisedHq(lowHeap(s));
  const first = hqPid(sup);
  await busyWithQueue(s, sup.logs);

  allocate(s, 0.92);
  const title = "Headquarters is running out of memory";
  const n = await waitFor("the warning", async () => (await notifications(s)).find((x) => x.title === title), { logs: sup.logs });
  assert.equal(n.level, "warn");
  assert.match(n.body, /can't restart yet because a G\.A\.R\.T\.H\. turn is running/);
  assert.match(n.body, /9\d% of the limit/);
  await sleep(2000); // plenty of checks
  assert.equal((await notifications(s)).filter((x) => x.title === title).length, 1, "warned more than once");
  assert.equal(hqPid(sup), first, "restarted under a running turn");

  fs.writeFileSync(releaseFile(s), "");
  await waitFor("the new HQ", async () => hqPid(sup) !== first && (await s.api("/api/auth")).ok, { timeout: 60_000, logs: sup.logs });
  // above the level where writing one could itself be the abort, so none, and the record says why
  assert.equal(events(s, "snapshot_ok").length, 0);
  assert.match(events(s, "snapshot_skipped")[0].reason, /too close to the heap limit/);
  assert.equal(crashLog(s), "");
  await waitFor("the queue to run", () => s.turns().includes("queued two"), { logs: sup.logs });
  await s.stop(sup);
});

test("real HQ: the supervisor's trial boot takes its time, and the queue is still held and saved until the drain", async () => {
  const s = sandbox();
  holdingBrain(s);
  const sup = await s.startSupervisedHq(lowHeap(s, { SUPERVISE_BOOT_CHECK_MS: "4000", SUPERVISE_HANG_MS: "30000" }), { bootCheck: true });
  const first = hqPid(sup);
  await busyWithQueue(s, sup.logs);
  allocate(s, 0.78);
  await waitFor("the hold", () => events(s, "restart_blocked").length > 0, { logs: sup.logs });
  fs.writeFileSync(releaseFile(s), "");
  await waitFor("the trial boot to begin", () => sup.logs().includes("boot check: trying"), { timeout: 40_000, logs: sup.logs });
  await waitFor("it to pass", () => sup.logs().includes("boot check passed"), { timeout: 60_000, logs: sup.logs });
  // (the stub's wordless reply earns HQ's one [system] reminder, which belongs to the turn that is ending)
  assert.deepEqual(s.turns().filter((t) => t.startsWith("queued")), [], "queued turns ran during the trial boot");
  assert.equal(saved(s).pendingTurns?.general?.length, 2, "the queue isn't on disk");
  await waitFor("the new HQ", async () => sup.logs().includes("restarting (its heap reached") && (await s.api("/api/auth")).ok, { timeout: 60_000, logs: sup.logs });
  await waitFor("the queue to run", () => s.turns().includes("queued two"), { logs: sup.logs });
  assert.notEqual(hqPid(sup), first);
  assert.equal(crashLog(s), "");
  await s.stop(sup);
});

test("real HQ: a heap that comes straight back can't make a restart loop: the waits double, one snapshot, and the operator is told once", async () => {
  const s = sandbox();
  // on every boot, as a leak that can't be restarted away would be
  allocate(s, 0.8, true);
  const sup = await s.startSupervisedHq(lowHeap(s, { HQ_MEMORY_BACKOFF_MS: "3000", SUPERVISE_HANG_MS: "20000" }));
  const started = Date.now();
  const title = "Headquarters' memory problem is recurring";
  await waitFor("the third restart", () => guard(s).restarts.length >= 3, { timeout: 90_000, logs: sup.logs });
  const elapsed = Date.now() - started;
  const r: number[] = guard(s).restarts;
  // 3 s after the first, 6 s after the second: a boot takes a few seconds on top, but it may never go faster
  assert.ok(r[1] - r[0] >= 3000, `${r[1] - r[0]} ms between the first two`);
  assert.ok(r[2] - r[1] >= 6000, `${r[2] - r[1]} ms between the next two`);
  await waitFor("HQ back", async () => (await s.api("/api/auth")).ok, { timeout: 30_000, logs: sup.logs });
  const told = await waitFor("the operator hearing of it", async () => (await notifications(s)).filter((x) => x.title === title), { logs: sup.logs });
  assert.equal(told.length, 1, "told more than once");
  assert.match(told[0].body, /can't become a loop/);
  assert.ok(events(s, "restart_backed_off").length >= 1, "never backed off");
  assert.ok(events(s, "snapshot_ok").length <= 1, "more than one snapshot");
  assert.equal(crashLog(s), "", "it crashed");
  assert.ok(!sup.logs().includes("STOPPED"));
  assert.ok(elapsed > 8000);
  await s.stop(sup);
});

test("under a supervisor from before this: no answer means no snapshot, and it drains and exits 75 itself", async () => {
  const s = sandbox();
  holdingBrain(s);
  // what the running supervisor is until the service restarts: it ignores the new messages and honours exit 75
  const script = path.join(s.root, "old-supervisor.mjs");
  const exits = path.join(s.root, "exits.jsonl");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const run = () => {
  const c = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  c.on("message", () => {});
  c.on("exit", (code, signal) => {
    fs.appendFileSync(${JSON.stringify(exits)}, JSON.stringify({ code, signal }) + "\\n");
    if (code === 75) run();
  });
};
run();
process.on("SIGTERM", () => process.exit(0));
`,
  );
  const sup = await s.startHqUnder(script, lowHeap(s));
  await s.api("/api/garth", { json: { text: "HOLD this one" } });
  await waitFor("the turn to reach the brain", () => s.turns().includes("HOLD this one"), { logs: sup.logs });
  await s.api("/api/garth", { json: { text: "queued one" } });
  allocate(s, 0.78);
  await waitFor("the hold", () => events(s, "restart_blocked").length > 0, { logs: sup.logs });
  fs.writeFileSync(releaseFile(s), "");
  await waitFor("exit 75", () => fs.existsSync(exits), { timeout: 40_000, logs: sup.logs });
  assert.deepEqual(JSON.parse(fs.readFileSync(exits, "utf8").trim().split("\n")[0]), { code: 75, signal: null });
  assert.match(events(s, "snapshot_skipped")[0].reason, /can't hold its hang watchdog/);
  assert.ok(!fs.existsSync(path.join(s.secretsDir, "heap-snapshots", "latest.heapsnapshot")), "a snapshot with the watchdog still armed");
  assert.equal(events(s, "restart_self_drain").length, 1);
  await waitFor("the queue to run after it", () => s.turns().includes("queued one"), { timeout: 40_000, logs: sup.logs });
  await s.stop(sup);
});

test("the allocator can't run outside the sandbox, and nothing in src/ refers to it", () => {
  for (const f of fs.readdirSync(path.join(repoRoot, "apps/hq/src"))) {
    if (f.endsWith(".ts")) assert.ok(!fs.readFileSync(path.join(repoRoot, "apps/hq/src", f), "utf8").includes("memory-allocator"), f);
  }
  const trigger = path.join(dir, "trigger.json");
  const entry = path.join(dir, "src", "index.ts");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `(async () => { await import(${JSON.stringify(ALLOCATOR)}); setTimeout(async () => { console.log((await import("node:fs")).existsSync(${JSON.stringify(trigger)}), process.memoryUsage().heapUsed < 100e6); process.exit(0); }, 400); })();`);
  // shaped like HQ, with each of the conditions missing in turn: a one-time trigger stays where it is, so it never ran
  fs.writeFileSync(trigger, JSON.stringify({ target: 0.9 }));
  for (const env of [
    { HQ_NO_DOTENV: "1", HQ_DATA_DIR: "/home/somebody/headquarters/data", HQ_PORT: "5999" },
    { HQ_DATA_DIR: dir, HQ_PORT: "5999" },
    { HQ_NO_DOTENV: "1", HQ_DATA_DIR: dir, HQ_PORT: "4800" },
  ]) {
    const out = execFileSync(process.execPath, ["--import", "tsx", entry], { cwd: path.join(repoRoot, "apps/hq"), env: { PATH: "/usr/bin:/bin", HOME: dir, HQ_TEST_ALLOC_FILE: trigger, ...env }, encoding: "utf8" });
    assert.equal(out.trim(), "true true", JSON.stringify(env));
  }
});

// ── the rules, with the level stated ──

async function watch(level: () => number, opts: { blocked?: () => string | null; mid?: () => boolean; supervised?: boolean; guard?: object } = {}) {
  const data = fs.mkdtempSync(path.join(dir, "w-"));
  process.env.HQ_MEMORY_MIN_UPTIME_MS = "1";
  process.env.HQ_MEMORY_BACKOFF_MS = "3600000";
  process.env.HQ_MEMORY_CHECK_MS = "3600000";
  const { MemoryWatch } = await import("../src/memory.ts");
  // a recent snapshot on record, so that these never write one into the test process
  fs.writeFileSync(path.join(data, "memory-guard.json"), JSON.stringify({ restarts: [], snapshot: { state: "ok", at: Date.now(), pid: 1 }, ...opts.guard }));
  const log = { sent: [] as any[], held: 0, released: 0, notes: [] as any[] };
  const world = { notify: (n: unknown) => log.notes.push(n), flush() {} };
  const w = new MemoryWatch({
    world: world as never,
    dataDir: data,
    supervised: opts.supervised ?? true,
    send: (m) => {
      log.sent.push(m);
      if ((m as { type: string }).type === "request_restart") queueMicrotask(() => w.onMessage({ type: "restart_accepted" }));
    },
    blockedBy: opts.blocked ?? (() => null),
    midTurn: opts.mid ?? (() => false),
    holdTurns: () => void log.held++,
    releaseTurns: () => void log.released++,
    busyChanged() {},
    drainAndExit: async () => assert.fail("should not self-drain"),
    probes: () => ({}),
    reading: level,
  });
  await sleep(5); // past the minimum uptime
  return { w, log, data };
}

test("a live call: no hold, no restart and no snapshot however full the heap, and the warning says so", async () => {
  const { w, log } = await watch(() => 0.95, { blocked: () => "a live call is on" });
  for (let i = 0; i < 3; i++) await w.check();
  assert.equal(log.held, 0, "turns held during a call: its replies would never come");
  assert.deepEqual(log.sent, []);
  assert.equal(log.notes.length, 1);
  assert.match(log.notes[0].body, /can't restart yet because a live call is on/);
  assert.equal(w.restartWanted, false);
});

test("a call that starts while turns are held lets them go at once", async () => {
  let call: string | null = null;
  let mid = true;
  const { w, log } = await watch(() => 0.8, { blocked: () => call, mid: () => mid });
  await w.check();
  assert.equal(log.held, 1, "should hold new turns behind the running one");
  assert.deepEqual(log.sent, [], "asked with a turn running");
  call = "a live call is on";
  await w.check();
  assert.equal(log.released, 1);
  mid = false;
  await w.check();
  assert.deepEqual(log.sent, [], "asked during the call");
  call = null;
  await w.check();
  assert.equal(log.sent[0]?.type, "request_restart");
  w.callOff();
});

test("a refusal from the supervisor releases the turns, and the back-off paces the next try", async () => {
  const { w, log, data } = await watch(() => 0.8);
  await w.check();
  await sleep(5);
  assert.equal(log.sent[0]?.type, "request_restart");
  assert.equal(w.restartWanted, true);
  // the supervisor's typecheck and trial boot take a while, and the request it is working on must not count against itself
  for (let i = 0; i < 3; i++) await w.check();
  assert.equal(log.released, 0, "turns let go while the supervisor was still on its gates");
  assert.equal(w.restartWanted, true);
  w.onMessage({ type: "restart_refused", reason: "the code on disk failed its typecheck" });
  assert.equal(log.released, 1);
  assert.equal(w.restartWanted, false);
  for (let i = 0; i < 3; i++) await w.check();
  assert.equal(log.sent.filter((m) => m.type === "request_restart").length, 1, "asked again straight away");
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, "memory-guard.json"), "utf8")).restarts.length, 1);
});

test("with no supervisor it can't restart, says so, and never holds turns", async () => {
  const { w, log } = await watch(() => 0.95, { supervised: false });
  for (let i = 0; i < 2; i++) await w.check();
  assert.equal(log.held, 0);
  assert.deepEqual(log.sent, []);
  assert.match(log.notes[0].body, /can't restart itself: please restart it/);
});

test("a snapshot that killed the process is recorded as such at the next boot, and not tried again straight away", async () => {
  const { w, data } = await watch(() => 0.1, { guard: { snapshot: { state: "started", at: Date.now(), pid: 1 } } });
  w.start();
  const g = JSON.parse(fs.readFileSync(path.join(data, "memory-guard.json"), "utf8"));
  assert.equal(g.snapshot.state, "failed");
  assert.match(g.snapshot.reason, /died while writing/);
});
