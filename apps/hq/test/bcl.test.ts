import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { Bcl, bclAnthropicOptions, bclClaudeEnv, bclLink, configureBcl, stopBcl, syncBcl, type BclDeps, type BclLink } from "../src/bcl.ts";
import { ApiBrain } from "../src/garth.ts";
import { ClaudeCodeBrain, claudeLaunch, type ClaudeCodeOptions, type Sink } from "../src/garth-cc.ts";
import { CodexBrain, codexArgs } from "../src/garth-codex.ts";
import { updateSettings } from "../src/settings.ts";
import { cleanEnv } from "@hq/outpost";
import type { World } from "../src/world.ts";

const BASE = "http://127.0.0.1:8790";
const harness: ClaudeCodeOptions = {
  cwd: "/tmp",
  systemPrompt: "P",
  onSession: () => {},
  mcpBridge: "/repo/apps/hq/bin/mcp-bridge.mjs",
  hqApi: "http://127.0.0.1:1",
  hqToken: "t",
  channelId: "general",
};
const link = (base: string | undefined): BclLink => ({ ready: async () => {}, base: () => base });

/** Run with ANTHROPIC_BASE_URL and custom headers unset, as on HQ, whatever this test runner's own environment has. */
function plainEnv<T>(f: () => T): T {
  const keep = { url: process.env.ANTHROPIC_BASE_URL, headers: process.env.ANTHROPIC_CUSTOM_HEADERS };
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  try {
    return f();
  } finally {
    if (keep.url !== undefined) process.env.ANTHROPIC_BASE_URL = keep.url;
    if (keep.headers !== undefined) process.env.ANTHROPIC_CUSTOM_HEADERS = keep.headers;
  }
}

test("setting off: a brain's environment is exactly as without bcl", () =>
  plainEnv(() => {
    const without = claudeLaunch(harness).env;
    const off = claudeLaunch({ ...harness, bcl: () => link(undefined) }).env;
    assert.deepEqual(off, without);
    assert.equal(off.ANTHROPIC_BASE_URL, undefined);
    assert.equal(off.ANTHROPIC_CUSTOM_HEADERS, undefined);
    // plus the channel's name, for what its shell starts (pilot-launch.sh records it with a run)
    assert.deepEqual(off, { ...cleanEnv(), HQ_CHANNEL: harness.channelId }, "as the launch was before bcl existed: cleanEnv() of HQ's own environment, and its channel");
    assert.deepEqual(codexArgs({ bcl: () => link(undefined), channelId: "general" }), ["app-server", "-c", "notify=[]", ...(process.env.GARTH_CODEX_ARGS ?? "").split(/\s+/).filter(Boolean)], "Codex: the arguments it always had");
  }));

test("setting on and bcl healthy: Claude Code goes through /anthropic, tagged with its channel", () =>
  plainEnv(() => {
    const { env, args } = claudeLaunch({ ...harness, bcl: () => link(BASE) });
    assert.equal(env.ANTHROPIC_BASE_URL, `${BASE}/anthropic`);
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, "x-bcl-session: general");
    assert.deepEqual(args, claudeLaunch(harness).args, "only the environment changes");
  }));

