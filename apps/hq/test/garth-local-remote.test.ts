// The Local brain on the DGX Spark: a "remote" config, started, adopted, warmed, checked and stopped through its
// outpost, with a proxy in Headquarters in front of it. The outpost and the Spark are fakes here; the proxy is real in
// its own test.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { LocalBrainFailed, LocalServer, localEnv, localOptions, parseStatus, startProxy, warmPath, type ExecResult, type LocalFailure, type RemoteDeps, type ServerDeps } from "../src/garth-local.ts";
import { claudeLaunch, type Sink, type ClaudeCodeOptions } from "../src/garth-cc.ts";
import { CONFIG_FILE, loadConfig, parseConfig, pcOnly, type RemoteConfig } from "../src/local-model.ts";

const SECRET = "lb-spark-secret-0123456789"; // stands in for the key file's contents
const spark = () => loadConfig(CONFIG_FILE, "spark-qwen3.6").config as RemoteConfig;
const sink: Sink = { delta() {}, message() {}, activity() {}, alive() {} };

// ---------- the config ----------

test("the Spark is the default Local brain (Qwen3.8-27B since 2026-11-29, Inkling and Qwen3.6 kept): outposts, addresses, models, context, thinking cap, parity guarded", () => {
  const { name } = loadConfig(CONFIG_FILE, undefined);
  if (!process.env.GARTH_LOCAL_MODEL) assert.equal(name, "spark-qwen3.8-27b");
  const q38 = loadConfig(CONFIG_FILE, "spark-qwen3.8-27b").config as RemoteConfig;
  assert.equal(q38.kind, "remote");
  assert.equal(q38.outpost, "op_346a14bdc1");
  assert.equal(q38.baseUrl, "http://100.78.76.2:8331");
  assert.equal(q38.modelName, "qwen3.8-27b");
  assert.equal(q38.contextTokens, 131072);
  assert.equal(q38.maxThinkingTokens, 8000);
  for (const k of ["start", "stop", "health", "status", "warm"] as const) assert.equal(q38.commands[k], `~/llm-bench/serve-qwen38-brain.sh ${k}`);
  assert.ok(q38.startTimeoutSec >= 180 && q38.startTimeoutSec <= 600, "a cold start takes about 5 minutes");
  assert.throws(() => pcOnly(q38), /runs on the DGX Spark/);
  const ink = loadConfig(CONFIG_FILE, "spark-inkling-2-mini").config as RemoteConfig;
  assert.equal(ink.kind, "remote");
  assert.equal(ink.outpost, "op_346a14bdc1");
  assert.equal(ink.baseUrl, "http://100.78.76.2:8301");
  assert.equal(ink.modelName, "inkling-2-mini");
  assert.equal(ink.contextTokens, 262144);
  assert.equal(ink.maxThinkingTokens, 8000);
  assert.deepEqual(ink.protectContainers, ["parity-step0-mtp"]);
  for (const k of ["start", "stop", "health", "status", "warm"] as const) assert.equal(ink.commands[k], `~/llm-bench/serve-inkling.sh ${k}`);
  assert.ok(ink.startTimeoutSec >= 180 && ink.startTimeoutSec <= 600, "a cold start takes about 2.5 minutes");
  assert.throws(() => pcOnly(ink), /runs on the DGX Spark/);
  const c = spark();
  assert.equal(c.kind, "remote");
  assert.equal(c.outpost, "op_346a14bdc1");
  assert.equal(c.baseUrl, "http://100.78.76.2:8300");
  assert.equal(c.modelName, "local-brain");
  assert.equal(c.contextTokens, 131072);
  assert.equal(c.maxThinkingTokens, 8000);
  assert.deepEqual(c.protectContainers, ["parity-step0-mtp"]);
  for (const k of ["start", "stop", "health", "status", "warm"] as const) assert.equal(c.commands[k], `~/llm-bench/serve-best.sh ${k}`);
  assert.ok(c.startTimeoutSec >= 120 && c.startTimeoutSec <= 300);
  assert.throws(() => pcOnly(c), /runs on the DGX Spark/);
  assert.equal(loadConfig(CONFIG_FILE, "strata-gyro-s").config.kind, "strata");
  assert.equal(loadConfig(CONFIG_FILE, "gemma-4-26b").config.kind, "llama");
});

