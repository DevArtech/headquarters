import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { Bcl, bclClaudeEnv, bclSessionKey, realDeps, type BclDeps, type BclLink } from "../src/bcl.ts";
import { claudeLaunch, type ClaudeCodeOptions } from "../src/garth-cc.ts";
import { updateSettings } from "../src/settings.ts";
import type { World } from "../src/world.ts";

// bcl phase 2: the bclElide setting, the supervisor's switch, and what a Claude Code process is given.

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

const mcpOf = (args: string[]) => JSON.parse(args[args.indexOf("--mcp-config") + 1]) as { mcpServers: Record<string, { type?: string; url?: string; headers?: Record<string, string> }> };
const allowedOf = (args: string[]) => {
  const i = args.indexOf("--allowedTools");
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith("--"); j++) out.push(args[j]);
  return out;
};

const phase1 = (base: string | undefined): BclLink => ({ ready: async () => {}, base: () => base });
const phase2 = (base: string | undefined, on: boolean): BclLink => ({
  ready: async () => {},
  base: () => base,
  elide: (s) => (on && base ? { key: `key-for-${s}`, mcpUrl: `${base}/__bcl/mcp` } : undefined),
});

test("bclElide off: a Claude Code launch is exactly phase 1's (no key, no bcl_recall)", () =>
  plainEnv(() => {
    const p1 = claudeLaunch({ ...harness, bcl: () => phase1(BASE) });
    const off = claudeLaunch({ ...harness, bcl: () => phase2(BASE, false) });
    assert.deepEqual(off, p1);
    assert.equal(off.env.ANTHROPIC_CUSTOM_HEADERS, "x-bcl-session: general");
    assert.equal(mcpOf(off.args).mcpServers.bcl, undefined);
    assert.ok(!allowedOf(off.args).includes("mcp__bcl"));
    assert.equal(off.env.BCL_RECALL_TOKEN, undefined);
  }));

test("each channel's process gets its own channel's token", () =>
  plainEnv(() => {
    const a = claudeLaunch({ ...harness, channelId: "general", bcl: () => phase2(BASE, true) });
    const b = claudeLaunch({ ...harness, channelId: "car", bcl: () => phase2(BASE, true) });
    assert.equal(a.env.BCL_RECALL_TOKEN, "key-for-general");
    assert.equal(b.env.BCL_RECALL_TOKEN, "key-for-car");
    assert.equal(mcpOf(b.args).mcpServers.bcl.headers?.["x-bcl-session"], "car");
  }));

test("bclElide on and bcl healthy: the session's key in its headers, bcl_recall in its MCP config and allowed", () =>
  plainEnv(() => {
    const { env, args } = claudeLaunch({ ...harness, bcl: () => phase2(BASE, true) });
    assert.equal(env.ANTHROPIC_BASE_URL, `${BASE}/anthropic`);
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, "x-bcl-session: general\nx-bcl-key: key-for-general");
    // bcl_recall's bearer token is the channel's key, named in the config and held in the environment
    assert.deepEqual(mcpOf(args).mcpServers.bcl, { type: "http", url: `${BASE}/__bcl/mcp`, headers: { "x-bcl-session": "general", Authorization: "Bearer ${BCL_RECALL_TOKEN}" } });
    assert.equal(env.BCL_RECALL_TOKEN, "key-for-general");
    assert.ok(!args.some((a) => a.includes("key-for-general")), "the token is never in the arguments");
    assert.ok(mcpOf(args).mcpServers.hq, "HQ's own tools are still there");
    assert.ok(allowedOf(args).includes("mcp__bcl"));
    assert.ok(allowedOf(args).includes("mcp__hq"));
  }));

