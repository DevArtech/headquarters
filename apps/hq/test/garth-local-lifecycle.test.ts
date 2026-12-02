// The Local brain's life with Strata: started cold when a channel switches to it, cleared when the last one leaves or
// Headquarters goes down, and every failure moving its channels back to Claude Code. Strata itself is a fake here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { LocalBrain, LocalBrainFailed, LocalServer, realDeps, type Harness, type LocalFailure, type ServerDeps } from "../src/garth-local.ts";
import { stopAllBrains, type ClaudeCodeOptions, type Sink } from "../src/garth-cc.ts";
import { sessionName } from "../src/local-model.ts";
import {
  CONFIG_FILE,
  MANIFEST,
  PATCH_DIR,
  RESEARCH_PORT,
  hashFile,
  loadConfig,
  modelPath,
  ownsPort,
  parseConfig,
  preparedDir,
  ramRefusal,
  resolveStrata,
  storeProcesses,
  strataDir,
  strataLaunch,
  strataStat,
  type StrataConfig,
  type StrataInstall,
} from "../src/local-model.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hq-local-life-"));
const strata = () => loadConfig(CONFIG_FILE, "strata-gyro-s").config as StrataConfig;
const sink: Sink = { delta() {}, message() {}, activity() {}, alive() {} };

// ---------- the config ----------

test("Strata with Gyro-S stays selectable, pinned, with hq-lab's tested settings, and so does Gemma (the default is the Spark)", async () => {
  const { config, name } = loadConfig(CONFIG_FILE, undefined);
  if (!process.env.GARTH_LOCAL_MODEL) assert.equal(name, "spark-qwen3.8-27b");
  const c = strata();
  assert.equal(c.kind, "strata");
  assert.equal(c.engine.commit, "9f7d977d220e9fdf2ec53cf2620cdadac1cfb24e");
  assert.equal(c.model.repo, "agentionai/Qwen3.8-Flash-Next-Gyro-GGUF");
  assert.equal(c.model.revision, "1ada08422e404aca51ab9df665f089f34c419c6b");
  assert.equal(c.model.sha256, "c6ea1b08ca312f99095b27588ba35976b53f948268e7f91e7761926aa01d9c87");
  for (const a of ["--resident-experts", "int8", "65536"]) assert.ok(c.args.includes(a), a);
  assert.deepEqual(c.args.slice(c.args.indexOf("--spec"), c.args.indexOf("--spec") + 2), ["--spec", "4"]);
  assert.ok(c.mtp, "MTP");
  assert.equal(c.server.reasoningEffort, "none");
  assert.ok(c.ramMb >= 24_000 && c.ramMb <= 30_000);
  assert.equal(loadConfig(CONFIG_FILE, "gemma-4-26b").config.kind, "llama");
  void config;
  // the patch is the one the config names, and says what it is
  for (const p of c.engine.patches) {
    const f = path.join(PATCH_DIR, p.file);
    assert.equal(await hashFile(f), p.sha256, p.file);
    assert.match(fs.readFileSync(f, "utf8"), new RegExp(`^HQ-PATCH\\(${p.file.replace(/\.patch$/, "")}\\)`));
    if (p.file === "cgroup-root.patch") assert.match(fs.readFileSync(f, "utf8"), /\+\s+if \(line == "0::\/"\) continue;/);
  }
});

test("a Strata config can't set the files, host or port, mention the research port, or speculate without an MTP head", () => {
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).configs["strata-gyro-s"];
  const bad = (patch: (c: any) => void, why: RegExp) => {
    const c = structuredClone(raw);
    patch(c);
    assert.throws(() => parseConfig(JSON.stringify(c)), why);
  };
  for (const f of ["--port", "--host", "--pack", "--mtp", "--native", "--api-key"]) bad((c) => c.args.push(f, "x"), /set by Headquarters/);
  bad((c) => c.args.push(String(RESEARCH_PORT)), /research run's port/);
  bad((c) => delete c.mtp, /MTP head/);
  bad((c) => (c.engine.commit = "main"), /pinned commit/);
  bad((c) => (c.engine.repo = "https://github.com/someone/Strata.git"), /Niko1221/);
  bad((c) => (c.engine.wheels = ["cmake>=4"]), /name==version/);
  bad((c) => (c.args = c.args.filter((a: string) => a !== "--max-context" && a !== "65536")), /context size/);
  assert.throws(() => loadConfig(CONFIG_FILE, "nope"), /no entry "nope"/);
});

const install = (root: string): StrataInstall => ({
  dir: root,
  src: path.join(root, "src"),
  python: path.join(root, "venv/bin/python"),
  exe: path.join(root, "build/strata"),
  libDirs: [path.join(root, "venv/cu13/lib")],
  gguf: path.join(root, "m.gguf"),
  pack: path.join(root, "pack"),
  tokenizer: path.join(root, "pack/tokenizer"),
  expertProfile: path.join(root, "src/data/expert-profile.bin"),
  mtpRt: path.join(root, "mtp/rt"),
});