test("the local brain, guests and contact calls never go through bcl", () =>
  plainEnv(() => {
    const local = claudeLaunch({ ...harness, bcl: () => link(BASE), local: { env: () => ({ ANTHROPIC_BASE_URL: "http://127.0.0.1:5555" }) } }).env;
    assert.equal(local.ANTHROPIC_BASE_URL, "http://127.0.0.1:5555");
    assert.equal(local.ANTHROPIC_CUSTOM_HEADERS, undefined);
    assert.equal(claudeLaunch({ ...harness, bcl: () => link(BASE), guest: true }).env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(claudeLaunch({ ...harness, bcl: () => link(BASE), contact: true }).env.ANTHROPIC_BASE_URL, undefined);
  }));

test("an endpoint already chosen in the environment is left alone; custom headers already there are kept", () => {
  assert.deepEqual(bclClaudeEnv(BASE, "general", { ANTHROPIC_BASE_URL: "https://gateway.example" }), {});
  assert.deepEqual(bclClaudeEnv(BASE, "gen\neral", { ANTHROPIC_CUSTOM_HEADERS: "x-a: 1" }), { ANTHROPIC_BASE_URL: `${BASE}/anthropic`, ANTHROPIC_CUSTOM_HEADERS: "x-a: 1\nx-bcl-session: general" });
});

test("Codex: through bcl on its sign-in's route, the session in the path; direct when off or configured otherwise", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bcl-codex-"));
  try {
    const opts = (base?: string) => ({ bcl: () => link(base), channelId: "general" });
    assert.deepEqual(codexArgs(opts(undefined), home).slice(0, 3), ["app-server", "-c", "notify=[]"]);
    assert.equal(codexArgs(opts(BASE), home).length, 3, "no auth.json: not touched");
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "secret" } }));
    assert.deepEqual(codexArgs(opts(BASE), home).slice(3, 5), ["-c", `openai_base_url="${BASE}/chatgpt@general"`]);
    assert.equal(codexArgs(opts(undefined), home).length, 3, "unhealthy or off: direct");
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
    assert.deepEqual(codexArgs(opts(BASE), home).slice(3, 5), ["-c", `openai_base_url="${BASE}/openai@general"`]);
    fs.writeFileSync(path.join(home, "config.toml"), 'model_provider = "ollama"\n');
    assert.equal(codexArgs(opts(BASE), home).length, 3, "a provider of its own: not touched");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** A Bcl with a fake process and a health answer the test sets. */
function fakeBcl(opts: { healthy?: boolean; exists?: boolean; noPid?: boolean } = {}) {
  const state = { healthy: opts.healthy ?? true, spawns: [] as string[][], procs: [] as (EventEmitter & { kill(): void })[], lines: [] as string[] };
  const deps: BclDeps = {
    bin: "/x/bcl",
    args: ["--listen", "127.0.0.1:8790"],
    logFile: path.join(os.tmpdir(), "hq-bcl-test-none.jsonl"),
    health: async () => state.healthy,
    exists: () => opts.exists ?? true,
    spawn: (_b, a) => {
      state.spawns.push(a);
      const p = Object.assign(new EventEmitter(), { pid: opts.noPid ? undefined : 4242, kill: () => p.emit("exit", null, "SIGTERM") });
      state.procs.push(p);
      return p as unknown as ChildProcess;
    },
    log: (l) => state.lines.push(l),
  };
  return { bcl: new Bcl(deps), state };
}

test("supervisor: off starts nothing and routes nothing", async () => {
  const { bcl, state } = fakeBcl();
  bcl.sync(false);
  await bcl.ready();
  assert.equal(state.spawns.length, 0);
  assert.equal(bcl.base(), undefined);
});

test("supervisor: on and healthy routes new processes; unhealthy goes direct; an exit is restarted", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.sync(true);
  assert.equal(state.spawns.length, 1);
  await bcl.ready();
  assert.equal(bcl.base(), BASE);

  state.healthy = false;
  await new Promise((r) => setTimeout(r, 3_100)); // past ready()'s 3 s reuse of a check
  await bcl.ready();
  assert.equal(bcl.base(), undefined, "not answering: direct");

  state.healthy = true;
  state.procs[0].emit("exit", 1, null);
  assert.equal(bcl.base(), undefined, "gone: direct until it answers again");
  assert.ok(state.lines.some((l) => /restarting in 1 s/.test(l)));
  await new Promise((r) => setTimeout(r, 1_400));
  assert.equal(state.spawns.length, 2, "restarted after the backoff");
});

