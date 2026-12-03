// scripts/supervise.mjs --boot-check: code that typechecks but crashes never replaces a working child. Stub children
// for how the supervisor behaves; a real HQ as the throwaway for what it can reach, and a real HQ under the real
// supervisor for the whole path. The phone, the real daemon and port 4800 are out of reach throughout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { guard, isAlive, realSignalDaemons, repoRoot, Sandbox, sleep, tempDir, waitFor, type RealDaemon } from "./helpers.ts";

const dir = tempDir();
const stops: Array<() => void> = [];
const sandboxes: Sandbox[] = [];
const realDaemons: RealDaemon[] = realSignalDaemons();
after(async () => {
  for (const s of stops) s();
  for (const s of sandboxes) await s.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

const TOKEN_IN_OUTPUT = "token=abcdef0123456789";

/**
 * The stub stands for HQ. Throwaway or not is decided the way it is for the real one, by HQ_BOOT_CHECK; how the "code in
 * the working tree" behaves is read from `mode` when it boots, so writing that file is editing the code:
 *   good: fine. crash: throws 300 ms after ready. never-ready: stays silent. deaf: ready, but doesn't answer HTTP.
 * The running stub reads `busy` every 50 ms ("garth" means G.A.R.T.H. is mid-turn), and records what it is told.
 */
const STUB = (root: string) => `import fs from "node:fs";
import http from "node:http";
const file = (n) => ${JSON.stringify(root)} + "/" + n;
const record = (n, o) => fs.appendFileSync(file(n), JSON.stringify(o) + "\\n");
const mode = fs.readFileSync(file("mode"), "utf8").trim();
const throwaway = process.env.HQ_BOOT_CHECK === "1";
if (throwaway) {
  record("checks.jsonl", { pid: process.pid, at: Date.now(), mode, env: process.env });
  if (mode === "never-ready") setInterval(() => {}, 60000);
  else if (mode === "deaf") { process.send({ type: "ready" }); setInterval(() => {}, 60000); }
  else {
    const server = http.createServer((req, res) => {
      record("requests.jsonl", { url: req.url, auth: req.headers.authorization === "Bearer " + process.env.HQ_TOKEN });
      res.statusCode = req.headers.authorization === "Bearer " + process.env.HQ_TOKEN ? 200 : 401;
      res.end("{}");
    });
    server.listen(Number(process.env.HQ_PORT), process.env.HQ_HOST, () => {
      process.send({ type: "ready" });
      if (mode === "crash") setTimeout(() => { console.error("boom: " + ${JSON.stringify(TOKEN_IN_OUTPUT)} + " " + process.env.HQ_TOKEN); throw new Error("the refactor was half finished"); }, 300);
    });
  }
} else {
  record("lives.jsonl", { pid: process.pid, at: Date.now(), reason: process.env.HQ_RESTART_REASON ?? null, safe: process.env.HQ_SAFE_MODE ?? null });
  process.on("message", (m) => m.type !== "ping" && record("heard.jsonl", m));
  let last = "";
  setInterval(() => {
    const b = fs.existsSync(file("busy")) ? fs.readFileSync(file("busy"), "utf8").trim() : "";
    if (b === last) return;
    last = b;
    process.send({ type: "busy", busy: !!b && b !== "garth-idle", garth: b === "garth" });
  }, 50);
  process.send({ type: "ready" });
}
`;

let n = 0;
function supervised(env: NodeJS.ProcessEnv = {}, opts: { flag?: boolean; initialMode?: string; typecheck?: string; extraArgs?: string[] } = {}) {
  const root = path.join(dir, `s${++n}`);
  const watched = path.join(root, "src");
  fs.mkdirSync(watched, { recursive: true });
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "mode"), opts.initialMode ?? "good"); // outside the watched dir: writing it doesn't count as a change by itself
  const entry = path.join(root, "stub.mjs");
  fs.writeFileSync(entry, STUB(root));
  const c = spawn(
    process.execPath,
    [path.join(repoRoot, "scripts/supervise.mjs"), "--name", "test", "--entry", entry, "--root", root, "--watch", watched, ...(opts.flag === false ? [] : ["--boot-check"]), ...(opts.typecheck ? ["--typecheck", opts.typecheck] : []), ...(opts.extraArgs ?? [])],
    { cwd: path.join(repoRoot, "apps/hq"), env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: os.tmpdir(), HQ_NO_DOTENV: "1", SUPERVISE_BOOT_CHECK_MS: "500", SUPERVISE_TYPECHECK_SETTLE_MS: "200", ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const kill = () => {
    try {
      process.kill(-c.pid!, "SIGKILL");
    } catch {}
    for (const check of jsonl(path.join(root, "checks.jsonl"))) {
      try {
        process.kill(-check.pid, "SIGKILL");
      } catch {}
    }
    for (const d of leftBehind(c.pid!)) fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
  };
  stops.push(kill);
  let out = "";
  c.stdout!.on("data", (d) => (out += d));
  c.stderr!.on("data", (d) => (out += d));
  let edits = 0;
  return {
    c,
    kill,
    root,
    logs: () => out,
    setMode: (m: string) => fs.writeFileSync(path.join(root, "mode"), m),
    setBusy: (b: string) => fs.writeFileSync(path.join(root, "busy"), b),
    edit: () => fs.writeFileSync(path.join(watched, "f.ts"), String(++edits)),
    lives: () => jsonl(path.join(root, "lives.jsonl")),
    checks: () => jsonl(path.join(root, "checks.jsonl")),
    heard: () => jsonl(path.join(root, "heard.jsonl")),
    requests: () => jsonl(path.join(root, "requests.jsonl")),
    crashLog: () => (fs.existsSync(path.join(root, "data/crash-test.log")) ? fs.readFileSync(path.join(root, "data/crash-test.log"), "utf8") : ""),
    temps: () => leftBehind(c.pid!),
  };
}

function jsonl(file: string): Array<Record<string, any>> {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

/** A supervisor's boot check temp dirs still in place. */
const leftBehind = (supervisorPid: number) => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`hq-boot-check-${supervisorPid}-`));

/** A supervisor up, past macOS's late events for the files it was started on. */
async function up(s: ReturnType<typeof supervised>) {
  await waitFor("the child to start", () => s.lives().length === 1, { logs: s.logs });
  await sleep(500);
}

const passes = (s: ReturnType<typeof supervised>) => [...s.logs().matchAll(/boot check passed/g)].length;
const fails = (s: ReturnType<typeof supervised>) => [...s.logs().matchAll(/boot check failed;/g)].length;

test("code that typechecks but throws after ready is rejected: the running child stays up, and is told once", async () => {
  const s = supervised({ SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "3600000" }, { typecheck: "exit 0" });
  await up(s);
  s.setMode("crash");
  s.edit();
  await waitFor("the rejection", () => fails(s) === 1, { timeout: 20_000, logs: s.logs });
  const live = s.lives()[0].pid;

  // the child hears of it, with the reason, the crash output and where the log is, and credentials gone from all of it
  const told = await waitFor("the child to be told", () => s.heard().find((m) => m.type === "boot_check_failed"), { logs: s.logs });
  assert.equal(told.notify, true);
  assert.equal(told.byGarth, false);
  assert.match(told.reason, /exited \(1\) \d+ s after reporting ready/);
  assert.match(told.output, /half finished/);
  assert.ok(told.crashLog.endsWith("crash-test.log"));
  const secret = s.checks()[0].env.HQ_TOKEN as string;
  assert.ok(secret.length >= 32);
  for (const text of [told.output, s.crashLog(), s.logs()]) {
    assert.ok(!text.includes(secret), "the throwaway's token was not scrubbed");
    assert.ok(!text.includes(TOKEN_IN_OUTPUT), "a token-shaped value was not scrubbed");
  }
  assert.match(s.crashLog(), /boot check rejected a code change \(code changed\): exited/);
  assert.match(s.crashLog(), /half finished/);

  // a second bad edit: checked again, not told again, and nothing requeued in between
  await sleep(800);
  assert.equal(s.checks().length, 1, "tried again without a code change");
  s.edit();
  await waitFor("the second rejection", () => fails(s) === 2, { timeout: 20_000, logs: s.logs });
  await sleep(200);
  assert.equal(s.heard().filter((m) => m.type === "boot_check_failed").length, 1, "told twice");

  // the running child is untouched: same process, never drained, and the throwaway's crashes counted for nothing
  assert.equal(s.lives().length, 1);
  assert.ok(isAlive(live));
  assert.ok(!s.heard().some((m) => m.type === "prepare_restart"));
  assert.ok(!s.logs().includes("STOPPED"), "the throwaway counted toward the crash cap");
  assert.ok(!/\(crash \d+\)/.test(s.crashLog()));
  assert.deepEqual(s.temps(), []);
  for (const c of s.checks()) assert.ok(!isAlive(c.pid));
  assert.ok(s.logs().indexOf("typechecking") < s.logs().indexOf("boot check: trying"), "checked before the typecheck");
  s.kill();
});

test("a rejected change from G.A.R.T.H. is passed to it every time; the notification stays limited", async () => {
  const s = supervised();
  await up(s);
  s.setMode("crash");
  s.setBusy("garth");
  await sleep(200);
  s.edit();
  await sleep(600);
  s.setBusy("garth-idle");
  await waitFor("the rejection", () => fails(s) === 1, { timeout: 20_000, logs: s.logs });
  s.setBusy("garth");
  await sleep(200);
  s.edit();
  await sleep(600);
  s.setBusy("garth-idle");
  await waitFor("the second rejection", () => fails(s) === 2, { timeout: 20_000, logs: s.logs });
  await waitFor("both messages", () => s.heard().filter((m) => m.type === "boot_check_failed").length === 2, { logs: s.logs });
  const told = s.heard().filter((m) => m.type === "boot_check_failed");
  assert.deepEqual(told.map((m) => [m.byGarth, m.notify]), [[true, true], [true, false]]);
  s.kill();
});

test("good code passes, and only then is the running child drained and restarted", async () => {
  const s = supervised({}, { typecheck: "exit 0" });
  await up(s);
  s.edit();
  await waitFor("the restart", () => s.lives().length === 2, { timeout: 20_000, logs: s.logs });
  assert.equal(s.checks().length, 1);
  assert.ok(s.logs().indexOf("boot check passed") < s.logs().indexOf("restarting (code changed)"), s.logs());
  assert.equal(s.lives()[1].reason, "code changed");
  assert.ok(!isAlive(s.lives()[0].pid));
  assert.ok(s.lives()[1].at - s.checks()[0].at >= 500, "it didn't stay up for SUPERVISE_BOOT_CHECK_MS");
  // it asked with the throwaway's own token
  assert.deepEqual(s.requests(), [{ url: "/api/state", auth: true }]);
  assert.deepEqual(s.temps(), []);
  assert.ok(!s.crashLog().includes("boot check"));
  // a later bad change is still caught, and leaves the new process alone
  s.setMode("crash");
  s.edit();
  await waitFor("the rejection", () => fails(s) === 1, { timeout: 20_000, logs: s.logs });
  assert.equal(s.lives().length, 2);
  assert.ok(isAlive(s.lives()[1].pid));
  s.kill();
});

test("a code change mid-check aborts it, and the check starts over after the settle delay, one at a time", async () => {
  const s = supervised({ SUPERVISE_BOOT_CHECK_MS: "3000", SUPERVISE_TYPECHECK_SETTLE_MS: "1500" });
  await up(s);
  s.edit();
  await waitFor("the first check", () => s.checks().length === 1, { timeout: 20_000, logs: s.logs });
  const first = s.checks()[0];
  await sleep(300);
  const editedAt = Date.now();
  s.edit();
  await waitFor("the abort", () => s.logs().includes("boot check aborted"), { timeout: 10_000, logs: s.logs });
  assert.match(s.logs(), /the code changed during the check/);
  assert.ok(!isAlive(first.pid), "the first check is still running");
  assert.equal(s.lives().length, 1, "restarted on the aborted check");

  await waitFor("the restart", () => s.lives().length === 2, { timeout: 20_000, logs: s.logs });
  assert.equal(s.checks().length, 2);
  assert.ok(s.checks()[1].at - editedAt >= 1500, `started over ${s.checks()[1].at - editedAt} ms after the edit`);
  assert.equal(passes(s), 1);
  assert.equal(s.heard().filter((m) => m.type === "boot_check_failed").length, 0, "an aborted check isn't a failure");
  assert.deepEqual(s.temps(), []);
  s.kill();
});

test("HQ turning busy during a check: it finishes, then waits, and the restart needs no second check", async () => {
  const s = supervised({ SUPERVISE_BOOT_CHECK_MS: "1500" });
  await up(s);
  s.edit();
  await waitFor("the check", () => s.checks().length === 1, { timeout: 20_000, logs: s.logs });
  s.setBusy("task");
  await waitFor("the check to pass", () => passes(s) === 1, { timeout: 10_000, logs: s.logs });
  await waitFor("the deferral", () => s.logs().includes("became busy during the boot check"), { logs: s.logs });
  await sleep(800);
  assert.equal(s.lives().length, 1, "restarted a busy child");
  s.setBusy("");
  await waitFor("the restart", () => s.lives().length === 2, { timeout: 10_000, logs: s.logs });
  assert.equal(s.checks().length, 1, "the same code was checked twice");
  s.kill();
});

test("a boot that never reports ready, and one that stops answering, are rejected and killed", async () => {
  for (const [mode, why] of [["never-ready", /didn't report ready within/], ["deaf", /didn't answer GET \/api\/state/]] as const) {
    const s = supervised({ SUPERVISE_BOOT_CHECK_READY_MS: "1500" });
    await up(s);
    s.setMode(mode);
    s.edit();
    await waitFor("the rejection", () => fails(s) === 1, { timeout: 30_000, logs: s.logs });
    assert.match(s.logs(), why);
    assert.ok(!isAlive(s.checks()[0].pid), "the throwaway survived");
    assert.equal(s.lives().length, 1);
    assert.deepEqual(s.temps(), []);
    s.kill();
  }
});

test("no gate without the flag or with SUPERVISE_BOOT_CHECK=0, and none on the crash path", async () => {
  for (const s of [supervised({}, { flag: false, initialMode: "crash" }), supervised({ SUPERVISE_BOOT_CHECK: "0" }, { initialMode: "crash" })]) {
    await up(s);
    s.edit();
    await waitFor("the restart", () => s.lives().length === 2, { timeout: 15_000, logs: s.logs });
    assert.equal(s.checks().length, 0);
    s.kill();
  }
  // the process is gone, so there is nothing to protect: back off and restart, as ever
  const s = supervised({ SUPERVISE_MAX_CRASHES: "50" }, { initialMode: "crash" });
  await up(s);
  process.kill(s.lives()[0].pid, "SIGKILL");
  await waitFor("the crash restart", () => s.lives().length === 2, { timeout: 15_000, logs: s.logs });
  assert.equal(s.checks().length, 0);
  assert.match(s.logs(), /restarting in 1000ms/);
  s.kill();
});

test("the running child dying mid-check ends the check; the crash path takes over", async () => {
  const s = supervised({ SUPERVISE_BOOT_CHECK_MS: "60000", SUPERVISE_MAX_CRASHES: "50" });
  await up(s);
  s.edit();
  const check = await waitFor("the check", () => s.checks()[0], { timeout: 20_000, logs: s.logs });
  await sleep(300);
  process.kill(s.lives()[0].pid, "SIGKILL");
  await waitFor("the abort", () => s.logs().includes("the running process exited"), { logs: s.logs });
  await waitFor("the throwaway to go", () => !isAlive(check.pid), { logs: s.logs });
  await waitFor("the new process", () => s.lives().length >= 2, { timeout: 15_000, logs: s.logs });
  s.kill();
});

test("in safe mode the throwaway boots in safe mode, as the restart would", async () => {
  const s = supervised({ SUPERVISE_RETRY_MS: "300", SUPERVISE_MAX_CRASHES: "1", SUPERVISE_STABLE_MS: "600000" });
  await up(s);
  process.kill(s.lives()[0].pid, "SIGKILL");
  await waitFor("the safe boot", () => s.lives().length === 2 && s.lives()[1].safe === "1", { timeout: 15_000, logs: s.logs });
  await sleep(300);
  s.edit();
  await waitFor("the check", () => s.checks()[0], { timeout: 20_000, logs: s.logs });
  assert.equal(s.checks()[0].env.HQ_SAFE_MODE, "1");
  s.kill();
});

test("stopping the supervisor mid-check takes the throwaway and its temp dir with it; a dead supervisor's dir is swept", async () => {
  const s = supervised({ SUPERVISE_BOOT_CHECK_MS: "60000" });
  await up(s);
  s.edit();
  const check = await waitFor("the check", () => s.checks()[0], { timeout: 20_000, logs: s.logs });
  assert.equal(s.temps().length, 1);
  s.c.kill("SIGTERM");
  await new Promise((r) => s.c.once("exit", r));
  await waitFor("the throwaway to go", () => !isAlive(check.pid), { timeout: 5000 });
  assert.deepEqual(s.temps(), []);

  // pid 2**31-2 can't be running; a directory of a live process (this one) must stay
  const stale = fs.mkdtempSync(path.join(os.tmpdir(), `hq-boot-check-${2 ** 31 - 2}-`));
  const live = fs.mkdtempSync(path.join(os.tmpdir(), `hq-boot-check-${process.pid}-`));
  try {
    const next = supervised();
    await up(next);
    assert.ok(!fs.existsSync(stale), "a dead supervisor's temp dir wasn't removed");
    assert.ok(fs.existsSync(live), "a live supervisor's temp dir was removed");
    next.kill();
  } finally {
    fs.rmSync(stale, { recursive: true, force: true });
    fs.rmSync(live, { recursive: true, force: true });
  }
});

// ── a real HQ ──

function sandbox() {
  const s = new Sandbox();
  sandboxes.push(s);
  return s;
}

/** What a phone's push service would see: every request it gets. */
async function fakePushService() {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.statusCode = 201;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(() => server.close());
  return { hits, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/push` };
}

test("real HQ as the throwaway: cut off from everything, it replays a copy of the live state, and the live file doesn't change", async () => {
  const s = sandbox();
  const phone = await fakePushService();
  const liveFile = path.join(s.dataDir, "hq.json");
  const now = Date.now();
  const liveState = {
    tasks: [{ id: "t_live", title: "running elsewhere", instruction: "x", outpostId: "remote-1", harness: "shell", status: "running", createdAt: now, updatedAt: now, events: [], createdBy: "operator", channelId: "general" }],
    notifications: [],
    channels: [{ id: "general", name: "General", createdAt: now, updatedAt: now, transcript: [], sessionId: "real-session-id" }],
    lastTurnChannel: "general",
    schedules: [{ id: "sch_overdue", channelId: "general", note: "overdue note", createdAt: now - 7_200_000, at: now - 3_600_000, nextAt: now - 3_600_000 }],
    pendingTurns: { general: [{ text: "queued for replay", cause: { operator: false }, ts: now }] },
    outposts: [{ id: "remote-1", name: "remote", hostname: "remote", platform: "linux", home: "/home/x", harnesses: [], lastSeen: now, embedded: false }],
    settings: { startupChannel: "last", voiceOn: true, pushEnabled: true, pushLevels: ["info", "success", "warn", "error", "decision", "reminder"] },
    push: {
      vapid: { publicKey: "real-public-key", privateKey: "real-private-key" },
      subscriptions: [{ endpoint: phone.url, keys: { p256dh: "real-p256dh", auth: "real-auth" }, deviceLabel: "the phone", createdAt: now }],
    },
    spotifyRefresh: "a-future-field-holding-a-credential",
  };
  fs.writeFileSync(liveFile, JSON.stringify(liveState));
  const before = fs.readFileSync(liveFile);
  const statBefore = fs.statSync(liveFile);

  // the running child is a stub, which never writes: anything that touches the file would be the throwaway
  const evidence = path.join(s.root, "evidence");
  fs.mkdirSync(evidence);
  const entry = path.join(s.root, "entry.mjs");
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
import { execFileSync } from "node:child_process";
if (process.env.HQ_BOOT_CHECK === "1") {
  const save = (n, v) => fs.writeFileSync(${JSON.stringify(evidence)} + "/" + n, v);
  const data = process.env.HQ_DATA_DIR;
  save("env.json", JSON.stringify(process.env));
  save("first.json", fs.readFileSync(data + "/hq.json"));
  save("modes.json", JSON.stringify({ root: fs.statSync(data + "/..").mode & 0o777, secrets: fs.statSync(process.env.HQ_SECRETS_DIR).mode & 0o777, file: fs.statSync(data + "/hq.json").mode & 0o777 }));
  save("which.json", JSON.stringify(["claude", "codex", "signal-cli"].map((b) => execFileSync("which", [b], { encoding: "utf8" }).trim())));
  setInterval(() => fs.existsSync(data + "/hq.json") && save("latest.json", fs.readFileSync(data + "/hq.json")), 200);
  await import(${JSON.stringify(path.join(repoRoot, "apps/hq/src/index.ts"))});
} else {
  process.on("message", (m) => m.type !== "ping" && fs.appendFileSync(${JSON.stringify(path.join(evidence, "heard.jsonl"))}, JSON.stringify(m) + "\\n"));
  fs.appendFileSync(${JSON.stringify(path.join(evidence, "lives.jsonl"))}, process.pid + "\\n");
  (await import("node:http")).createServer((q, r) => r.end("{}")).listen(Number(process.env.HQ_PORT), process.env.HQ_HOST, () => process.send({ type: "ready" }));
}
`,
  );
  const lives = () => (fs.existsSync(path.join(evidence, "lives.jsonl")) ? fs.readFileSync(path.join(evidence, "lives.jsonl"), "utf8").trim().split("\n").length : 0);
  // seven seconds is past the scheduler's first tick; the live stub answers the helper's readiness request
  const sup = await s.startSupervisedHq({ SUPERVISE_BOOT_CHECK_MS: "7000" }, { entry, bootCheck: true });
  await sleep(500);
  fs.writeFileSync(path.join(s.root, "watched", "fix.ts"), "1");
  await waitFor("the check to end", () => /boot check (passed|failed)/.test(sup.logs()), { timeout: 90_000, logs: sup.logs });
  assert.match(sup.logs(), /boot check passed/, sup.logs());

  // the live file: not a byte, not a write, not replaced
  assert.ok(before.equals(fs.readFileSync(liveFile)), "the live hq.json changed");
  const statAfter = fs.statSync(liveFile);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
  assert.equal(statAfter.ino, statBefore.ino);
  assert.ok(!fs.existsSync(`${liveFile}.bak`), "a backup appeared next to the live file");
  assert.ok(!fs.existsSync(`${liveFile}.tmp`));

  // what it started with: the live state minus everything that reaches the outside
  const first = JSON.parse(fs.readFileSync(path.join(evidence, "first.json"), "utf8"));
  assert.deepEqual(first.push, { subscriptions: [] });
  assert.equal(first.settings.pushEnabled, false);
  assert.equal(first.spotifyRefresh, undefined);
  assert.ok(!JSON.stringify(first).includes("real-private-key") && !JSON.stringify(first).includes("real-p256dh") && !JSON.stringify(first).includes(phone.url));
  assert.equal(first.pendingTurns.general[0].text, "queued for replay");
  assert.equal(first.tasks[0].status, "running");

  // the state-dependent part really ran there: the queue was replayed and the overdue schedule fired, on the stub brain
  const latest = JSON.parse(fs.readFileSync(path.join(evidence, "latest.json"), "utf8"));
  const said = latest.channels[0].transcript.map((m: { text: string }) => m.text);
  assert.ok(said.includes("boot check stub reply"), `the stub brain never answered: ${JSON.stringify(said)}`);
  assert.deepEqual(latest.pendingTurns, {}, "the queue wasn't replayed");
  assert.ok(!latest.schedules.some((x: { id: string }) => x.id === "sch_overdue"), "the overdue schedule didn't fire");
  assert.equal(latest.tasks[0].status, "reconnecting");
  assert.equal(latest.outposts[0].id, "remote-1");

  // the environment, built from nothing: exactly these names, and each pointing away from anything real
  const env = JSON.parse(fs.readFileSync(path.join(evidence, "env.json"), "utf8")) as Record<string, string>;
  const allowed = ["PATH", "HOME", "TMPDIR", "LANG", "HQ_BOOT_CHECK", "HQ_NO_DOTENV", "HQ_PORT", "HQ_HOST", "HQ_TOKEN", "HQ_DATA_DIR", "HQ_SECRETS_DIR", "HQ_EMBED_OUTPOST", "HQ_DEV_UI_PORT", "OUTPOST_ID_FILE", "GARTH_BRAIN", "GARTH_CLAUDE_BIN", "GARTH_CODEX_BIN", "GARTH_ANTIGRAVITY_HOME", "GARTH_TTS", "GARTH_STT", "SIGNAL_CLI_BIN", "__CF_USER_TEXT_ENCODING", "VIPSHOME"];
  assert.deepEqual(Object.keys(env).filter((k) => !allowed.includes(k)), [], "the environment has more than it should");
  const tmp = path.dirname(env.HQ_DATA_DIR);
  assert.match(path.basename(tmp), /^hq-boot-check-\d+-/);
  for (const k of ["HOME", "HQ_SECRETS_DIR", "OUTPOST_ID_FILE", "GARTH_CLAUDE_BIN", "GARTH_CODEX_BIN", "GARTH_ANTIGRAVITY_HOME", "SIGNAL_CLI_BIN"]) assert.ok(env[k].startsWith(tmp + path.sep), `${k} is outside the temp dir`);
  assert.equal(env.PATH, `${path.join(tmp, "bin")}:/usr/bin:/bin`);
  assert.notEqual(env.HQ_PORT, "4800");
  assert.notEqual(env.HQ_PORT, String(s.port));
  assert.equal(env.HQ_HOST, "127.0.0.1");
  assert.equal(env.HQ_EMBED_OUTPOST, "0");
  assert.notEqual(env.HQ_TOKEN, s.token);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(evidence, "which.json"), "utf8")), ["claude", "codex", "signal-cli"].map((b) => path.join(tmp, "bin", b)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(evidence, "modes.json"), "utf8")), { root: 0o700, secrets: 0o700, file: 0o600 });

  // gone afterwards, and nothing reached the phone
  assert.ok(!fs.existsSync(tmp), "the temp dir is still there");
  assert.deepEqual(phone.hits, []);
  await waitFor("the restart", () => lives() === 2, { timeout: 15_000, logs: sup.logs });
  for (const d of realDaemons) assert.notEqual(guard.daemonVerdict(d), "killed", `real signal-cli daemon ${d.pid} was killed`);
  await s.stop(sup);
});