test("a remote config's commands are plain, its address is on the tailnet, and its key comes from a file", () => {
  const raw = JSON.parse(JSON.stringify(spark()));
  const bad = (patch: (c: any) => void, why: RegExp) => {
    const c = structuredClone(raw);
    patch(c);
    assert.throws(() => parseConfig(JSON.stringify(c)), why);
  };
  bad((c) => (c.commands.start = "~/llm-bench/serve-best.sh start; rm -rf ~"), /plain command/);
  bad((c) => (c.commands.stop = "docker stop $(docker ps -q)"), /plain command/);
  bad((c) => (c.baseUrl = "http://192.168.1.20:8300"), /tailnet/);
  bad((c) => (c.baseUrl = "https://100.78.76.2:8300/v1"), /tailnet/);
  bad((c) => (c.keyFile = "~/key; cat /etc/passwd"), /keyFile/);
  bad((c) => (c.protectContainers = ["$(x)"]), /protectContainers/);
  assert.equal(parseConfig(JSON.stringify(raw)).kind, "remote");
});

test("the status line is read as serve-best.sh writes it, and anything else is an error", () => {
  const line = '{"name":"local-brain","state":"running","ready":true,"base_url":"http://100.78.76.2:8300","model":"local-brain","mem_available_gib":19.6}';
  assert.equal(parseStatus({ code: 0, stdout: `${line}\n`, stderr: "" }).state, "running");
  assert.equal(parseStatus({ code: 1, stdout: "noise\n" + line.replace("running", "stopped"), stderr: "" }).state, "stopped");
  assert.throws(() => parseStatus({ code: 127, stdout: "", stderr: "sh: serve-best.sh: not found" }), /nothing readable \(exit 127: sh: serve-best.sh: not found\)/);
});

// ---------- the fake Spark ----------

interface Spark {
  up: boolean;
  parity: boolean;
  online: boolean;
  answers: boolean; // its /health from this PC
  files: Map<string, string>;
  execs: string[];
  proxies: { target: string; key: string; onMessages: (b: Buffer) => void; closed: boolean }[];
  failures: LocalFailure[];
}

type Opts = { up?: boolean; offline?: boolean; startExit?: number; neverHealthy?: boolean; parityDiesOnStart?: boolean; parityDiesOnStop?: boolean; stopLeavesIt?: boolean; noKey?: boolean; otherAddress?: boolean };