test("supervisor: a spawn that fails with only an 'error' (EACCES, ENOENT) is cleared and retried with backoff", async (t) => {
  const { bcl, state } = fakeBcl({ noPid: true, healthy: false });
  t.after(() => bcl.stop());
  bcl.sync(true);
  assert.equal(state.spawns.length, 1);
  const err = Object.assign(new Error("spawn /x/bcl EACCES"), { code: "EACCES" });
  state.procs[0].emit("error", err);
  state.procs[0].emit("error", err); // a second error, or a late exit, doesn't schedule a second retry
  state.procs[0].emit("exit", -13, null);
  assert.ok(state.lines.some((l) => l === "could not start: spawn /x/bcl EACCES"));
  assert.equal(state.lines.filter((l) => /restarting in/.test(l)).length, 1);
  assert.equal(bcl.base(), undefined, "direct meanwhile");
  await new Promise((r) => setTimeout(r, 1_300));
  assert.equal(state.spawns.length, 2, "cleared and retried after the backoff, not stuck on a child that never ran");
  bcl.sync(true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(state.spawns.length, 2, "one running: a sync starts no second one");
});

test("supervisor: a real spawn of a file it may not run (EACCES) goes the same way", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bcl-eacces-"));
  const bin = path.join(dir, "bcl");
  fs.writeFileSync(bin, "not a program", { mode: 0o644 });
  const lines: string[] = [];
  const spawned: ChildProcess[] = [];
  const { spawn } = await import("node:child_process");
  const b = new Bcl({
    bin,
    args: [],
    logFile: path.join(dir, "requests.jsonl"),
    health: async () => false,
    exists: (p) => fs.existsSync(p),
    spawn: (x, a) => {
      const p = spawn(x, a, { stdio: ["ignore", "pipe", "pipe"] });
      spawned.push(p);
      return p;
    },
    log: (l) => lines.push(l),
  });
  t.after(() => {
    b.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  b.sync(true);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(lines.some((l) => /could not start: .*EACCES/.test(l)), lines.join(" | "));
  assert.ok(lines.some((l) => /restarting in 1 s/.test(l)));
  assert.equal(b.base(), undefined);
});

test("supervisor: no binary means direct, and says so once", async (t) => {
  const { bcl, state } = fakeBcl({ exists: false, healthy: false });
  t.after(() => bcl.stop());
  bcl.sync(true);
  await bcl.ready();
  assert.equal(state.spawns.length, 0);
  assert.equal(bcl.base(), undefined);
  assert.equal(state.lines.filter((l) => l.includes("no binary")).length, 1);
});

test("the bcl setting: off by default, validated, cleared by null", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, channels: new Map(), brains: [], changed() {}, brainOf: () => ({}) } as unknown as World;
  assert.equal(world.settings.bcl, undefined);
  assert.equal((await updateSettings(world, { bcl: true })).bcl, true);
  await assert.rejects(updateSettings(world, { bcl: "yes" as unknown as boolean }), /true or false/);
  assert.equal((await updateSettings(world, { bcl: null })).bcl, undefined);
  assert.equal((await updateSettings(world, { bcl: false })).bcl, undefined);
});

/** A bcl whose health check is pending until the test says so. */
function pendingLink() {
  let done!: () => void;
  const waiting = new Promise<void>((r) => (done = r));
  let asked = 0;
  const l: BclLink = { ready: () => (asked++, waiting), base: () => BASE };
  return { link: l, settle: () => done(), asked: () => asked };
}

const sink: Sink = { delta() {}, message() {}, activity() {}, alive() {} };

/** A stand-in for the harness binary that only notes it was started, then exits. */
function stubBin(t: { after(f: () => void): void }, envVar: "GARTH_CLAUDE_BIN" | "GARTH_CODEX_BIN") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bcl-abort-"));
  const marker = path.join(dir, "started");
  const bin = path.join(dir, "harness");
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");\nprocess.exit(3);\n`, { mode: 0o755 });
  const keep = process.env[envVar];
  process.env[envVar] = bin;
  t.after(() => {
    if (keep === undefined) delete process.env[envVar];
    else process.env[envVar] = keep;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { started: () => fs.existsSync(marker) };
}

for (const kind of ["claude-code", "codex"] as const) {
  const make = (l: BclLink) =>
    kind === "claude-code"
      ? new ClaudeCodeBrain({ ...harness, bcl: () => l })
      : new CodexBrain({ cwd: "/tmp", systemPrompt: "P", onThread: () => {}, mcpBridge: harness.mcpBridge, hqApi: harness.hqApi, hqToken: "t", channelId: "general", bcl: () => l });

  test(`${kind}: a turn aborted while bcl's health check is pending rejects and starts no process`, async (t) => {
    const stub = stubBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const p = pendingLink();
    const brain = make(p.link);
    const turn = brain.turn("hello", sink);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(p.asked(), 1, "the turn is waiting on the health check");
    brain.abort("the operator stopped it");
    p.settle();
    await assert.rejects(turn, /the operator stopped it/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stub.started(), false, "no process after the abort");
  });

  test(`${kind}: a warm-up stopped while bcl's health check is pending starts no process`, async (t) => {
    const stub = stubBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const p = pendingLink();
    const brain = make(p.link);
    const keepErr = console.error;
    console.error = () => {}; // the Codex warm-up's own "failed" line
    t.after(() => (console.error = keepErr));
    brain.warm();
    await new Promise((r) => setTimeout(r, 20));
    brain.stop();
    p.settle();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stub.started(), false);
  });

  test(`${kind}: the same turn not aborted does start its process (the control)`, async (t) => {
    const stub = stubBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const p = pendingLink();
    const brain = make(p.link);
    const turn = brain.turn("hello", sink);
    p.settle();
    await assert.rejects(turn); // the stub exits at once
    assert.equal(stub.started(), true);
    brain.stop();
  });
}