test("real HQ under the real supervisor: a crash after ready is refused, the operator told once, and the fix goes through", async () => {
  const s = sandbox();
  const marker = path.join(s.root, "bad-code");
  const entry = path.join(s.root, "entry.mjs");
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
await import(${JSON.stringify(path.join(repoRoot, "apps/hq/src/index.ts"))});
if (fs.existsSync(${JSON.stringify(marker)})) setTimeout(() => { throw new Error("half finished refactor"); }, 1000);
`,
  );
  const sup = await s.startSupervisedHq({ SUPERVISE_BOOT_CHECK_MS: "3000", SUPERVISE_TYPECHECK_SETTLE_MS: "300", SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "3600000" }, { entry, bootCheck: true });
  await sleep(500);
  const startedAt = (await s.state()).hq.startedAt;
  const errors = async () => (await s.state()).notifications.filter((x: { title: string }) => x.title.includes("trial boot"));

  fs.writeFileSync(marker, "");
  fs.writeFileSync(path.join(s.root, "watched", "bad.ts"), "1");
  const n = await waitFor("the notification", async () => (await errors())[0], { timeout: 60_000, logs: sup.logs });
  assert.equal(n.level, "error");
  assert.match(n.body, /still running the previous code/);
  assert.match(n.body, /crash-hq\.log/);
  assert.match(fs.readFileSync(path.join(s.dataDir, "crash-hq.log"), "utf8"), /boot check rejected[\s\S]*half finished refactor/);
  assert.equal((await s.state()).hq.startedAt, startedAt, "the running HQ was replaced");

  // told once, however often it fails; still the same process, answering
  fs.writeFileSync(path.join(s.root, "watched", "bad.ts"), "2");
  await waitFor("the second rejection", () => [...sup.logs().matchAll(/boot check failed;/g)].length === 2, { timeout: 60_000, logs: sup.logs });
  await sleep(300);
  assert.equal((await errors()).length, 1);
  assert.equal((await s.state()).hq.startedAt, startedAt);
  assert.ok(!sup.logs().includes("STOPPED"));

  // the fix
  fs.rmSync(marker);
  fs.writeFileSync(path.join(s.root, "watched", "bad.ts"), "3");
  await waitFor("the restart onto the fix", async () => (await s.state()).hq.startedAt !== startedAt, { timeout: 60_000, logs: sup.logs });
  assert.match(sup.logs(), /boot check passed/);
  assert.deepEqual(leftBehind(sup.pid), []);
  await s.stop(sup);
});

test("HQ_BOOT_CHECK=1 is a second lock: no push, no Signal and no outposts, even if the state and secrets had them", async () => {
  const s = sandbox();
  const now = Date.now();
  s.linkFakeSignalAccount();
  // nothing listens there: without the lock the attempt shows in HQ's log as "[push] the phone (...)"
  fs.writeFileSync(path.join(s.dataDir, "hq.json"), JSON.stringify({ tasks: [], notifications: [], push: { subscriptions: [{ endpoint: "https://127.0.0.1:9/never", keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" }, deviceLabel: "the phone", createdAt: now }] } }));
  const hq = await s.startHq({ HQ_BOOT_CHECK: "1" });

  await s.api("/api/push/test", { json: {} });
  await sleep(1500);
  assert.ok(!hq.logs().includes("[push] the phone"), `a push was attempted:\n${hq.logs()}`);
  assert.deepEqual(s.signalStarts(), [], "signal-cli was started");

  const upgrade = await new Promise<number>((resolve, reject) => {
    http
      .get(s.url("/ws/outpost"), { headers: { connection: "Upgrade", upgrade: "websocket", authorization: `Bearer ${s.token}`, "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } }, (r) => resolve(r.statusCode ?? 0))
      .on("upgrade", () => resolve(101))
      .on("error", reject);
  });
  assert.equal(upgrade, 403);
  await s.stop(hq);
});

test("the same HQ without the lock does attempt both: the test above tests something", async () => {
  const s = sandbox();
  const now = Date.now();
  s.linkFakeSignalAccount(); // the stub daemon, and a push to a closed port on this machine: nothing leaves it
  fs.writeFileSync(path.join(s.dataDir, "hq.json"), JSON.stringify({ tasks: [], notifications: [], push: { subscriptions: [{ endpoint: "https://127.0.0.1:9/never", keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" }, deviceLabel: "the phone", createdAt: now }] } }));
  const hq = await s.startHq();
  await s.api("/api/push/test", { json: {} });
  await waitFor("the push attempt", () => hq.logs().includes("[push] the phone"), { logs: hq.logs });
  await waitFor("the stub daemon", () => s.signalStarts().length === 1, { logs: hq.logs });
  await s.stop(hq);
});

test("a real scripts/boot-check-brain.mjs finishes a turn and closes when HQ does", async () => {
  const brain = spawn(process.execPath, [path.join(repoRoot, "scripts/boot-check-brain.mjs"), "-p", "--input-format", "stream-json"], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  brain.stdout.on("data", (d) => (out += d));
  brain.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }) + "\n");
  await waitFor("the result", () => out.includes('"type":"result"'));
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type), ["system", "assistant", "result"]);
  assert.equal(lines[2].is_error, false);
  brain.stdin.end();
  await new Promise((r) => brain.once("exit", r));
  assert.equal(brain.exitCode, 0);
});

test("HQ's supervisor has the flag and an outpost's doesn't; the local outpost has its own, which only it obeys", () => {
  const dev = (pkg: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, pkg, "package.json"), "utf8")).scripts.dev as string;
  assert.ok(dev("apps/hq").includes("--boot-check"));
  assert.ok(!dev("apps/outpost").includes("--boot-check"));
  assert.ok(dev("apps/outpost").includes("--local-boot-check"));
  assert.ok(dev("apps/outpost").includes("--local-typecheck"));
});

test("the local outpost's gates: a bad edit never replaces it, and the throwaway reaches nothing real", async () => {
  const s = supervised({ OUTPOST_LOCAL: "1", SUPERVISE_MAX_CRASHES: "1", SUPERVISE_RETRY_MS: "3600000" }, { flag: false, extraArgs: ["--local-boot-check", "--local-typecheck", "echo typechecked"] });
  await up(s);

  // ready and stays up, serving nothing: enough for an outpost, where HQ's check would call it deaf
  s.setMode("deaf");
  s.edit();
  await waitFor("the restart", () => s.lives().length === 2, { timeout: 20_000, logs: s.logs });
  const env = s.checks()[0].env as Record<string, string>;
  assert.match(env.HQ_URL, /^ws:\/\/127\.0\.0\.1:\d+\/ws\/outpost$/);
  assert.ok(!env.HQ_URL.includes(":4800/"));
  assert.ok(env.HOME.includes("hq-boot-check-"), "a temp $HOME, so no real agent records");
  assert.ok(env.OUTPOST_ID_FILE.includes("hq-boot-check-"));
  assert.equal(env.OUTPOST_LOCAL, undefined, "not hq-local");
  assert.ok(s.logs().includes("typechecking: echo typechecked"));
  assert.ok(!fs.readdirSync(path.join(s.root, "data")).includes("hq.json"));

  // a crash on boot stays with the throwaway
  const live = s.lives()[1].pid;
  s.setMode("crash");
  s.edit();
  await waitFor("the rejection", () => fails(s) === 1, { timeout: 20_000, logs: s.logs });
  assert.equal(s.lives().length, 2);
  assert.ok(isAlive(live));
  s.kill();
});

test("a remote outpost ignores the local gates", async () => {
  const s = supervised({ SUPERVISE_MAX_CRASHES: "5" }, { flag: false, extraArgs: ["--local-boot-check", "--local-typecheck", "exit 1"] });
  await up(s);
  s.edit();
  await waitFor("the restart", () => s.lives().length === 2, { timeout: 20_000, logs: s.logs });
  assert.equal(s.checks().length, 0);
  assert.ok(!s.logs().includes("typechecking"));
  s.kill();
});