function fakeSpark(o: Opts = {}) {
  const c = spark();
  const s: Spark = { up: !!o.up, parity: true, online: !o.offline, answers: true, files: new Map(), execs: [], proxies: [], failures: [] };
  const status = (): ExecResult => ({
    code: s.up ? 0 : 1,
    stdout: JSON.stringify({ name: "local-brain", state: s.up ? "running" : "stopped", ready: s.up, base_url: o.otherAddress ? "http://100.1.2.3:8300" : c.baseUrl, model: "local-brain", mem_available_gib: s.up ? 19.6 : 55.4 }) + "\n",
    stderr: "",
  });
  const remote: RemoteDeps = {
    online: () => s.online,
    exec: async (_id, cmd) => {
      s.execs.push(cmd);
      await new Promise((r) => setTimeout(r, 1));
      if (cmd === c.commands.status) return status();
      if (cmd === c.commands.health) return { code: s.up && !o.neverHealthy ? 0 : 1, stdout: "", stderr: "" };
      if (cmd === c.commands.start) {
        if (o.startExit) return { code: o.startExit, stdout: '{"ok":false}', stderr: "preflight: MemAvailable 30.1 GiB < needed 42.5 GiB" };
        s.up = true;
        if (o.parityDiesOnStart) s.parity = false;
        return status();
      }
      if (cmd === c.commands.stop) {
        s.up = !!o.stopLeavesIt;
        if (o.parityDiesOnStop) s.parity = false;
        return { code: 0, stdout: "", stderr: "stopped" };
      }
      if (cmd.startsWith(c.commands.warm + " ")) {
        const f = cmd.slice(c.commands.warm.length + 1);
        return s.files.has(f) ? { code: 0, stdout: "", stderr: "warm: primed prefix cache in 4.9 s" } : { code: 1, stdout: "", stderr: `warm: ${f} not found` };
      }
      if (cmd === "docker ps --format '{{.Names}}'") return { code: 0, stdout: [s.parity && "parity-step0-mtp", s.up && "local-brain"].filter(Boolean).join("\n") + "\n", stderr: "" };
      return { code: 127, stdout: "", stderr: `not allowed in the fake: ${cmd}` };
    },
    readFile: async (_id, p) => {
      assert.equal(p, c.keyFile);
      return o.noKey ? "" : SECRET + "\n";
    },
    writeFile: async (_id, p, content) => void s.files.set(p, content),
    healthy: async () => s.up && s.answers && !o.neverHealthy,
    proxy: async (target, key, onMessages) => {
      const p = { target, key, onMessages, closed: false };
      s.proxies.push(p);
      return { port: 45_000 + s.proxies.length, key: `proxy-key-${s.proxies.length}`, close: async () => void (p.closed = true) };
    },
  };
  const deps: ServerDeps = {
    loadConfig: () => ({ config: c, text: "whole file" }),
    prepare: () => {
      throw new Error("nothing is prepared on this PC for a remote config");
    },
    refusal: async () => "the PC's GPU is never asked about",
    freePort: async () => 1,
    spawn: () => {
      throw new Error("nothing is spawned on this PC for a remote config");
    },
    healthy: async () => false,
    ownsPort: () => ({ ok: true }),
    gpuUsedMb: async () => NaN,
    ramMb: () => NaN,
    leftovers: () => [],
    kill: () => {},
    dropCache: async () => {},
    research: async () => "idle",
    readLog: () => ({ text: "", size: 0 }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
    remote,
    timing: { stopGraceMs: 10, killWaitMs: 5, clearWaitMs: 10, clearPollMs: 5, healthPollMs: 1, watchMs: 1e8, idleMs: 1e8, gpuSlackMb: 512 },
  };
  const server = new LocalServer(deps);
  server.onFailure = (f) => s.failures.push(f);
  return { s, c, deps, server };
}

const count = (s: Spark, cmd: string) => s.execs.filter((x) => x === cmd).length;

// ---------- its life ----------

test("a cold start runs start on the Spark, polls health, reads the key there, puts the proxy in front, and checks parity before and after", async () => {
  const { s, c, server } = fakeSpark();
  assert.equal(server.running, false);
  assert.equal(await server.acquire("c1"), true);
  assert.equal(server.running, true);
  assert.equal(count(s, c.commands.start), 1);
  assert.ok(count(s, c.commands.health) >= 1, "health polled");
  assert.ok(count(s, "docker ps --format '{{.Names}}'") >= 2, "parity looked at before and after the start");
  assert.equal(s.proxies.length, 1);
  assert.equal(s.proxies[0].target, "http://100.78.76.2:8300");
  assert.equal(s.proxies[0].key, SECRET, "the proxy holds the server's key");
  assert.equal(server.apiKey(), "proxy-key-1", "Claude Code gets the proxy's key, never the server's");
  assert.equal(server.url(), "http://127.0.0.1:45001");
  assert.ok(!s.execs.some((x) => x.includes(SECRET)), "the key is on no command line");
  // a second channel and a turn share it: no second start
  assert.equal(await server.acquire("c2"), true);
  await server.ensure("c1", sink);
  assert.equal(count(s, c.commands.start), 1);
  assert.deepEqual(s.failures, []);
});

test("a server already up on the Spark is adopted, not restarted", async () => {
  const { s, c, server } = fakeSpark({ up: true });
  assert.equal(await server.acquire("c1"), true);
  assert.equal(count(s, c.commands.start), 0);
  assert.equal(count(s, c.commands.stop), 0);
  assert.equal(s.proxies.length, 1);
  assert.ok(!s.execs.some((x) => x.startsWith(c.commands.warm)), "an adopted server isn't re-warmed");
  assert.deepEqual(s.failures, []);
});

test("the last channel leaving stops it there, and the stop is confirmed by status, with parity still up", async () => {
  const { s, c, server } = fakeSpark();
  await server.acquire("c1");
  await server.acquire("c2");
  assert.deepEqual(await server.release("c1"), { ok: true });
  assert.equal(count(s, c.commands.stop), 0);
  const r = await server.release("c2");
  assert.equal(r.ok, true, r.why);
  assert.equal(server.running, false);
  assert.equal(count(s, c.commands.stop), 1);
  assert.equal(s.execs.lastIndexOf(c.commands.status) > s.execs.indexOf(c.commands.stop), true, "status read after the stop");
  assert.match(r.detail!, /server stopped, 55\.4 GiB of memory free; parity-step0-mtp still up/);
  assert.equal(s.proxies[0].closed, true);
  assert.equal(s.up, false);
  assert.deepEqual(s.failures, []);
});

test("idle stops it as on the PC, and the next turn starts it again", async () => {
  const { s, c, deps, server } = fakeSpark();
  deps.timing.idleMs = 20;
  assert.equal(await server.acquire("c1"), true);
  // `running` goes false the moment the stop begins, before the stop command goes through the outpost (parity is read
  // first), so wait for what the stop does there: the command run and the status read after it.
  const stopped = () => !server.running && count(s, c.commands.stop) === 1 && s.execs.lastIndexOf(c.commands.status) > s.execs.indexOf(c.commands.stop);
  for (const end = Date.now() + 10_000; !stopped() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 2));
  assert.equal(server.running, false);
  assert.equal(count(s, c.commands.stop), 1);
  assert.equal(s.up, false);
  await server.ensure("c1", sink);
  assert.equal(count(s, c.commands.start), 2);
  await server.release("c1");
});

