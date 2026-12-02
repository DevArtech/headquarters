import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { Bcl, realDeps, type BclDeps, type BclSummariser } from "../src/bcl.ts";
import { updateSettings } from "../src/settings.ts";
import type { World } from "../src/world.ts";

// bcl phase 3: the bclFold setting, the supervisor's switch, and the summariser (HQ's Haiku summary service) handed over.

const BASE = "http://127.0.0.1:8790";

function fakeBcl() {
  const state = {
    healthy: true,
    elide: false,
    fold: false,
    summariser: false,
    spawns: [] as { args: string[]; env: Record<string, string> }[],
    folds: [] as boolean[],
    summarisers: [] as (BclSummariser | null)[],
    secrets: [] as string[],
    lines: [] as string[],
  };
  const deps: BclDeps = {
    bin: "/x/bcl",
    args: ["--listen", "127.0.0.1:8790"],
    elideArgs: ["--elide"],
    foldArgs: ["--fold"],
    env: { BCL_FOLD_DB: "/x/folds.db" },
    logFile: path.join(os.tmpdir(), "hq-bcl-test-none.jsonl"),
    health: async () => state.healthy && { elide: state.elide, fold: state.fold, summariser: state.summariser },
    control: async (on) => ((state.elide = on), true),
    controlPhase3: async (msg, secret) => {
      state.secrets.push(secret);
      if (msg.fold !== undefined) {
        state.folds.push(msg.fold);
        state.fold = msg.fold;
      }
      if (msg.summariser !== undefined) {
        state.summarisers.push(msg.summariser);
        state.summariser = !!msg.summariser;
      }
      return true;
    },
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

const tick = () => new Promise((r) => setTimeout(r, 10));

test("supervisor: folding off starts bcl exactly as phase 2 does", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.syncElide(true);
  bcl.sync(true);
  state.elide = true;
  await bcl.ready();
  await tick();
  assert.deepEqual(state.spawns[0].args, ["--listen", "127.0.0.1:8790", "--elide"]);
  assert.deepEqual(state.folds, []);
  assert.deepEqual(state.summarisers, [], "no summariser is ever handed over while folding is off");
});

test("supervisor: folding on at start passes --fold; switching tells the running bcl, and a bcl that missed it is told again", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  bcl.syncElide(true);
  bcl.syncFold(true);
  bcl.sync(true);
  state.elide = true;
  state.fold = true;
  await bcl.ready();
  assert.deepEqual(state.spawns[0].args, ["--listen", "127.0.0.1:8790", "--elide", "--fold"]);
  bcl.syncFold(false);
  await tick();
  assert.deepEqual(state.folds, [false]);
  assert.equal(state.secrets[0], state.spawns[0].env.BCL_SECRET, "with bcl's own secret");
  bcl.syncFold(false);
  assert.equal(state.folds.length, 1, "no change: not told twice");
  // bcl came back with folding on (say): the next health check sets it right
  state.fold = true;
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  await tick();
  assert.deepEqual(state.folds, [false, false]);
});

test("supervisor: the summary service is handed over whatever the local model does, again to a restarted bcl, and taken away with folding", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  let svc: BclSummariser | undefined;
  bcl.setSummariserSource(() => svc);
  bcl.syncElide(true);
  bcl.syncFold(true);
  bcl.sync(true);
  state.elide = state.fold = true;
  await bcl.ready();
  await tick();
  assert.deepEqual(state.summarisers, [null], "service not listening yet: none, said once");
  // the service starts listening (index.ts tells bcl at once)
  svc = { url: "http://127.0.0.1:40111/v1/chat/completions", model: "claude-haiku-5-5", key: "svc-own-key" };
  bcl.refreshSummariser();
  await tick();
  assert.deepEqual(state.summarisers.at(-1), svc);
  const told = state.summarisers.length;
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  await tick();
  assert.equal(state.summarisers.length, told, "unchanged: not told again");
  assert.ok(!state.lines.some((l) => l.includes("svc-own-key") || l.includes("40111")), "neither its key nor its address in HQ's log");
  assert.ok(state.lines.some((l) => l.includes("summaries from claude-haiku-5-5")));
  // folding switched off: the summariser goes too
  bcl.syncFold(false);
  await tick();
  assert.equal(state.summarisers.at(-1), null);
  // and with folding off again on, it is given back
  bcl.syncFold(true);
  await tick();
  assert.deepEqual(state.summarisers.at(-1), svc);
});

test("supervisor: a restarted bcl (no summariser of its own) is given it again at the next health check", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  const svc = { url: "http://127.0.0.1:40111/v1/chat/completions", model: "claude-haiku-5-5", key: "k" };
  bcl.setSummariserSource(() => svc);
  bcl.syncElide(true);
  bcl.syncFold(true);
  bcl.sync(true);
  state.elide = state.fold = true;
  await bcl.ready();
  await tick();
  assert.equal(state.summarisers.length, 1);
  state.summariser = false; // bcl came back without it
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  await tick();
  assert.equal(state.summarisers.length, 2);
});

test("supervisor: a per-route summariser is handed over as given, and re-given when it changes", async (t) => {
  const { bcl, state } = fakeBcl();
  t.after(() => bcl.stop());
  let spec: Parameters<typeof bcl.setSummariserSource>[0] extends () => infer R ? R : never = { anthropic: { url: "http://127.0.0.1:1/v1/chat/completions", model: "claude-haiku-5-5", key: "k" } };
  bcl.setSummariserSource(() => spec);
  bcl.syncElide(true);
  bcl.syncFold(true);
  bcl.sync(true);
  state.elide = state.fold = true;
  await bcl.ready();
  await tick();
  assert.deepEqual(state.summarisers.at(-1), spec);
  assert.ok(state.lines.some((l) => l.includes("anthropic=claude-haiku-5-5")));
  assert.ok(!state.lines.some((l) => l.includes("http://127") || l.includes("\"k\"")));
  spec = { ...spec, openai: { url: "http://127.0.0.1:1/openai/v1/chat/completions", model: "luna", key: "k" } };
  await new Promise((r) => setTimeout(r, 3_100));
  await bcl.ready();
  await tick();
  assert.deepEqual(state.summarisers.at(-1), spec);
});

test("HQ's real bcl arguments: --fold only as phase 3's addition", () => {
  const d = realDeps("/repo", "/data");
  assert.deepEqual(d.args, ["--listen", "127.0.0.1:8790", "--log", "/data/bcl/requests.jsonl", "--watch-parent"]);
  assert.deepEqual(d.foldArgs, ["--fold"]);
  assert.ok(d.controlPhase3);
  void BASE;
});

test("the bclFold setting: off by default, validated, cleared by null", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, channels: new Map(), brains: [], changed() {}, brainOf: () => ({}) } as unknown as World;
  assert.equal(world.settings.bclFold, undefined);
  assert.equal((await updateSettings(world, { bclFold: true })).bclFold, true);
  await assert.rejects(updateSettings(world, { bclFold: "yes" as unknown as boolean }), /true or false/);
  assert.equal((await updateSettings(world, { bclFold: null })).bclFold, undefined);
  assert.equal((await updateSettings(world, { bclFold: false })).bclFold, undefined);
});
