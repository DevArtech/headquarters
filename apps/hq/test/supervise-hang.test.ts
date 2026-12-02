// scripts/supervise.mjs: a child that stops answering is killed and counted, a sleeping machine isn't mistaken for a hang,
// and giving up on repeated crashes turns into a slow retry in safe mode. Stub children, except where the file says.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { Sandbox, isAlive, repoRoot, sleep, tempDir, waitFor, type Proc } from "./helpers.ts";

// these are about what happens to turns waiting in the queue, so messages must wait there rather than steer the turn under way
process.env.GARTH_STEER = "off";

const dir = tempDir();
const stops: Array<() => void> = [];
const sandboxes: Sandbox[] = [];
after(async () => {
  for (const s of stops) s();
  for (const s of sandboxes) await s.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** A supervisor around a stub child, each with its own root, and the stub's starts on record. Own process group, so its child goes with it. */
function supervised(body: string, env: NodeJS.ProcessEnv = {}, opts: { hangWatch?: boolean } = {}) {
  const root = path.join(dir, `s${++n}`);
  const watched = path.join(root, "src");
  fs.mkdirSync(watched, { recursive: true });
  fs.mkdirSync(path.join(root, "data"));
  const starts = path.join(root, "starts.jsonl");
  const entry = path.join(root, "stub.mjs");
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
const record = (o) => fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify(o) + "\\n");
record({ pid: process.pid, safe: process.env.HQ_SAFE_MODE ?? null, crashLog: process.env.HQ_CRASH_LOG ?? null, reason: process.env.HQ_RESTART_REASON ?? null });
${body}`,
  );
  const c = spawn(
    process.execPath,
    [path.join(repoRoot, "scripts/supervise.mjs"), "--name", "test", "--entry", entry, "--root", root, "--watch", watched, ...(opts.hangWatch === false ? [] : ["--hang-watch"])],
    { cwd: path.join(repoRoot, "apps/hq"), env: { PATH: "/usr/bin:/bin", HOME: root, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const kill = () => {
    try {
      process.kill(-c.pid!, "SIGKILL");
    } catch {}
  };
  stops.push(kill);
  let out = "";
  c.stdout!.on("data", (d) => (out += d));
  c.stderr!.on("data", (d) => (out += d));
  return {
    c,
    kill, // the hanging stubs spin a CPU: don't leave them running behind the next test
    root,
    watched,
    logs: () => out,
    crashLog: () => (fs.existsSync(path.join(root, "data/crash-test.log")) ? fs.readFileSync(path.join(root, "data/crash-test.log"), "utf8") : ""),
    starts: (): Array<{ pid: number; safe: string | null; crashLog: string | null; reason: string | null }> =>
      fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [],
  };
}

const ANSWERS = `process.on("message", (m) => m.type === "ping" && process.send({ type: "pong" }));
process.send({ type: "ready", ping: true });
setInterval(() => {}, 60000);`;
/** Answers for a moment, then its event loop blocks for good: what a hang is. */
const HANGS_AFTER = (ms: number) => `process.on("message", (m) => m.type === "ping" && process.send({ type: "pong" }));
process.send({ type: "ready", ping: true });
setTimeout(() => { for (;;); }, ${ms});`;

test("a child that stops answering is killed, logged and restarted through the crash path", async () => {
  const s = supervised(HANGS_AFTER(300), { SUPERVISE_HANG_MS: "1000", SUPERVISE_MAX_CRASHES: "50" });
  await waitFor("the second start", () => s.starts().length >= 2, { timeout: 15_000, logs: s.logs });
  assert.match(s.logs(), /HUNG/);
  assert.match(s.logs(), /process exited \(SIGKILL\)/);
  assert.match(s.logs(), /restarting in 1000ms/);
  assert.ok(!isAlive(s.starts()[0].pid), "the hung child is still alive");
  const log = s.crashLog();
  assert.match(log, /hung: no answer for \d+ s; killing pid/);
  assert.match(log, /exit SIGKILL \(hung\) \(crash 1\)/);
  assert.match(s.starts()[1].reason ?? "", /stopped responding/);
  s.kill();
});

test("a hang counts toward the cap even though noticing it takes longer than STABLE_MS", async () => {
  // what the defaults are (90 s to notice, 60 s to be stable): without care every hang would look stable and never count
  const s = supervised(HANGS_AFTER(50), { SUPERVISE_HANG_MS: "800", SUPERVISE_STABLE_MS: "300", SUPERVISE_MAX_CRASHES: "2", SUPERVISE_RETRY_MS: "3600000" });
  await waitFor("the supervisor to give up", () => s.logs().includes("STOPPED"), { timeout: 20_000, logs: s.logs });
  assert.match(s.crashLog(), /\(crash 2\)/);
  assert.equal(s.starts().length, 2);
  s.kill();
});

test("a SIGTERM from outside isn't a crash: restarted, not counted, not in the crash log; a real crash and a hang still count", async () => {
  // dies by itself once a file appears, so the same stub can be stopped by signals first and really crash afterwards
  const crashFile = path.join(dir, `crash-now-${n + 1}`);
  const s = supervised(`process.on("message", (m) => m.type === "ping" && process.send({ type: "pong" }));
process.send({ type: "ready", ping: true });
setInterval(() => { if (fs.existsSync(${JSON.stringify(crashFile)})) process.exit(3); }, 50);`, { SUPERVISE_MAX_CRASHES: "2", SUPERVISE_RETRY_MS: "3600000" });
  // more signals than the cap: if they counted, the supervisor would have given up long before the last
  for (let i = 1; i <= 4; i++) {
    await waitFor(`start ${i}`, () => s.starts().length === i, { timeout: 15_000, logs: s.logs });
    await sleep(150); // past its boot, and with its signal handling at the default
    process.kill(s.starts()[i - 1].pid, "SIGTERM");
  }
  await waitFor("the restart after the last", () => s.starts().length === 5, { timeout: 15_000, logs: s.logs });
  assert.match(s.logs(), /stopped by a signal/);
  assert.match(s.starts()[4].reason ?? "", /stopped by a signal/);
  assert.equal(s.crashLog(), "", "nothing in the crash log");
  assert.ok(!s.logs().includes("STOPPED"));

  // the first real crash is crash 1, the second reaches the cap of 2
  fs.writeFileSync(crashFile, "");
  await waitFor("the supervisor to give up", () => s.logs().includes("STOPPED"), { timeout: 20_000, logs: s.logs });
  assert.match(s.crashLog(), /exit 3 \(crash 1\)/);
  assert.match(s.crashLog(), /exit 3 \(crash 2\)/);
  s.kill();

  // and one killed for hanging is SIGKILL, through the crash path, whatever came before
  const h = supervised(HANGS_AFTER(50), { SUPERVISE_HANG_MS: "800", SUPERVISE_STABLE_MS: "300", SUPERVISE_MAX_CRASHES: "50" });
  await waitFor("the hang to be counted", () => /exit SIGKILL \(hung\) \(crash 1\)/.test(h.crashLog()), { timeout: 15_000, logs: h.logs });
  h.kill();
});

test("a child that keeps answering isn't touched, busy or not", async () => {
  const s = supervised(`process.send({ type: "busy", busy: true, garth: true });\n${ANSWERS}`, { SUPERVISE_HANG_MS: "400" });
  await sleep(1500);
  assert.equal(s.starts().length, 1);
  assert.equal(s.crashLog(), "");
  assert.ok(isAlive(s.starts()[0].pid));
});

test("no hang detection unless both sides opted in: outposts stay safe by default", async () => {
  const hanging = `setTimeout(() => { for (;;); }, 50);`;
  // an outpost's supervisor runs without --hang-watch, even if a child announces support
  const noFlag = supervised(`process.send({ type: "ready", ping: true });\n${hanging}`, { SUPERVISE_HANG_MS: "300" }, { hangWatch: false });
  // and an outpost's child doesn't announce it, whatever the supervisor was started with
  const noAnnounce = supervised(`process.send({ type: "ready" });\n${hanging}`, { SUPERVISE_HANG_MS: "300" });
  await sleep(1500);
  for (const s of [noFlag, noAnnounce]) {
    assert.equal(s.starts().length, 1);
    assert.ok(isAlive(s.starts()[0].pid), "killed without opting in");
    assert.ok(!s.logs().includes("HUNG"));
    s.kill();
  }
  const real = fs.readFileSync(path.join(repoRoot, "apps/outpost/src/index.ts"), "utf8");
  assert.ok(real.includes(`process.send!({ type: "ready" })`), "the real outpost's ready message changed: it must not announce ping by default");
  assert.ok(!JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/outpost/package.json"), "utf8")).scripts.dev.includes("--hang-watch"));
  assert.ok(JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/hq/package.json"), "utf8")).scripts.dev.includes("--hang-watch"));
});

/** The machine sleeps: nothing runs, supervisor included. Freezing the supervisor is what that looks like from inside it. */
async function sleepMachine(s: ReturnType<typeof supervised>, ms: number) {
  s.c.kill("SIGSTOP");
  await sleep(ms);
  s.c.kill("SIGCONT");
}

test("a machine that slept isn't a hang: the wait starts over", async () => {
  const s = supervised(ANSWERS, { SUPERVISE_HANG_MS: "1000" });
  await waitFor("the child to be answering", () => s.starts().length === 1, { logs: s.logs });
  await sleep(500);
  await sleepMachine(s, 2500);
  await waitFor("the supervisor to notice the gap", () => s.logs().includes("the machine slept"), { logs: s.logs });
  await sleep(800);
  assert.ok(!s.logs().includes("HUNG"), s.logs());
  assert.equal(s.starts().length, 1, "killed after a sleep");
  assert.equal(s.crashLog(), "");
  assert.ok(isAlive(s.starts()[0].pid));
});

test("the same gap, with the sleep check turned off, would have killed it: the test above tests something", async () => {
  const s = supervised(ANSWERS, { SUPERVISE_HANG_MS: "1000", SUPERVISE_SLEEP_GAP_MS: "3600000" });
  await waitFor("the child to be answering", () => s.starts().length === 1, { logs: s.logs });
  await sleep(500);
  await sleepMachine(s, 2500);
  await waitFor("the kill", () => s.logs().includes("HUNG"), { logs: s.logs });
});

test("a sleep doesn't hide a real hang: one that outlasts the fresh wait is still killed", async () => {
  const s = supervised(HANGS_AFTER(100), { SUPERVISE_HANG_MS: "1000", SUPERVISE_MAX_CRASHES: "50" });
  await waitFor("the child", () => s.starts().length === 1, { logs: s.logs });
  await sleep(200);
  await sleepMachine(s, 2000);
  await waitFor("the kill", () => s.logs().includes("HUNG"), { timeout: 10_000, logs: s.logs });
  s.kill();
});

const DIES = `process.send({ type: "ready" }); setTimeout(() => process.exit(1), 20);`;

test("the crash cap stops rapid restarts, then one safe-mode attempt per retry interval", async () => {
  const s = supervised(DIES, { SUPERVISE_MAX_CRASHES: "3", SUPERVISE_RETRY_MS: "2500" });
  await waitFor("the cap", () => s.logs().includes("STOPPED"), { timeout: 15_000, logs: s.logs });
  assert.equal(s.starts().length, 3);
  assert.ok(s.starts().every((x) => x.safe === null), "safe mode before the cap");
  assert.match(s.logs(), /crashed 3 times/);
  assert.match(s.logs(), /crash log: .*crash-test\.log/);

  await sleep(1000);
  assert.equal(s.starts().length, 3, "restarted before the retry interval");
  await waitFor("the first retry", () => s.starts().length === 4, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[3].safe, "1");
  assert.equal(s.starts()[3].crashLog, path.join(s.root, "data/crash-test.log"));
  // it crashed again: back to waiting, not to a burst of restarts
  await sleep(1000);
  assert.equal(s.starts().length, 4, "a failed retry started a new burst");
  await waitFor("the second retry", () => s.starts().length === 5, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[4].safe, "1");
});

test("after giving up, a code change retries at once, in safe mode", async () => {
  const s = supervised(DIES, { SUPERVISE_MAX_CRASHES: "2", SUPERVISE_RETRY_MS: "3600000" });
  await waitFor("the cap", () => s.logs().includes("STOPPED"), { timeout: 10_000, logs: s.logs });
  const before = s.starts().length;
  fs.writeFileSync(path.join(s.watched, "fix.ts"), "1");
  await waitFor("the restart", () => s.starts().length > before, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[before].safe, "1");
  // a crash on the way doesn't drop back to normal boots
  await waitFor("the backoff restart", () => s.starts().length > before + 1, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[before + 1].safe, "1");
});

test("a boot that fails repeatedly gets the same slow retry", async () => {
  const s = supervised(`process.exit(1);`, { SUPERVISE_RETRY_MS: "800" });
  await waitFor("giving up", () => s.logs().includes("failed to start 3 times"), { timeout: 15_000, logs: s.logs });
  await waitFor("the retry", () => s.starts().length >= 4, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[3].safe, "1");
});

test("a safe-mode child that stays up leaves safe mode, and only an answer counts for one that understands it", async () => {
  // dies the first two times; the third, in safe mode, stays up until told it may leave, confirms, and then dies
  const bootsFile = path.join(dir, "boots-file");
  fs.writeFileSync(bootsFile, "");
  const s = supervised(
    `const boots = fs.readFileSync(process.env.BOOTS_FILE, "utf8").length;
fs.appendFileSync(process.env.BOOTS_FILE, "x");
if (boots < 2) { process.send({ type: "ready" }); setTimeout(() => process.exit(1), 20); }
else if (boots === 2) {
  process.on("message", (m) => {
    if (m.type !== "leave_safe_mode") return;
    process.send({ type: "safe_mode_left", reason: "stable" });
    setTimeout(() => process.exit(1), 50);
  });
  process.send({ type: "ready", safeMode: true });
  setInterval(() => {}, 60000);
} else { process.send({ type: "ready" }); setInterval(() => {}, 60000); }`,
    { SUPERVISE_MAX_CRASHES: "2", SUPERVISE_RETRY_MS: "300", SUPERVISE_STABLE_MS: "600", BOOTS_FILE: bootsFile },
  );
  await waitFor("it to leave safe mode", () => s.logs().includes("left safe mode (stable)"), { timeout: 15_000, logs: s.logs });
  await waitFor("the next boot", () => s.starts().length >= 4, { timeout: 5000, logs: s.logs });
  assert.equal(s.starts()[2].safe, "1");
  assert.equal(s.starts()[3].safe, null, "still in safe mode after leaving it");
  assert.ok(!s.logs().slice(s.logs().indexOf("left safe mode")).includes("STOPPED"), "the crash count wasn't cleared");
});

test("a safe-mode child that never confirms stays in safe mode: being alive isn't enough once it says it understands", async () => {
  const bootsFile = path.join(dir, "boots-file-2");
  fs.writeFileSync(bootsFile, "");
  const s = supervised(
    `const boots = fs.readFileSync(process.env.BOOTS_FILE, "utf8").length;
fs.appendFileSync(process.env.BOOTS_FILE, "x");
if (boots < 1) { process.send({ type: "ready" }); setTimeout(() => process.exit(1), 20); }
else { process.send({ type: "ready", safeMode: true }); setInterval(() => {}, 60000); }`,
    { SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "200", SUPERVISE_STABLE_MS: "300", BOOTS_FILE: bootsFile },
  );
  await waitFor("the safe boot", () => s.starts().length >= 2, { timeout: 10_000, logs: s.logs });
  await sleep(1000);
  assert.ok(!s.logs().includes("left safe mode"), s.logs());
  s.kill();
});

// ── the real HQ under the real supervisor ──

function sandbox() {
  const s = new Sandbox();
  sandboxes.push(s);
  return s;
}

/** The HQ process under a supervisor: the supervisor's only node child. */
function hqPid(sup: Proc) {
  const pids = execFileSync("/usr/bin/pgrep", ["-P", String(sup.pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
  assert.equal(pids.length, 1, `expected one child of the supervisor, got ${pids}`);
  return pids[0];
}

const saved = (s: Sandbox) => JSON.parse(fs.readFileSync(path.join(s.dataDir, "hq.json"), "utf8"));

test("real HQ: it answers pings for longer than the limit, and a frozen one is killed and comes back", async () => {
  const s = sandbox();
  const sup = await s.startSupervisedHq({ SUPERVISE_HANG_MS: "3000" });
  const first = hqPid(sup);
  await sleep(5000);
  assert.equal(hqPid(sup), first, `killed a healthy HQ:\n${sup.logs()}`);
  assert.ok(!sup.logs().includes("HUNG"));

  process.kill(first, "SIGSTOP");
  await waitFor("the kill", () => sup.logs().includes("HUNG"), { timeout: 10_000, logs: sup.logs });
  await waitFor("a new HQ", async () => hqPid(sup) !== first && (await s.api("/api/auth")).ok, { timeout: 30_000, logs: sup.logs });
  assert.match(fs.readFileSync(path.join(s.dataDir, "crash-hq.log"), "utf8"), /hung: no answer/);
  await s.stop(sup);
});

/** A brain that hears a turn starting with HANG and then says nothing; it answers anything else. */
function hangingBrain(s: Sandbox) {
  fs.writeFileSync(
    path.join(s.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ started: process.pid }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ turn: text }) + "\\n");
  if (text.startsWith("HANG")) return;
  const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
  say({ type: "system", subtype: "init" });
  say({ type: "result", subtype: "success", is_error: false, result: "ok" });
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
}

/** HQ dies with a turn in flight and two more queued behind it, on disk. */
async function poisonedHq(s: Sandbox) {
  hangingBrain(s);
  const hq = await s.startHq();
  await s.api("/api/garth", { json: { text: "HANG poison" } });
  await waitFor("the poison to reach the brain", () => s.turns().includes("HANG poison"), { logs: hq.logs });
  await s.api("/api/garth", { json: { text: "queued one" } });
  await s.api("/api/garth", { json: { text: "queued two" } });
  await waitFor("the queue on disk", () => saved(s).pendingTurns?.general?.length === 2, { logs: hq.logs });
  hq.child.kill("SIGKILL");
  await hq.exited;
}

const notifications = async (s: Sandbox) => (await s.state()).notifications as Array<{ title: string; level: string; body: string }>;

test("real HQ in safe mode: no turn runs, they stay saved, new events wait, and the operator is told", async () => {
  const s = sandbox();
  await poisonedHq(s);
  const startsBefore = s.brainStarts();
  const turnsBefore = s.turns().length;
  const hq = await s.startHq({ HQ_SAFE_MODE: "1", HQ_CRASH_LOG: "/some/where/crash-hq.log" });

  const n = await waitFor("the notification", async () => (await notifications(s)).find((x) => x.title.includes("safe mode")), { logs: hq.logs });
  assert.equal(n.level, "warn");
  assert.match(n.body, /crashed repeatedly/);
  assert.match(n.body, /\/some\/where\/crash-hq\.log/);
  assert.match(n.body, /3 G\.A\.R\.T\.H\. turns are held/);

  // new event turns wait too: a page load's briefing is one such
  const brief = await s.api("/api/garth/briefing", { json: {} });
  assert.ok(brief.ok);
  await sleep(1500);
  assert.equal(s.turns().length, turnsBefore, `a turn ran in safe mode: ${s.turns().slice(turnsBefore)}`);
  assert.equal(s.brainStarts(), startsBefore, "a brain started in safe mode");
  const held: Array<{ text: string }> = saved(s).pendingTurns.general;
  assert.ok(held.some((t) => t.text === "queued one") && held.some((t) => t.text === "queued two"));
  assert.ok(held.some((t) => t.text.includes("Headquarters went down")), "the interrupted turn should be reported later");
  assert.ok(held.some((t) => t.text.startsWith("[briefing]")));
  assert.ok(!held.some((t) => t.text === "HANG poison"), "the poison was put back on the queue");

  // still held across another boot, without a second push for the same outage
  hq.child.kill("SIGKILL");
  await hq.exited;
  const again = await s.startHq({ HQ_SAFE_MODE: "1", HQ_CRASH_LOG: "/some/where/crash-hq.log" });
  await sleep(1000);
  assert.equal(s.turns().length, turnsBefore);
  assert.equal((await notifications(s)).filter((x) => x.title.includes("crashed repeatedly")).length, 1, "notified again for the same outage");

  // an operator message ends it: held turns in order, then the message
  const said = await s.api("/api/garth", { json: { text: "hello again" } });
  assert.ok(said.ok);
  await waitFor("the message to run", () => s.turns().includes("hello again"), { logs: again.logs });
  const ran = s.turns().slice(turnsBefore);
  const at = (t: string) => ran.findIndex((x) => x.includes(t));
  assert.ok(at("Headquarters went down") < at("queued one") && at("queued one") < at("queued two") && at("queued two") < at("hello again"), `wrong order: ${ran}`);
  assert.ok(!ran.includes("HANG poison"), "the poison ran again");
  assert.ok((await notifications(s)).some((x) => x.title === "Headquarters left safe mode"));
  await s.stop(again);
});

test("real HQ: repeated crashes under the supervisor end in safe mode, and a stable period releases the held turns", async () => {
  const s = sandbox();
  hangingBrain(s);
  const sup = await s.startSupervisedHq({ SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "1000", SUPERVISE_STABLE_MS: "4000", SUPERVISE_HANG_MS: "60000" });
  await s.api("/api/garth", { json: { text: "HANG poison" } });
  await waitFor("the poison to reach the brain", () => s.turns().includes("HANG poison"), { logs: sup.logs });
  await s.api("/api/garth", { json: { text: "queued one" } });
  await waitFor("the queue on disk", () => saved(s).pendingTurns?.general?.length === 1, { logs: sup.logs });
  process.kill(hqPid(sup), "SIGKILL");
  await waitFor("the supervisor to give up", () => sup.logs().includes("STOPPED"), { logs: sup.logs });

  const n = await waitFor("safe mode's notification", async () => (await notifications(s)).find((x) => x.title.includes("safe mode")), { timeout: 30_000, logs: sup.logs });
  assert.ok(n.body.includes(path.join(s.dataDir, "crash-hq.log")), n.body);
  assert.ok(!s.turns().includes("queued one"), "a queued turn ran in safe mode");
  assert.equal(s.turns().filter((t) => t === "HANG poison").length, 1);

  await waitFor("the stable period to release it", () => s.turns().includes("queued one"), { timeout: 15_000, logs: sup.logs });
  await waitFor("the supervisor to hear", () => sup.logs().includes("left safe mode (stable)"), { logs: sup.logs });
  assert.equal(s.turns().filter((t) => t === "HANG poison").length, 1, "the poison ran again");
  await s.stop(sup);
});

test("real HQ: a code change restarts a safe-mode HQ straight away, its held turns don't make it look busy", async () => {
  const s = sandbox();
  hangingBrain(s);
  const sup = await s.startSupervisedHq({ SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "500", SUPERVISE_STABLE_MS: "600000", SUPERVISE_HANG_MS: "60000" });
  await s.api("/api/garth", { json: { text: "HANG poison" } });
  await waitFor("the poison to reach the brain", () => s.turns().includes("HANG poison"), { logs: sup.logs });
  await s.api("/api/garth", { json: { text: "queued one" } });
  await waitFor("the queue on disk", () => saved(s).pendingTurns?.general?.length === 1, { logs: sup.logs });
  process.kill(hqPid(sup), "SIGKILL");
  await waitFor("safe mode", async () => (await notifications(s)).some((x) => x.title.includes("safe mode")), { timeout: 30_000, logs: sup.logs });
  const safeHq = hqPid(sup);

  fs.writeFileSync(path.join(s.root, "watched", "fix.ts"), "1");
  await waitFor("the restart onto the new code", async () => {
    const pid = hqPid(sup);
    return pid !== safeHq && (await s.api("/api/auth")).ok;
  }, { timeout: 30_000, logs: sup.logs });
  assert.ok(!sup.logs().includes("restart deferred"), "held turns made it look busy");
  await sleep(1000);
  assert.ok(!s.turns().includes("queued one"), "a restart let the held turns go");
  assert.ok(saved(s).pendingTurns.general.some((t: { text: string }) => t.text === "queued one"));
  await s.stop(sup);
});