test("the idle time running out while it's still starting waits for the start, then stops it once idle", async () => {
  const { s, c, deps, server } = fakeSpark();
  deps.timing.idleMs = 5;
  const exec = deps.remote!.exec;
  deps.remote!.exec = async (id, cmd, ms) => {
    if (cmd === c.commands.start) await new Promise((r) => setTimeout(r, 40)); // a start longer than the idle time
    return exec(id, cmd, ms);
  };
  assert.equal(await server.acquire("c1"), true);
  assert.equal(count(s, c.commands.stop), 0, "not stopped under the start");
  const stopped = () => !server.running && count(s, c.commands.stop) === 1 && s.execs.lastIndexOf(c.commands.status) > s.execs.indexOf(c.commands.stop);
  for (const end = Date.now() + 10_000; !stopped() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 2));
  assert.ok(stopped(), "stopped once idle after the start, not left up for good");
  assert.deepEqual(s.failures, []);
});

test("a stop the status doesn't confirm is a stop failure, and Claude Code is told to check it there, never touching parity", async () => {
  const { s, server } = fakeSpark({ stopLeavesIt: true });
  await server.acquire("c1");
  const r = await server.release("c1");
  assert.equal(r.ok, false);
  assert.match(r.why!, /still says running after the stop/);
  assert.equal(s.failures.length, 1);
  const f = s.failures[0];
  assert.equal(f.phase, "stop");
  assert.equal(f.cleared, false);
  assert.match(f.investigate!, /outpost_exec on outpost op_346a14bdc1/);
  assert.match(f.investigate!, /serve-best\.sh status/);
  assert.match(f.investigate!, /Never stop, restart or change parity-step0-mtp yourself/);
});