// ---- With the setting off HQ supplies no link at all, and the brains start exactly as before bcl ----

test("HQ's link: nothing while the setting is off, its bcl while on", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bcl-link-"));
  const keep = process.env.HQ_BCL_BIN;
  process.env.HQ_BCL_BIN = path.join(dir, "no-such-bcl"); // nothing real is started
  const keepLog = console.log;
  console.log = () => {}; // its "no binary" line
  t.after(() => {
    stopBcl();
    console.log = keepLog;
    if (keep === undefined) delete process.env.HQ_BCL_BIN;
    else process.env.HQ_BCL_BIN = keep;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const b = configureBcl(dir, dir, false);
  assert.equal(bclLink(), undefined, "off: no link");
  syncBcl(true);
  assert.equal(bclLink(), b, "on: HQ's bcl");
  syncBcl(false);
  assert.equal(bclLink(), undefined, "off again: no link for the next process");
});

/** A link getter that, like HQ's with the setting off, gives nothing; it counts how often it was asked. */
function offGetter() {
  let asked = 0;
  return { get: (): BclLink | undefined => (asked++, undefined), asked: () => asked };
}

/** A long-running stand-in for the harness binary (it waits on stdin), so a process is there to see and to stop. */
function sleeperBin(t: { after(f: () => void): void }, envVar: "GARTH_CLAUDE_BIN" | "GARTH_CODEX_BIN") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bcl-off-"));
  const bin = path.join(dir, "harness");
  fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume();\nsetTimeout(() => {}, 60000);\n`, { mode: 0o755 });
  const keep = process.env[envVar];
  process.env[envVar] = bin;
  t.after(() => {
    if (keep === undefined) delete process.env[envVar];
    else process.env[envVar] = keep;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

type Inside = { proc: ChildProcess | null };

for (const kind of ["claude-code", "codex"] as const) {
  const make = (bcl?: () => BclLink | undefined) =>
    kind === "claude-code"
      ? new ClaudeCodeBrain({ ...harness, ...(bcl ? { bcl } : {}) })
      : new CodexBrain({ cwd: "/tmp", systemPrompt: "P", onThread: () => {}, mcpBridge: harness.mcpBridge, hqApi: harness.hqApi, hqToken: "t", channelId: "general", ...(bcl ? { bcl } : {}) });

  test(`${kind}: setting off, warm() starts the process synchronously and a stop right after kills it, as before bcl`, (t) => {
    sleeperBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const keepErr = console.error;
    console.error = () => {}; // the Codex warm-up's "failed" line once it is stopped
    t.after(() => (console.error = keepErr));
    for (const brain of [make(), make(offGetter().get)]) {
      // make(): no bcl option at all, as before this work; make(off): HQ's getter with the setting off
      brain.warm();
      const p = (brain as unknown as Inside).proc;
      assert.ok(p, "a process at once, with no wait");
      assert.ok(p.pid, "spawned synchronously");
      brain.stop();
      assert.equal((brain as unknown as Inside).proc, null);
      assert.equal(p.killed, true, "the stop right after warm() reached the process");
    }
  });

  test(`${kind}: setting off, a turn never asks bcl to get ready and launches the way it always did`, async (t) => {
    const stub = stubBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const off = offGetter();
    const brain = make(off.get);
    const turn = brain.turn("hello", sink);
    await assert.rejects(turn); // the stub exits at once
    assert.equal(stub.started(), true);
    assert.ok(off.asked() >= 1, "the getter was asked, and gave nothing");
    brain.stop();
  });

  test(`${kind}: setting on, warm() waits for bcl's health before it starts the process`, async (t) => {
    sleeperBin(t, kind === "claude-code" ? "GARTH_CLAUDE_BIN" : "GARTH_CODEX_BIN");
    const keepErr = console.error;
    console.error = () => {};
    t.after(() => (console.error = keepErr));
    const p = pendingLink();
    const brain = make(() => p.link);
    t.after(() => brain.stop());
    brain.warm();
    assert.equal((brain as unknown as Inside).proc, null, "no process while the health check is pending");
    assert.equal(p.asked(), 1);
    p.settle();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok((brain as unknown as Inside).proc, "started once bcl's health is known");
  });
}