test("a Strata start: the store's files, loopback on the port given, its key in the environment only, tied to Headquarters", () => {
  const run = tmp();
  const i = install("/store/strata/x");
  const l = strataLaunch({ ...strata(), controlVector: undefined }, i, 40555, "the-key", run); // the vector has its own test
  const argv = [l.cmd, ...l.args];
  if (fs.existsSync("/usr/bin/setpriv")) assert.deepEqual(argv.slice(0, 4), ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--"]);
  const py = argv.indexOf(i.python);
  assert.deepEqual(argv.slice(py, py + 4), [i.python, "-I", "serve/server.py", "--engine"]);
  assert.deepEqual(argv.slice(-5), ["--host", "127.0.0.1", "--port", "40555", "--offline"]);
  assert.ok(!argv.join(" ").includes("the-key"), "the key is on no command line");
  assert.equal(l.env.STRATA_API_KEY, "the-key");
  assert.equal(l.env.STRATA_UPDATE_CHECK, "0");
  assert.equal(l.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(l.cwd, i.src);
  const cfg = JSON.parse(fs.readFileSync(path.join(run, "strata-run.json"), "utf8"));
  assert.equal(cfg.exe, i.exe);
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 40555);
  assert.equal(cfg.idle_unload_s, 0);
  assert.equal(cfg.reasoning_effort, "none");
  assert.deepEqual(cfg.args.slice(0, 8), ["--pack", i.pack, "--native", i.gguf, "--ple-gguf", i.gguf, "--expert-profile", i.expertProfile]);
  assert.deepEqual(cfg.args.slice(-2), ["--mtp", i.mtpRt]);
  assert.equal((fs.statSync(path.join(run, "strata-run.json")).mode & 0o077), 0);
  assert.throws(() => strataLaunch(strata(), i, RESEARCH_PORT, "k", run), /research/);
  // up, but not in the mode asked for, is a failed start
  assert.match(l.refuse!("strata generate: something\nFileExpertSource: host memory check failed")!, /resident RAM mode.*FileExpertSource/);
  assert.equal(l.refuse!("strata generate: resident RAM mode: 19.24 GiB of experts in RAM (page-locked), 8281 in the GPU cache"), undefined);
});

test("Strata's per-request line gives the prompt, the cache and the speed", () => {
  assert.deepEqual(strataStat("strata serve: prompt 5263 tokens = 5209 reused + 54 read in 617 ms (87.6 tok/s), 10 generated in 161 ms (61.9 tok/s), drafts accepted 7 of 9, 3 checkpoints"), {
    prompt: 5263,
    reused: 5209,
    read: 54,
    generated: 10,
    ms: 161,
    tokS: 61.9,
  });
  assert.equal(strataStat("strata serve: resident RAM: 19.24 GiB of experts in RAM"), undefined);
});

test("memory: a start needs the RAM the model asks for, and an unreadable reading is a refusal", () => {
  assert.match(ramRefusal(25_600, 4_405)!, /4\.3 GB of memory is free.*25\.0 GB/);
  assert.match(ramRefusal(25_600, NaN)!, /can't read/);
  assert.equal(ramRefusal(25_600, 28_000), undefined);
});

test("the Strata store: used when the manifest has the build and the pack, refused when the patches or the model differ", () => {
  const store = tmp();
  fs.chmodSync(store, 0o700);
  const c = { ...strata(), model: { ...strata().model, size: 4 } };
  const dir = strataDir(store, c);
  const pdir = preparedDir(store, c);
  for (const d of ["models", "strata", "prepared"]) fs.mkdirSync(path.join(store, d), { mode: 0o700 });
  for (const d of [path.join(dir, "build"), path.join(dir, "venv/bin"), path.join(pdir, "pack")]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(pdir, 0o700);
  fs.writeFileSync(path.join(dir, "build/strata"), "", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "venv/bin/python"), "", { mode: 0o755 });
  fs.writeFileSync(modelPath(store, c.model.sha256), "abcd", { mode: 0o400 });
  const build = { dir, repo: c.engine.repo, commit: c.engine.commit, ggml: c.engine.ggml, patches: c.engine.patches.map((p) => ({ ...p, about: "" })), cudaArch: c.engine.cudaArch, wheels: [], python: path.join(dir, "venv/bin/python"), exe: path.join(dir, "build/strata"), exeSha256: "", srcTree: "", builtAt: "" };
  fs.writeFileSync(
    MANIFEST(store),
    JSON.stringify({
      files: { [c.model.sha256]: { source: "test", sha256: c.model.sha256, size: 4, verifiedAt: "", local: modelPath(store, c.model.sha256) } },
      engines: {},
      strata: { [dir]: build },
      prepared: { [pdir]: { dir: pdir, model: c.model.sha256, strataCommit: c.engine.commit, mtp: c.mtp, packTree: "", steps: [], preparedAt: "" } },
    }),
  );
  const i = resolveStrata(c, store);
  assert.equal(i.exe, path.join(dir, "build/strata"));
  assert.equal(i.mtpRt, path.join(pdir, "mtp", "rt"));
  assert.ok(i.libDirs[0].endsWith(path.join("nvidia", "cu13", "lib")));
  // another patch set is another build, not this one
  assert.throws(() => resolveStrata({ ...c, engine: { ...c.engine, patches: [] } }, store), /hasn't been built/);
  assert.throws(() => resolveStrata({ ...c, model: { ...c.model, sha256: "0".repeat(64) } }, store), /hasn't been verified|hasn't been prepared/);
  fs.chmodSync(path.join(dir, "build/strata"), 0o777);
  assert.throws(() => resolveStrata(c, store), /written by others/);
  assert.throws(() => resolveStrata(c, path.join(store, "nope")), /isn't installed/);
});

// ---------- the server, with a fake Strata ----------

class FakeProc extends EventEmitter {
  static next = 7000;
  pid = FakeProc.next++;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: NodeJS.Signals[] = [];
  constructor(public ignoreTerm = false) {
    super();
  }
  die(sig: NodeJS.Signals | null, code: number | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.signalCode = sig;
    this.exitCode = code;
    setImmediate(() => {
      this.emit("exit", code, sig);
      this.emit("close", code, sig);
    });
  }
}

interface Fake {
  deps: ServerDeps;
  procs: FakeProc[];
  gpu: { idle: number; serving: number; stuck: boolean };
  leftovers: { pid: number; cmd: string; stubborn?: boolean }[];
  killed: [number, NodeJS.Signals][];
  dropped: string[][];
  failures: LocalFailure[];
  log: string;
}

function fake(o: { refusal?: string; prepareThrows?: string; healthyAfter?: number; exitWhileLoading?: boolean; neverHealthy?: boolean; resident?: boolean; portOk?: boolean; ignoreTerm?: boolean } = {}): Fake & { server: LocalServer } {
  const f: Fake = { deps: undefined as unknown as ServerDeps, procs: [], gpu: { idle: 80, serving: 14_000, stuck: false }, leftovers: [], killed: [], dropped: [], failures: [], log: "" };
  const live = () => f.procs.find((p) => p.exitCode === null && p.signalCode === null);
  let polls = 0;
  f.deps = {
    loadConfig: () => ({ config: strata(), text: "v1" }),
    prepare: (_c, port) => {
      if (o.prepareThrows) throw new Error(o.prepareThrows);
      return { cmd: "strata", args: ["--port", String(port)], env: {}, key: "key-1", files: ["/store/m.gguf", "/store/pack"], log: "/store/run/strata-engine.log", refuse: (t) => (/resident RAM mode: [\d.]+ GiB/.test(t) ? undefined : "Strata didn't take its resident RAM mode") };
    },
    refusal: async () => o.refusal,
    freePort: async () => 40_000 + f.procs.length,
    spawn: () => {
      const p = new FakeProc(o.ignoreTerm);
      f.procs.push(p);
      polls = 0;
      f.log = o.resident === false ? "strata generate: loading" : "strata generate: resident RAM mode: 19.24 GiB of experts in RAM (page-locked)";
      return p as never;
    },
    healthy: async () => {
      const p = live();
      if (!p) return false;
      if (o.exitWhileLoading) {
        p.die(null, 1);
        return false;
      }
      return !o.neverHealthy && ++polls > (o.healthyAfter ?? 2);
    },
    ownsPort: () => (o.portOk === false ? { ok: false, why: "port 40000 has a listener that isn't the server Headquarters started" } : { ok: true }),
    gpuUsedMb: async () => (live() || f.gpu.stuck ? f.gpu.serving : f.gpu.idle),
    ramMb: () => 28_000,
    leftovers: () => f.leftovers.map(({ pid, cmd }) => ({ pid, cmd })),
    kill: (pid, sig) => {
      f.killed.push([pid, sig]);
      const p = f.procs.find((x) => x.pid === Math.abs(pid));
      if (p && (sig === "SIGKILL" || !p.ignoreTerm)) p.die(sig);
      const l = f.leftovers.findIndex((x) => x.pid === pid && !x.stubborn);
      if (l >= 0 && sig === "SIGKILL") f.leftovers.splice(l, 1);
    },
    dropCache: async (files) => void f.dropped.push(files),
    research: async () => "idle",
    readLog: () => ({ text: f.log, size: f.log.length }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    timing: { stopGraceMs: 40, killWaitMs: 10, clearWaitMs: 60, clearPollMs: 10, healthPollMs: 1, watchMs: 1e8, idleMs: 1e8, gpuSlackMb: 512 },
  };
  const server = new LocalServer(f.deps);
  server.onFailure = (x) => f.failures.push(x);
  return Object.assign(f, { server });
}

test("nothing runs until a channel switches to the local brain; then it starts cold, once, for every channel on it", async () => {
  const f = fake();
  assert.equal(f.procs.length, 0);
  assert.equal(f.server.running, false);
  assert.equal(await f.server.acquire("c1"), true);
  assert.equal(f.procs.length, 1);
  assert.equal(f.server.apiKey(), "key-1");
  assert.match(f.server.url(), /^http:\/\/127\.0\.0\.1:4\d{4}$/);
  // a second channel, and a turn, use the same server
  assert.equal(await f.server.acquire("c2"), true);
  await f.server.ensure("c1", sink);
  assert.equal(f.procs.length, 1);
  assert.deepEqual(f.failures, []);
});

test("it stops only when the last channel leaves, and the stop clears: group SIGTERM, page cache given back, GPU back to idle", async () => {
  const f = fake();
  await f.server.acquire("c1");
  await f.server.acquire("c2");
  const p = f.procs[0];
  assert.deepEqual(await f.server.release("c1"), { ok: true });
  assert.equal(f.server.running, true);
  const r = await f.server.release("c2");
  assert.equal(r.ok, true, r.why);
  assert.equal(f.server.running, false);
  assert.deepEqual(f.killed[0], [-p.pid, "SIGTERM"], "the whole process group, the engine with its server");
  assert.deepEqual(f.dropped, [["/store/m.gguf", "/store/pack"]]);
  assert.equal(r.usedMb, 80);
  assert.equal(r.baselineMb, 80);
  assert.deepEqual(f.failures, []);
});

test("a server that ignores SIGTERM gets SIGKILL, and leftovers from the store are killed too", async () => {
  const f = fake({ ignoreTerm: true });
  await f.server.acquire("c1");
  f.leftovers.push({ pid: 99_001, cmd: "/store/strata/x/build/strata --serve" });
  const r = await f.server.release("c1");
  assert.equal(r.ok, true, r.why);
  const pid = f.procs[0].pid;
  assert.deepEqual(f.killed.slice(0, 2), [[-pid, "SIGTERM"], [-pid, "SIGKILL"]]);
  assert.ok(f.killed.some(([p, s]) => p === 99_001 && s === "SIGKILL"));
});

test("a stop that doesn't clear the card, or leaves a process, is a stop failure for the channel that left", async () => {
  const f = fake();
  await f.server.acquire("c1");
  f.gpu.stuck = true;
  const r = await f.server.release("c1");
  assert.equal(r.ok, false);
  assert.match(r.why!, /more in use than before it started/);
  assert.equal(f.failures.length, 1);
  assert.equal(f.failures[0].phase, "stop");
  assert.equal(f.failures[0].cleared, false);
  assert.deepEqual(f.failures[0].channels, ["c1"]);
  const g = fake();
  await g.server.acquire("c1");
  g.leftovers.push({ pid: 99_002, cmd: "python serve/server.py", stubborn: true });
  const r2 = await g.server.release("c1");
  assert.equal(r2.ok, false);
  assert.match(r2.why!, /pid 99002/);
  assert.equal(g.failures[0].phase, "stop");
});

test("start failures are reported for every channel on it, and whatever was started is cleared", async () => {
  const cases: [Parameters<typeof fake>[0], RegExp][] = [
    [{ refusal: "the research run is still going and has first call on the GPU" }, /research run/],
    [{ refusal: "only 4.3 GB of memory is free and the model needs about 25.0 GB" }, /memory is free/],
    [{ prepareThrows: "Strata isn't installed: /store/strata is missing" }, /isn't installed/],
    [{ exitWhileLoading: true }, /exited while loading/],
    [{ resident: false }, /resident RAM mode/],
    [{ portOk: false }, /port wasn't its own/],
  ];
  for (const [opts, why] of cases) {
    const f = fake(opts);
    assert.equal(await f.server.acquire("c1"), false, String(why));
    await assert.rejects(f.server.ensure("c2", sink), (e: unknown) => e instanceof LocalBrainFailed && e.phase === "start" && e.retry);
    assert.equal(f.failures[0].phase, "start");
    assert.match(f.failures[0].why, why);
    assert.deepEqual(f.failures[0].channels, ["c1"]);
    assert.equal(f.server.running, false);
    for (const p of f.procs) assert.ok(p.exitCode !== null || p.signalCode !== null, `${why}: a started process was left running`);
  }
});

test("a start that doesn't load in time is a failure, and its process is stopped", async () => {
  const f = fake({ neverHealthy: true });
  f.deps.loadConfig = () => ({ config: { ...strata(), startTimeoutSec: 0.05 } as StrataConfig, text: "v1" });
  assert.equal(await f.server.acquire("c1"), false);
  assert.match(f.failures[0].why, /didn't load within/);
  assert.ok(f.procs[0].signalCode, "stopped");
});

test("leaving while it's still starting cancels the start, and that's no failure", async () => {
  const f = fake({ healthyAfter: 1_000_000 });
  const started = f.server.acquire("c1");
  await new Promise((r) => setTimeout(r, 20));
  const r = await f.server.release("c1");
  assert.equal(await started, false);
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(f.failures, []);
  assert.ok(f.procs[0].signalCode, "its process was stopped");
});

test("a server that dies by itself once up: its harnesses are cut off, it's cleared, and every channel on it fails over", async () => {
  const f = fake();
  await f.server.acquire("c1");
  await f.server.acquire("c2");
  const told: [number, string, boolean][] = [];
  f.server.onExit((g, why, crashed) => told.push([g, why, crashed]));
  f.procs[0].die(null, 139);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(told.map((t) => t[2]), [true]);
  assert.match(told[0][1], /exited by itself \(139\)/);
  assert.equal(f.failures.length, 1);
  assert.equal(f.failures[0].phase, "crash");
  assert.deepEqual(f.failures[0].channels.sort(), ["c1", "c2"]);
  assert.equal(f.failures[0].cleared, true);
});

test("Headquarters going down: the server's group and anything else from the store get SIGKILL at once", async () => {
  const f = fake();
  await f.server.acquire("c1");
  f.leftovers.push({ pid: 99_003, cmd: "/store/strata/x/build/strata" });
  f.server.killNow();
  assert.deepEqual(f.killed[0], [-f.procs[0].pid, "SIGKILL"]);
  assert.ok(f.killed.some(([p, s]) => p === 99_003 && s === "SIGKILL"));
  // and at the next boot, anything that still survived is swept
  f.leftovers.push({ pid: 99_004, cmd: "/store/strata/x/build/strata" });
  assert.deepEqual(f.server.sweep().map((l) => l.pid), [99_004]);
});

// ---------- the brain ----------

function harness(behave: (text: string) => Promise<void>): Harness & { aborted: string[] } {
  const aborted: string[] = [];
  let reject: ((e: Error) => void) | undefined;
  return {
    aborted,
    turn: (text) =>
      new Promise<void>((res, rej) => {
        reject = rej;
        behave(text).then(res, rej);
      }),
    stop() {},
    abort(reason) {
      aborted.push(reason);
      reject?.(new Error(reason));
    },
    steer: () => false,
  };
}

const opts = { cwd: "/repo", systemPrompt: "p", mcpBridge: "/b", hqApi: "http://127.0.0.1:1", hqToken: "t", channelId: "c1", onSession() {} };

test("a turn whose harness fails partway is a crash of its channel's brain, not to be run again", async () => {
  const f = fake();
  const brain = new LocalBrain(opts, f.server, harness(async () => Promise.reject(new Error("API Error: 500 the engine died"))));
  await assert.rejects(brain.turn("hi", sink), (e: unknown) => e instanceof LocalBrainFailed && e.phase === "crash" && !e.retry);
  assert.equal(f.failures.length, 1);
  assert.equal(f.failures[0].phase, "crash");
  assert.deepEqual(f.failures[0].channels, ["c1"]);
  assert.match(f.failures[0].why, /500 the engine died/);
});

test("a turn Headquarters stops (the operator, the watchdog) is not the brain's failure", async () => {
  const f = fake();
  const brain = new LocalBrain(opts, f.server, harness(() => new Promise(() => {})));
  const turn = brain.turn("hi", sink);
  await new Promise((r) => setTimeout(r, 20));
  brain.abort("the operator stopped it");
  await assert.rejects(turn, (e: unknown) => !(e instanceof LocalBrainFailed));
  assert.deepEqual(f.failures, []);
});

test("the server dying under a turn cuts its harness off, and is reported once, by the server, for every channel", async () => {
  const f = fake();
  const h = harness(() => new Promise(() => {}));
  const brain = new LocalBrain(opts, f.server, h);
  await f.server.acquire("c2");
  const turn = brain.turn("hi", sink);
  await new Promise((r) => setTimeout(r, 20));
  f.procs[0].die(null, 1);
  await assert.rejects(turn, (e: unknown) => e instanceof LocalBrainFailed && e.phase === "crash");
  await new Promise((r) => setTimeout(r, 50));
  // (the first abort is the brain's reset onto a new server start, before any turn of its own)
  assert.ok(h.aborted.some((a) => /The local model stopped: its server exited by itself/.test(a)), JSON.stringify(h.aborted));
  assert.equal(f.failures.length, 1);
  assert.deepEqual(f.failures[0].channels.sort(), ["c1", "c2"]);
});

// ---------- through G.A.R.T.H.: switching, and falling back to Claude Code ----------

const dirs: string[] = [];
const forget: (() => void)[] = [];
after(() => {
  for (const f of forget) f(); // each channel's runtime and its idle timer
  stopAllBrains(); // the stand-in Claude Code processes
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

type GarthExtra = { onBrain?: (o: ClaudeCodeOptions) => void; loadConfig?: () => { config: { id: string } } };

async function garthWithFakeStrata(o: Parameters<typeof fake>[0], behave: (text: string) => Promise<void> = async () => {}, extra: GarthExtra = {}) {
  const dir = tmp();
  dirs.push(dir);
  // a stand-in for Claude Code, the brain the channel falls back to: it answers every turn "claude-code here"
  const bin = path.join(dir, "claude");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const readline = require("node:readline");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type === "control_request") return; // an interrupt: the stub has nothing to cancel
  require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "cc-turns.txt"))}, JSON.parse(line).message.content.replace(/\\n/g, " ") + "\\n");
  const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
  say({ type: "system", subtype: "init" });
  say({ type: "assistant", message: { content: [{ type: "text", text: "claude-code here" }] } });
  say({ type: "result", subtype: "success", is_error: false, result: "claude-code here" });
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
  Object.assign(process.env, { GARTH_LOCAL: "1", GARTH_CLAUDE_BIN: bin, HQ_SECRETS_DIR: path.join(dir, "secrets"), GARTH_BRAIN: "claude-code" });
  const { World } = await import("../src/world.ts");
  const { Garth } = await import("../src/garth.ts");
  const world = new World(path.join(dir, "data"));
  const fleet = { request: async () => ({ agentId: "a" }) } as never;
  const f = fake(o);
  // no tool is called here, so no Tasks (its sweep timer would keep the test running)
  const garth = new Garth(world, fleet, {} as never, { repoRoot: dir, hqApi: "http://127.0.0.1:1", hqToken: "t", supervised: false, local: { server: f.server, harness: (ho) => (extra.onBrain?.(ho), harness(behave)), loadConfig: extra.loadConfig } });
  await garth.ready;
  const ch = world.createChannel("local test");
  forget.push(() => garth.forget(ch.id));
  const said = (role?: string) => ch.transcript.filter((m) => !role || m.role === role).map((m) => m.text);
  const ccTurns = () => (fs.existsSync(path.join(dir, "cc-turns.txt")) ? fs.readFileSync(path.join(dir, "cc-turns.txt"), "utf8") : "");
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(ok(), what);
  };
  return { world, garth, f, ch, said, ccTurns, until };
}

test("switching a channel to local starts Strata at once, and switching away stops and clears it", async () => {
  const g = await garthWithFakeStrata({}, async () => {});
  assert.equal(g.f.procs.length, 0, "nothing before the switch");
  await g.garth.setBrain(g.ch.id, "local");
  await g.until("started on the switch, before any turn", () => g.f.procs.length === 1 && g.said("system").some((t) => /local model is ready/.test(t)));
  await g.garth.setBrain(g.ch.id, "claude-code");
  await g.until("stopped once the channel left", () => g.f.procs[0].signalCode !== null && !g.f.server.running);
  assert.deepEqual(g.f.failures, []);
  assert.equal(g.world.brainOf(g.ch).kind, "claude-code");
});

test("a start that fails moves the channel back to Claude Code, says why there and in a notification, and Claude Code answers", async () => {
  const g = await garthWithFakeStrata({ refusal: "only 4.3 GB of memory is free and the model needs about 25.0 GB" });
  const before = g.world.notifications.length;
  await g.garth.setBrain(g.ch.id, "local");
  await g.until("back on Claude Code", () => g.world.brainOf(g.ch).kind === "claude-code");
  assert.ok(g.said("system").some((t) => /The local brain couldn't start: only 4\.3 GB of memory is free.*back on Claude Code/.test(t)));
  const n = g.world.notifications.slice(before);
  assert.ok(n.some((x) => x.level === "warn" && /couldn't start/.test(x.title) && /memory is free/.test(x.body ?? "")), JSON.stringify(n));
  // what the operator says next goes to Claude Code
  g.garth.handleUser(g.ch.id, "hello there");
  await g.until("Claude Code answered", () => g.said("garth").includes("claude-code here"));
});

test("a turn sent while the start fails goes to Claude Code as it was, once", async () => {
  const g = await garthWithFakeStrata({ prepareThrows: "Strata isn't installed: ~/.local/share/hq-local-model/strata is missing" });
  g.ch.brain = { kind: "local" }; // on local since before this boot: nothing has started it yet
  g.garth.handleUser(g.ch.id, "what time is it");
  await g.until("answered by Claude Code", () => g.said("garth").includes("claude-code here"));
  assert.equal(g.world.brainOf(g.ch).kind, "claude-code");
  // one turn (one line each; its recap of the conversation names the message too)
  assert.equal(g.ccTurns().split("\n").filter((l) => /what time is it/.test(l)).length, 1);
  assert.ok(g.said("system").some((t) => /couldn't start: Strata isn't installed/.test(t)));
});

test("a stop that doesn't clear: the channel goes to Claude Code, the operator is told, and Claude Code is asked to investigate", async () => {
  const g = await garthWithFakeStrata({});
  await g.garth.setBrain(g.ch.id, "local");
  await g.until("up", () => g.f.server.running);
  g.f.gpu.stuck = true;
  const before = g.world.notifications.length;
  await g.garth.setBrain(g.ch.id, "claude-code");
  await g.until("Claude Code was asked to investigate", () => /couldn't confirm it was cleared.*nvidia-smi/s.test(g.ccTurns()));
  assert.equal(g.world.brainOf(g.ch).kind, "claude-code");
  assert.ok(g.world.notifications.slice(before).some((x) => /didn't clear/.test(x.title) && /looking into/.test(x.body ?? "")));
});

test("a turn that crashes partway: back to Claude Code with a message and a notification, and it isn't run again", async () => {
  const g = await garthWithFakeStrata({}, async (text) => {
    if (/do the thing/.test(text)) throw new Error("API Error: 500 the engine died");
  });
  await g.garth.setBrain(g.ch.id, "local");
  await g.until("up", () => g.f.server.running);
  const before = g.world.notifications.length;
  g.garth.handleUser(g.ch.id, "do the thing");
  await g.until("back on Claude Code", () => g.world.brainOf(g.ch).kind === "claude-code");
  await g.until("told", () => g.said("system").some((t) => /The local brain failed: a turn failed: API Error: 500.*back on Claude Code/.test(t)));
  assert.ok(g.world.notifications.slice(before).some((x) => /local brain failed/.test(x.title)));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!/do the thing/.test(g.ccTurns()), "a turn that may have acted isn't run again");
  await g.until("and the server, with no channel left on it, is stopped", () => !g.f.server.running);
});

// ---------- the Local brain's model changing under a channel (localModelChange) ----------

/** Two Local brain configs in temp files, differing in their model id, and a loader that reads whichever is current. */
function twoModels() {
  const dir = tmp();
  dirs.push(dir);
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).configs["strata-gyro-s"];
  const file = (id: string) => {
    const f = path.join(dir, `${id}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...raw, id }));
    return f;
  };
  const files = { one: file("model-one"), two: file("model-two") };
  const at = { file: files.one };
  return { files, at, loadConfig: () => loadConfig(at.file) };
}

/** A channel on G.A.R.T.H. with the fake Strata, the brains it makes and the turns they're given recorded. */
async function garthOnModels() {
  const m = twoModels();
  const brains: ClaudeCodeOptions[] = [];
  const turns: string[] = [];
  const g = await garthWithFakeStrata({}, async (text) => void turns.push(text.replace(/\n\n\[Local time: [^\]]*\]$/, "")), { onBrain: (o) => brains.push(o), loadConfig: m.loadConfig }); // the time stamp garth.ts ends each turn with
  g.world.say(g.ch.id, "user", "which model are you?");
  g.world.say(g.ch.id, "garth", "I am model one, with 35 billion parameters.");
  return { ...g, m, brains, turns };
}

test("the Local brain's model changing: the channel's old session is dropped, and the next brain starts fresh with a recap of the earlier model's turns", async () => {
  const g = await garthOnModels();
  g.ch.brain = { kind: "local" };
  g.ch.localSession = "old-session";
  g.ch.localModel = "model-one";
  // a turn on the same model first: its brain resumes the session, with no recap
  g.garth.handleUser(g.ch.id, "first question");
  await g.until("the first turn ran", () => g.turns.some((t) => t.endsWith("first question")));
  assert.equal(g.brains.length, 1);
  assert.equal(g.brains[0].sessionId, "old-session");
  assert.equal(g.ch.localSession, "old-session");
  assert.equal(g.ch.localModel, "model-one");
  assert.ok(!g.turns.some((t) => /model changed/.test(t)), "no recap on the same model");
  // the config now names another model
  g.m.at.file = g.m.files.two;
  g.garth.handleUser(g.ch.id, "second question");
  await g.until("the second turn ran", () => g.turns.some((t) => t.endsWith("second question")));
  assert.equal(g.ch.localSession, undefined, "the old model's session is dropped");
  assert.equal(g.ch.localModel, "model-two");
  assert.equal(g.brains.length, 2, "the idle runtime on the old session was stopped and a new one made");
  assert.equal(g.brains[1].sessionId, undefined, "the new brain gets no session to resume");
  const t = g.turns.find((x) => x.endsWith("second question"))!;
  assert.match(t, /^\[context\] The Local brain's model changed: you are model-two\./);
  assert.match(t, /\[end context\]\n\nsecond question$/);
  // and only once: the turn after it has no recap
  g.garth.handleUser(g.ch.id, "third question");
  await g.until("the third turn ran", () => g.turns.some((t) => t.endsWith("third question")));
  assert.equal(g.turns.filter((x) => /model changed/.test(x)).length, 1);
  assert.equal(g.brains.length, 2);
});

test("the recap of a model change marks the earlier turns as the earlier model's, not the new one's", async () => {
  const g = await garthOnModels();
  g.ch.brain = { kind: "local" };
  g.ch.localSession = "old-session";
  g.ch.localModel = "model-one";
  g.m.at.file = g.m.files.two;
  g.garth.handleUser(g.ch.id, "and now?");
  await g.until("the turn ran", () => g.turns.some((t) => t.endsWith("and now?")));
  const t = g.turns.find((x) => x.endsWith("and now?"))!;
  assert.match(t, /written by an earlier model, so anything they say about which model "I" am was true of it, not of you/);
  assert.match(t, /\noperator: which model are you\?\n/);
  assert.match(t, /\nearlier model: I am model one, with 35 billion parameters\.\n/);
  assert.ok(!/\nyou: /.test(t), "no earlier turn is put as the new model's own");
});

test("the same model: the channel's session is kept, and there's no recap", async () => {
  const g = await garthOnModels();
  g.ch.brain = { kind: "local" };
  g.ch.localSession = "old-session";
  g.ch.localModel = "model-two";
  g.m.at.file = g.m.files.two;
  g.garth.handleUser(g.ch.id, "same model question");
  await g.until("the turn ran", () => g.turns.some((t) => t.endsWith("same model question")));
  assert.equal(g.ch.localSession, "old-session");
  assert.equal(g.ch.localModel, "model-two");
  assert.equal(g.brains[0].sessionId, "old-session");
  assert.ok(!g.turns.some((t) => /model changed/.test(t)));
});

test("a channel not on the Local brain is left alone when the Local brain's model changes", async () => {
  const g = await garthOnModels();
  assert.equal(g.world.brainOf(g.ch).kind, "claude-code");
  g.ch.localSession = "old-session";
  g.ch.localModel = "model-one";
  g.m.at.file = g.m.files.two;
  g.garth.handleUser(g.ch.id, "a Claude Code question");
  await g.until("Claude Code answered", () => g.said("garth").includes("claude-code here"));
  assert.equal(g.ch.localSession, "old-session");
  assert.equal(g.ch.localModel, "model-one");
  assert.equal(g.brains.length, 0, "no Local brain made");
  assert.ok(!/model changed/.test(g.ccTurns()), "no recap sent to Claude Code");
});

// ---------- the port check, with a Strata-shaped process ----------

test("a Strata-shaped server (a server process with its engine under it): the port is its own, and a stop leaves nothing", async () => {
  const store = tmp();
  dirs.push(store);
  const script = path.join(store, "fake-server.mjs");
  // like serve/server.py: starts its engine (a child, named from the store), writes the engine's log, then listens
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process"; import fs from "node:fs"; import http from "node:http";
const port = Number(process.argv[process.argv.indexOf("--port") + 1]); const log = process.argv[process.argv.indexOf("--log") + 1];
spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", "--pack", ${JSON.stringify(path.join(store, "prepared/p/pack"))}], { stdio: "ignore", argv0: ${JSON.stringify(path.join(store, "strata/x/build/strata"))} });
fs.writeFileSync(log, process.env.RESIDENT === "1" ? "strata generate: resident RAM mode: 19.24 GiB of experts in RAM (page-locked)\\n" : "FileExpertSource: no memory limit readable\\n");
setTimeout(() => http.createServer((q, r) => r.end("{\\"status\\":\\"ok\\"}")).listen(port, "127.0.0.1"), 300);
`,
  );
  const run = path.join(store, "run");
  const real = realDeps();
  const make = (resident: boolean) => {
    const failures: LocalFailure[] = [];
    const deps: ServerDeps = {
      ...real,
      loadConfig: () => ({ config: strata(), text: "v1" }),
      refusal: async () => undefined,
      prepare: (c, port) => {
        const l = strataLaunch(c as StrataConfig, install(store), port, "k", run);
        return { ...l, cmd: process.execPath, args: [script, "--port", String(port), "--log", l.log!], cwd: store, env: { PATH: "/usr/bin:/bin", RESIDENT: resident ? "1" : "0" }, files: [] };
      },
      gpuUsedMb: async () => 100,
      leftovers: () => storeProcesses(store),
      research: async () => "idle",
      timing: { ...real.timing, stopGraceMs: 3_000, killWaitMs: 500, clearWaitMs: 100, clearPollMs: 50, healthPollMs: 100 },
    };
    const s = new LocalServer(deps);
    s.onFailure = (x) => failures.push(x);
    return { s, failures };
  };
  const { s, failures } = make(true);
  try {
    assert.equal(await s.acquire("c1"), true, JSON.stringify(failures));
    const port = Number(new URL(s.url()).port);
    const procs = storeProcesses(store);
    assert.equal(procs.length, 2, `the server and its engine: ${JSON.stringify(procs)}`);
    const serverPid = procs.find((p) => p.cmd.includes("fake-server.mjs"))!.pid;
    assert.deepEqual(ownsPort(serverPid, port), { ok: true });
    const enginePid = procs.find((p) => p.cmd.includes("build/strata"))!.pid;
    assert.equal(ownsPort(enginePid, port).ok, false, "the engine doesn't hold the API port");
    // an install's tools name store paths too, and are no model server to sweep away
    const build = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", "-S", path.join(store, "strata/x/src"), "-B", path.join(store, "strata/x/build")], { stdio: "ignore", argv0: "cmake" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(build.exitCode === null, "the stand-in build is running");
      assert.ok(!storeProcesses(store).some((p) => p.pid === build.pid), "an install in progress isn't a leftover");
    } finally {
      build.kill("SIGKILL");
    }
  } catch (e) {
    s.killNow(); // a failure here mustn't leave the stand-in running and the test file waiting on it
    throw e;
  }
  const r = await s.release("c1");
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(storeProcesses(store), [], "nothing from the store is left, the engine included");
  // the same server, up but not in resident RAM mode: a failed start, cleared just the same
  const b = make(false);
  assert.equal(await b.s.acquire("c1"), false);
  assert.match(b.failures[0].why, /resident RAM mode.*FileExpertSource/);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(storeProcesses(store), []);
});

test("a squatter on the port is caught even beside a real server process", async () => {
  // the server holds its socket; a different process listening on the same port (as hq-lab could) is foreign
  const a = spawn(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = Number(await new Promise<string>((k) => a.stdout!.once("data", (d) => k(String(d).trim()))));
    assert.deepEqual(ownsPort(a.pid!, port), { ok: true });
    assert.equal(ownsPort(process.pid, port).ok, false);
  } finally {
    a.kill("SIGKILL");
  }
});

test("the conversation is saved when a server that came up stops, and restored at the next start; a stale build's file is deleted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-slots-"));
  const f = fake();
  const calls: string[] = [];
  const prepare = f.deps.prepare;
  f.deps.prepare = (c, port) => ({ ...prepare(c, port), session: { dir, name: "placeholder" } });
  f.deps.session = async (_port, key, action, name) => {
    calls.push(`${action} ${name} ${key}`);
    if (action === "save") fs.writeFileSync(path.join(dir, name), "state");
    return { ok: true, text: "{}" };
  };
  const name = sessionName("v1");
  fs.writeFileSync(path.join(dir, "garth-0123456789abcdef.bin"), "old build");
  await f.server.acquire("c1");
  assert.deepEqual(calls, [], "nothing to restore on the first start");
  assert.equal(fs.existsSync(path.join(dir, "garth-0123456789abcdef.bin")), false, "another config's file is deleted");
  assert.equal((await f.server.release("c1")).ok, true);
  assert.deepEqual(calls, [`save ${name} key-1`], "saved before the stop");
  await f.server.acquire("c1");
  assert.deepEqual(calls.at(-1), `restore ${name} key-1`);
  assert.equal(f.server.running, true);
  // a refused restore costs only the file: the start still succeeds
  await f.server.release("c1");
  f.deps.session = async (_p, _k, action) => (action === "restore" ? { ok: false, text: "refused" } : { ok: true, text: "{}" });
  assert.equal(await f.server.acquire("c1"), true);
  assert.equal(fs.existsSync(path.join(dir, name)), false);
  assert.deepEqual(f.failures, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the Local brain's persona drops the announce-first rules and says to act first", async () => {
  const { LOCAL_PERSONA } = await import("../src/garth.ts");
  assert.doesNotMatch(LOCAL_PERSONA, /always acknowledge the request first/);
  assert.doesNotMatch(LOCAL_PERSONA, /Acknowledge before you act/);
  assert.match(LOCAL_PERSONA, /begin with the first tool call at once/);
  assert.match(LOCAL_PERSONA, /Act, then report/);
});

test("a control vector is used only when its file in the store matches its pinned hash", async () => {
  const { controlVectorArgs } = await import("../src/local-model.ts");
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "hq-cvec-"));
  fs.mkdirSync(path.join(store, "vectors"));
  fs.writeFileSync(path.join(store, "vectors", "v.gguf"), "vector");
  const sha = (await import("node:crypto")).createHash("sha256").update("vector").digest("hex");
  const c = { controlVector: { file: "v.gguf", sha256: sha, scale: 0.2, layers: [42, 46], mode: "add" } } as never;
  assert.deepEqual(controlVectorArgs(c, store), ["--control-vector-scaled", `${path.join(store, "vectors", "v.gguf")}:0.2`, "--control-vector-layer-range", "42", "46", "--cvec-mode", "add"]);
  fs.chmodSync(path.join(store, "vectors"), 0o700);
  fs.writeFileSync(path.join(store, "vectors", "v.gguf"), "tampered");
  assert.throws(() => controlVectorArgs(c, store), /not the pinned/);
  assert.deepEqual(controlVectorArgs({} as never, store), []);
  fs.rmSync(store, { recursive: true, force: true });
});