test("parity gone after a stop is reported, never passed over", async () => {
  const { s, server } = fakeSpark({ parityDiesOnStop: true });
  await server.acquire("c1");
  const r = await server.release("c1");
  assert.equal(r.ok, false);
  assert.match(r.why!, /parity-step0-mtp was up before and isn't now/);
  assert.equal(s.failures[0].cleared, false);
});

test("parity gone after a start fails the start, and what was started is stopped", async () => {
  const { s, c, server } = fakeSpark({ parityDiesOnStart: true });
  assert.equal(await server.acquire("c1"), false);
  assert.equal(server.running, false);
  assert.equal(count(s, c.commands.stop), 1);
  assert.equal(s.failures.length, 1);
  assert.equal(s.failures[0].phase, "start");
  assert.match(s.failures[0].why, /parity-step0-mtp was up before the start and isn't now/);
  assert.equal(s.failures[0].cleared, false, "parity still down: something for Claude Code and the operator to look at");
});

test("an offline outpost is a start failure at once, for every channel, with nothing run", async () => {
  const { s, server } = fakeSpark({ offline: true });
  assert.equal(await server.acquire("c1"), false);
  await assert.rejects(server.ensure("c2", sink), (e: LocalBrainFailed) => e instanceof LocalBrainFailed && e.retry && /the DGX Spark's outpost \(op_346a14bdc1\) is offline/.test(e.message));
  assert.deepEqual(s.execs, []);
  assert.equal(s.failures.length, 2);
  assert.ok(s.failures.every((f) => f.phase === "start" && f.cleared));
});

test("a start that fails there (its preflight) or never gets healthy is a failure, and its leftovers are stopped", async () => {
  const pre = fakeSpark({ startExit: 2 });
  assert.equal(await pre.server.acquire("c1"), false);
  assert.match(pre.s.failures[0].why, /start on the DGX Spark failed \(exit 2, its preflight.*MemAvailable 30\.1 GiB < needed 42\.5 GiB/);
  const slow = fakeSpark({ neverHealthy: true });
  slow.c.startTimeoutSec = 0.05 as never;
  assert.equal(await slow.server.acquire("c1"), false);
  assert.match(slow.s.failures[0].why, /didn't come up on the DGX Spark within/);
  assert.equal(count(slow.s, slow.c.commands.stop), 1);
});

test("a server elsewhere than its config says, or with no key to read, isn't used", async () => {
  const away = fakeSpark({ up: true, otherAddress: true });
  assert.equal(await away.server.acquire("c1"), false);
  assert.match(away.s.failures[0].why, /answers at http:\/\/100\.1\.2\.3:8300, not http:\/\/100\.78\.76\.2:8300/);
  const nokey = fakeSpark({ noKey: true });
  assert.equal(await nokey.server.acquire("c1"), false);
  assert.match(nokey.s.failures[0].why, /key can't be read/);
});

test("leaving while it's starting cancels the start, stops what it started, and that's no failure", async () => {
  const { s, c, server } = fakeSpark();
  const up = server.acquire("c1");
  for (let i = 0; i < 200 && !count(s, c.commands.start); i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(count(s, c.commands.start), 1, "it got as far as starting it there");
  const r = await server.release("c1");
  assert.equal(r.ok, true);
  assert.equal(await up, false);
  assert.equal(server.running, false);
  assert.equal(s.up, false, "stopped there");
  assert.ok(count(s, c.commands.stop) >= 1);
  assert.deepEqual(s.failures, []);
});

test("a server that stops answering before a turn: the turn goes to Claude Code as it was, every channel is moved, and it's stopped there", async () => {
  const { s, c, server } = fakeSpark();
  await server.acquire("c1");
  await server.acquire("c2");
  const exits: [number, string, boolean][] = [];
  server.onExit((g, why, crashed) => void exits.push([g, why, crashed]));
  s.answers = false;
  await assert.rejects(server.ensure("c1", sink), (e: LocalBrainFailed) => e instanceof LocalBrainFailed && e.retry && /stopped answering at http:\/\/100\.78\.76\.2:8300/.test(e.message));
  assert.equal(server.running, false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0][2], true, "its harnesses are cut off as after a crash");
  assert.equal(count(s, c.commands.stop), 1);
  assert.equal(s.failures.length, 1);
  assert.equal(s.failures[0].phase, "crash");
  assert.deepEqual(s.failures[0].channels.sort(), ["c1", "c2"]);
});

test("warming: the first full request of a start is saved there, system and tools only, and replayed at the next cold start", async () => {
  const { s, c, server } = fakeSpark();
  await server.acquire("c1");
  assert.equal(s.execs.filter((x) => x.startsWith(c.commands.warm)).length, 1, "tried at the first start: nothing saved yet");
  const p = s.proxies[0];
  p.onMessages(Buffer.from(JSON.stringify({ model: "local-brain", max_tokens: 64, messages: [{ role: "user", content: "title?" }] }))); // no tools: a side call
  assert.equal(s.files.size, 0);
  const real = { model: "local-brain", system: [{ type: "text", text: "You are G.A.R.T.H." }], tools: [{ name: "Bash", input_schema: { type: "object" } }], messages: [{ role: "user", content: "open the gate, my PIN is 4321" }], stream: true, thinking: { type: "enabled", budget_tokens: 8000 } };
  p.onMessages(Buffer.from(JSON.stringify(real)));
  p.onMessages(Buffer.from(JSON.stringify({ ...real, system: "a later turn" })));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.files.size, 1);
  const file = warmPath(c);
  assert.match(file, /^~\/\.local\/state\/local-brain\/hq-warm-[0-9a-f]{12}\.json$/);
  const saved = JSON.parse(s.files.get(file)!);
  assert.deepEqual(saved.system, real.system);
  assert.deepEqual(saved.tools, real.tools);
  assert.deepEqual(saved.messages, [{ role: "user", content: "." }], "the conversation isn't kept");
  assert.equal(saved.max_tokens, 1);
  assert.ok(!s.files.get(file)!.includes("4321"));
  await server.release("c1");
  await server.acquire("c1");
  assert.deepEqual(s.execs.filter((x) => x.startsWith(c.commands.warm)), [`${c.commands.warm} ${file}`, `${c.commands.warm} ${file}`]);
  await server.release("c1");
});

test("a Headquarters restart leaves the Spark's server up; the next one stops it if no channel uses it while idle", async () => {
  const { s, c, deps, server } = fakeSpark({ up: true });
  server.killNow();
  assert.equal(s.up, true, "not stopped on exit: the next Headquarters adopts it");
  deps.timing.idleMs = 15;
  assert.deepEqual(server.sweep(), []);
  for (let i = 0; i < 100 && s.up; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.up, false);
  assert.equal(count(s, c.commands.stop), 1);
  // with a channel on it by then, it stays
  const b = fakeSpark({ up: true });
  b.deps.timing.idleMs = 15;
  b.server.sweep();
  await b.server.ensure("c1", sink);
  b.server.begin(); // a turn under way: idle never stops it mid-turn either
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(b.s.up, true);
  assert.equal(count(b.s, b.c.commands.stop), 0);
  b.server.end();
  await b.server.release("c1");
});

test("the key never reaches the logs", async () => {
  const lines: string[] = [];
  const keep = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    for (const o of [{}, { up: true }, { stopLeavesIt: true }, { parityDiesOnStart: true }] as Opts[]) {
      const { server } = fakeSpark(o);
      await server.acquire("c1");
      await server.release("c1");
    }
  } finally {
    Object.assign(console, keep);
  }
  assert.ok(lines.length > 4);
  assert.ok(!lines.some((l) => l.includes(SECRET)), lines.join("\n"));
});

// ---------- Claude Code's side ----------

const harness: ClaudeCodeOptions = { cwd: "/repo", systemPrompt: "persona", mcpBridge: "/repo/apps/hq/bin/mcp-bridge.mjs", hqApi: "http://127.0.0.1:4800", hqToken: "t", channelId: "c1", garthKeyFile: "/secrets/garth.key", onSession() {} };

test("Claude Code on the Spark: its model name everywhere, the server's context, a sized reply and a thinking cap, the proxy's key", () => {
  const env = localEnv("http://127.0.0.1:45001", "proxy-key-1", 131072, { model: "local-brain", maxOutputTokens: 16384, maxThinkingTokens: 8000 });
  assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:45001");
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "proxy-key-1");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "131072");
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "131072");
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "16384");
  assert.equal(env.MAX_THINKING_TOKENS, "8000");
  for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL"]) assert.equal(env[k], "local-brain", k);
  assert.equal(env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");
  // the PC's servers keep what they had
  const pc = localEnv("http://127.0.0.1:41234", "k", 65536);
  assert.equal(pc.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "8192");
  assert.equal(pc.MAX_THINKING_TOKENS, undefined);
  assert.equal(pc.ANTHROPIC_MODEL, undefined);
  // and through localOptions, from the default config
  if (!process.env.GARTH_LOCAL_MODEL) {
    const opts = localOptions(harness, () => "http://127.0.0.1:45001", () => "proxy-key-1");
    const launch = claudeLaunch(opts);
    assert.equal(launch.args[launch.args.indexOf("--model") + 1], "qwen3.8-27b");
    assert.equal(launch.env.MAX_THINKING_TOKENS, "8000");
    assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "131072");
    assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, "proxy-key-1");
  }
});