// ---- The API brain: a direct Anthropic SDK client, through bcl when on and healthy ----

/** A stand-in for bcl or the API: notes each request's path and session header and answers 400, which the SDK doesn't retry. */
async function fakeApi(t: { after(f: () => void): void }) {
  const http = await import("node:http");
  const seen: { url: string; session: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ url: req.url ?? "", session: req.headers["x-bcl-session"] as string | undefined });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fake" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

/** Runs with a stand-in API key and the given ANTHROPIC_BASE_URL (or none), whatever the runner's environment has. */
function apiEnv(t: { after(f: () => void): void }, baseUrl: string | undefined) {
  const keep = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN };
  process.env.ANTHROPIC_API_KEY = "test-not-a-key";
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  if (baseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = baseUrl;
  t.after(() => {
    for (const [k, v] of [["ANTHROPIC_API_KEY", keep.key], ["ANTHROPIC_BASE_URL", keep.url], ["ANTHROPIC_AUTH_TOKEN", keep.token]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const noTools = async () => "";

test("API brain, setting on and bcl healthy: its requests go to bcl's /anthropic, tagged with the channel", async (t) => {
  const api = await fakeApi(t);
  apiEnv(t, undefined);
  let ready = 0;
  const brain = new ApiBrain(noTools, "general", "claude-haiku-5-5", false, () => ({ ready: async () => void ready++, base: () => api.base }));
  await assert.rejects(brain.turn("hello", sink));
  assert.equal(ready, 1, "bcl's health was checked before the turn");
  assert.equal(api.seen.length, 1);
  assert.equal(api.seen[0].url, "/anthropic/v1/messages");
  assert.equal(api.seen[0].session, "general");
});

test("API brain, setting off or bcl unhealthy: the client it always had, no session header, no wait when off", async (t) => {
  const api = await fakeApi(t);
  apiEnv(t, `${api.base}/direct`); // where the direct client goes, as the SDK reads it
  const off = offGetter();
  await assert.rejects(new ApiBrain(noTools, "general", "claude-haiku-5-5", false, off.get).turn("hello", sink));
  await assert.rejects(new ApiBrain(noTools, "general", "claude-haiku-5-5").turn("hello", sink)); // no bcl option at all
  let ready = 0;
  await assert.rejects(new ApiBrain(noTools, "general", "claude-haiku-5-5", false, () => ({ ready: async () => void ready++, base: () => undefined })).turn("hello", sink));
  assert.equal(ready, 1, "on but unhealthy: checked, then direct");
  assert.deepEqual(api.seen, [
    { url: "/direct/v1/messages", session: undefined },
    { url: "/direct/v1/messages", session: undefined },
    { url: "/direct/v1/messages", session: undefined },
  ]);
  assert.equal(off.asked(), 1);
});

test("API brain: a guest's never goes through bcl, and an endpoint already chosen is left alone", async (t) => {
  const api = await fakeApi(t);
  apiEnv(t, `${api.base}/direct`);
  let asked = 0;
  const on = () => (asked++, { ready: async () => {}, base: () => api.base });
  await assert.rejects(new ApiBrain(noTools, "guest-1", "claude-haiku-5-5", true, on).turn("hello", sink));
  assert.equal(asked, 0, "a guest's brain doesn't ask for bcl");
  assert.deepEqual(api.seen, [{ url: "/direct/v1/messages", session: undefined }]);
  assert.deepEqual(bclAnthropicOptions(api.base, "general", { ANTHROPIC_BASE_URL: "https://gateway.example" }), undefined);
  assert.deepEqual(bclAnthropicOptions(api.base, "gen\neral", {}), { baseURL: `${api.base}/anthropic`, defaultHeaders: { "x-bcl-session": "general" } });
  assert.equal(bclAnthropicOptions(undefined, "general", {}), undefined);
});