test("bclElide on but bcl unhealthy, or an endpoint chosen in the environment: direct, no key, no bcl_recall", () =>
  plainEnv(() => {
    const down = claudeLaunch({ ...harness, bcl: () => phase2(undefined, true) });
    assert.equal(down.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(mcpOf(down.args).mcpServers.bcl, undefined);
    // an endpoint someone chose: bclClaudeEnv leaves it alone, and claudeLaunch adds bcl_recall only with bcl's base URL set
    assert.deepEqual(bclClaudeEnv(BASE, "general", { ANTHROPIC_BASE_URL: "https://gateway.example" }, "k"), {});
    assert.deepEqual(bclClaudeEnv(BASE, "general", {}, "k"), { ANTHROPIC_BASE_URL: `${BASE}/anthropic`, ANTHROPIC_CUSTOM_HEADERS: "x-bcl-session: general\nx-bcl-key: k" });
  }));

test("the local brain, guests and contact calls never get bcl_recall", () =>
  plainEnv(() => {
    const on = () => phase2(BASE, true);
    const local = claudeLaunch({ ...harness, bcl: on, local: { env: () => ({ ANTHROPIC_BASE_URL: "http://127.0.0.1:5555" }) } });
    assert.equal(mcpOf(local.args).mcpServers.bcl, undefined);
    const guest = claudeLaunch({ ...harness, bcl: on, guest: true });
    assert.equal(mcpOf(guest.args).mcpServers.bcl, undefined);
    assert.equal(guest.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
    const contact = claudeLaunch({ ...harness, bcl: on, contact: true });
    assert.deepEqual(mcpOf(contact.args).mcpServers, {});
  }));

test("a session's key is the one bcl computes (tools/bcl/src/session.rs has the same vector)", () => {
  assert.equal(bclSessionKey("0123456789abcdef0123456789abcdef-test-secret", "general"), "d9e70f30e08cf52c63cf1f935ef06b806bcdbcab23f4447c4c7bdba83b072fb6");
  assert.equal(bclSessionKey("s", "gen\neral"), bclSessionKey("s", "general"), "cleaned as bcl cleans the header");
});

/** A Bcl with a fake process, health that reports elision, and a control the test watches. */
function fakeBcl() {
  const state = { healthy: true, elide: false, spawns: [] as { args: string[]; env: Record<string, string> }[], controls: [] as { on: boolean; secret: string }[], lines: [] as string[] };
  const deps: BclDeps = {
    bin: "/x/bcl",
    args: ["--listen", "127.0.0.1:8790"],
    elideArgs: ["--elide"],
    env: { BCL_FOLD_DB: "/x/folds.db" },
    logFile: path.join(os.tmpdir(), "hq-bcl-test-none.jsonl"),
    health: async () => state.healthy && { elide: state.elide },
    control: async (on, secret) => (state.controls.push({ on, secret }), (state.elide = on), true),
    exists: () => true,
    spawn: (_b, args, env) => {
      state.spawns.push({ args, env });
      const p = Object.assign(new EventEmitter(), { pid: 4242, kill: () => p.emit("exit", null, "SIGTERM") });
      return p as unknown as ChildProcess;
    },
    log: (l) => state.lines.push(l),
  };
  return { bcl: new Bcl(deps), state };
}

test("supervisor: elision off starts bcl with phase 1's arguments and gives no session a key", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.sync(true);
  await bcl.ready();
  assert.deepEqual(state.spawns[0].args, ["--listen", "127.0.0.1:8790"]);
  assert.equal(state.spawns[0].env.BCL_FOLD_DB, "/x/folds.db");
  assert.match(state.spawns[0].env.BCL_SECRET, /^[0-9a-f]{64}$/);
  assert.equal(bcl.base(), BASE);
  assert.equal(bcl.elide("general"), undefined);
  assert.equal(state.controls.length, 0);
});

test("supervisor: elision on at start passes --elide; keys are the session's HMAC under bcl's secret", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.syncElide(true);
  bcl.sync(true);
  state.elide = true; // it started with --elide
  await bcl.ready();
  assert.deepEqual(state.spawns[0].args, ["--listen", "127.0.0.1:8790", "--elide"]);
  const e = bcl.elide("general")!;
  assert.equal(e.key, bclSessionKey(state.spawns[0].env.BCL_SECRET, "general"));
  assert.equal(e.mcpUrl, `${BASE}/__bcl/mcp`);
  assert.notEqual(bcl.elide("car")!.key, e.key);
  state.healthy = false;
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  assert.equal(bcl.elide("general"), undefined, "bcl not answering: no key, direct");
});

test("supervisor: switching elision tells the running bcl at once, and a bcl that missed it is told again", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.sync(true);
  await bcl.ready();
  bcl.syncElide(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(state.controls.map((c) => c.on), [true]);
  assert.equal(state.controls[0].secret, state.spawns[0].env.BCL_SECRET);
  assert.ok(bcl.elide("general"));
  bcl.syncElide(true); // no change: not told twice
  assert.equal(state.controls.length, 1);
  // bcl restarted on its own and came back without it: the next health check sets it right
  state.elide = false;
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(state.controls.map((c) => c.on), [true, true]);
  bcl.syncElide(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(state.controls.map((c) => c.on), [true, true, false]);
  assert.equal(bcl.elide("general"), undefined);
});

test("HQ's real bcl arguments: phase 1's while off; the fold store only in the environment", () => {
  const d = realDeps("/repo", "/data");
  assert.deepEqual(d.args, ["--listen", "127.0.0.1:8790", "--log", "/data/bcl/requests.jsonl", "--watch-parent"]);
  assert.deepEqual(d.elideArgs, ["--elide"]);
  assert.deepEqual(d.env, { BCL_FOLD_DB: "/data/bcl/folds.db" });
});

test("the bclElide setting: off by default, validated, cleared by null", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, channels: new Map(), brains: [], changed() {}, brainOf: () => ({}) } as unknown as World;
  assert.equal(world.settings.bclElide, undefined);
  assert.equal((await updateSettings(world, { bclElide: true })).bclElide, true);
  await assert.rejects(updateSettings(world, { bclElide: 1 as unknown as boolean }), /true or false/);
  assert.equal((await updateSettings(world, { bclElide: null })).bclElide, undefined);
  assert.equal((await updateSettings(world, { bclElide: false })).bclElide, undefined);
});