// ---------- the proxy, for real ----------

test("the proxy: only its own key gets in, the server's key goes out in its place, replies stream through, bodies are seen", async () => {
  const seen: { auth?: string; xkey?: string; body: string; path?: string }[] = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, xkey: req.headers["x-api-key"] as string | undefined, body, path: req.url });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 20);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const bodies: string[] = [];
  const p = await startProxy(target, SECRET, (b) => void bodies.push(b.toString()));
  try {
    const url = `http://127.0.0.1:${p.port}/v1/messages`;
    const body = JSON.stringify({ model: "local-brain", messages: [] });
    const no = await fetch(url, { method: "POST", body, headers: { authorization: "Bearer wrong" } });
    assert.equal(no.status, 401);
    const none = await fetch(url, { method: "POST", body });
    assert.equal(none.status, 401);
    assert.equal(seen.length, 0, "nothing reached the server");
    const ok = await fetch(url, { method: "POST", body, headers: { authorization: `Bearer ${p.key}`, "x-api-key": p.key, "content-type": "application/json" } });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
    assert.equal(seen[0].auth, `Bearer ${SECRET}`);
    assert.equal(seen[0].xkey, undefined, "the proxy's own key doesn't go on");
    assert.equal(seen[0].body, body);
    assert.deepEqual(bodies, [body]);
    // other paths pass, but aren't offered for warming
    const models = await fetch(`http://127.0.0.1:${p.port}/v1/models`, { headers: { "x-api-key": p.key } });
    assert.equal(models.status, 200);
    await models.text();
    assert.equal(seen[1].path, "/v1/models");
    assert.equal(bodies.length, 1);
    assert.notEqual(p.key, SECRET);
  } finally {
    await p.close();
    upstream.close();
  }
  // an unreachable server is a 502 Claude Code can see, not a hang
  const dead = await startProxy("http://127.0.0.1:1", SECRET, () => {});
  try {
    const r = await fetch(`http://127.0.0.1:${dead.port}/v1/messages`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${dead.key}` } });
    assert.equal(r.status, 502);
    assert.match(await r.text(), /can't be reached/);
  } finally {
    await dead.close();
  }
});

test("the watchdog: a server that dies in the middle of a turn is noticed at once, not left hanging for ever (2026-11-29)", async () => {
  const { s, deps, server } = fakeSpark();
  deps.timing.watchMs = 15;
  await server.acquire("c1");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  server.begin(); // a turn under way
  s.up = false; // the container is killed: no answer, and the outpost says stopped
  await wait(150);
  assert.equal(server.running, false, "lost mid-turn");
  assert.equal(s.failures.length, 1, "reported once");
});

test("fitEffort: a level the server's template refuses becomes medium; accepted levels and other bodies pass untouched", async () => {
  const { fitEffort } = await import("../src/garth-local.ts");
  const efforts = ["xhigh", "medium", "low"];
  const out = (o: object) => JSON.parse(fitEffort(Buffer.from(JSON.stringify(o)), efforts).toString());
  assert.equal(out({ output_config: { effort: "high" }, a: 1 }).output_config.effort, "medium");
  assert.equal(out({ output_config: { effort: "max" } }).output_config.effort, "medium");
  assert.equal(out({ reasoning_effort: "high" }).reasoning_effort, "medium");
  assert.equal(out({ output_config: { effort: "xhigh" } }).output_config.effort, "xhigh");
  assert.equal(out({ a: 1 }).a, 1);
  const raw = Buffer.from("not json");
  assert.equal(fitEffort(raw, efforts), raw);
  const hi = Buffer.from(JSON.stringify({ output_config: { effort: "high" } }));
  assert.equal(fitEffort(hi, undefined), hi, "a config without the list changes nothing");
});

test("the watchdog: a server too busy to answer /health during a turn is not killed; idle, it takes three misses", async () => {
  const { s, c, deps, server } = fakeSpark();
  deps.timing.watchMs = 15;
  await server.acquire("c1");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  s.answers = false;
  server.begin(); // a turn under way, the server deep in a long answer
  await wait(120);
  assert.equal(server.running, true, "not killed mid-turn");
  assert.equal(count(s, c.commands.stop), 0);
  server.end();
  s.answers = true;
  await wait(40);
  assert.equal(server.running, true);
  s.answers = false; // really gone, nobody mid-turn
  await wait(150);
  assert.equal(server.running, false, "lost after the misses");
  assert.equal(s.failures.length, 1);
});
