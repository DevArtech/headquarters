import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { claudeLaunch, type ClaudeCodeOptions } from "../src/garth-cc.ts";
import { localOptions } from "../src/garth-local.ts";
import {
  CONFIG_FILE,
  MANIFEST,
  RESEARCH_PORT,
  contextSize,
  engineDir,
  gpuRefusal,
  llamaOnly,
  loadConfig,
  loopbackListeners,
  modelPath,
  ownsPort,
  parseConfig,
  probeResearch,
  probeServers,
  promptStat,
  resolveInstall,
  serverArgs,
  serverEnv,
} from "../src/local-model.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hq-local-test-"));
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const row = (addr: string, port: number, st: string, inode: number) => `   0: ${addr}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

// ---------- the GPU ----------

test("the research run comes first, however much of the GPU is free, and not knowing counts as running", async () => {
  assert.match((await gpuRefusal(14500, { research: async () => "running", freeMb: async () => "16000" }))!, /research run is still going/);
  assert.match((await gpuRefusal(14500, { research: async () => "unknown", freeMb: async () => "16000" }))!, /can't tell/);
});

test("the GPU has to have room, and an unreadable reading is a refusal", async () => {
  assert.match((await gpuRefusal(14500, { research: async () => "idle", freeMb: async () => "2000" }))!, /GB free/);
  assert.match((await gpuRefusal(14500, { research: async () => "idle", freeMb: async () => "" }))!, /can't read/);
  assert.equal(await gpuRefusal(14500, { research: async () => "idle", freeMb: async () => "16000" }), undefined);
});

test("the card is shared with nothing: a model server in hq-lab, or anything holding GPU memory, is a refusal", async () => {
  const base = { research: async () => "idle" as const, freeMb: async () => "16000" };
  assert.match((await gpuRefusal(14500, { ...base, labServers: async () => ["12273 strata", "12260 server.py"] }))!, /model server is running in hq-lab \(12273 strata, 12260 server\.py\)/);
  assert.match((await gpuRefusal(14500, { ...base, labServers: async () => undefined }))!, /can't tell whether a model server/);
  assert.match((await gpuRefusal(14500, { ...base, labServers: async () => [], usedMb: async () => 14815 }))!, /isn't idle: 14\.5 GB/);
  assert.match((await gpuRefusal(14500, { ...base, labServers: async () => [], usedMb: async () => NaN }))!, /can't read the GPU's memory in use/);
  assert.equal(await gpuRefusal(14500, { ...base, labServers: async () => [], usedMb: async () => 80 }), undefined);
});

test("the hq-lab server probe finds Strata's engine, its server.py and llama-server by argv, and nothing else", async () => {
  const still = ["-e", "setInterval(() => {}, 1000)"];
  const others = [
    spawn(process.execPath, [...still, "--", "--serve"], { argv0: "/x/build/strata", stdio: "ignore" }),
    spawn(process.execPath, [...still, "serve/server.py", "--engine", "strata"], { argv0: "python3", stdio: "ignore" }),
  ];
  const decoy = spawn("bash", ["-c", "sleep 30; : /x/build/strata serve/server.py llama-server"], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const found = (await probeServers("bash", ["-s"]))!;
    assert.ok(found.some((s) => s === `${others[0].pid} strata`), JSON.stringify(found));
    assert.ok(found.some((s) => s === `${others[1].pid} server.py`), JSON.stringify(found));
    assert.ok(!found.some((s) => s.startsWith(`${decoy.pid} `)), "a command line merely naming them is no server");
    assert.equal(await probeServers("/nonexistent/wsl.exe", []), undefined);
  } finally {
    for (const p of [...others, decoy]) p.kill("SIGKILL");
  }
});

/** A process that looks like the research run in /proc: argv[0] python3, persist.py as an argument. */
function fakeResearch(): Promise<ChildProcess> {
  const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "/home/lab/research/persist.py"], { argv0: "python3", stdio: "ignore" });
  return new Promise((k) => setTimeout(() => k(p), 300));
}

test("the research probe finds the run while it's alive, and not once it's gone, and no wrapper matches itself", async () => {
  // what a pgrep -f through a shell would trip on: a command line holding the pattern, belonging to something else
  const wrapper = spawn("bash", ["-c", "sleep 30; : python3 /home/lab/research/persist.py"], { stdio: "ignore" });
  try {
    assert.equal(await probeResearch("bash", ["-s"]), "idle");
    const run = await fakeResearch();
    try {
      assert.equal(await probeResearch("bash", ["-s"]), "running");
    } finally {
      run.kill("SIGKILL");
      await new Promise((k) => run.once("exit", k));
    }
    assert.equal(await probeResearch("bash", ["-s"]), "idle");
  } finally {
    wrapper.kill("SIGKILL");
  }
});

test("a probe that can't run, or answers nonsense, is unknown", async () => {
  assert.equal(await probeResearch("/nonexistent/wsl.exe", []), "unknown");
  assert.equal(await probeResearch("bash", ["-c", "cat >/dev/null; echo hello"]), "unknown");
});

// ---------- whose port it is ----------

function fakeProc(tcp: string, tcp6: string | undefined, pid: number, inodes: number[]) {
  const root = tmp();
  fs.mkdirSync(path.join(root, "net"));
  fs.writeFileSync(path.join(root, "net", "tcp"), HEADER + tcp);
  if (tcp6 !== undefined) fs.writeFileSync(path.join(root, "net", "tcp6"), HEADER + tcp6);
  const fd = path.join(root, String(pid), "fd");
  fs.mkdirSync(fd, { recursive: true });
  fs.symlinkSync("/dev/null", path.join(fd, "0"));
  inodes.forEach((i, n) => fs.symlinkSync(`socket:[${i}]`, path.join(fd, String(n + 3))));
  return root;
}

test("a fake listener: ours alone passes; another beside it, a wildcard or v6 one, or none at all, fails", () => {
  const port = 40111;
  const ours = row("0100007F", port, "0A", 111);
  assert.deepEqual(ownsPort(4242, port, fakeProc(ours, "", 4242, [111])), { ok: true });
  // connections and other ports don't count
  assert.deepEqual(ownsPort(4242, port, fakeProc(ours + row("0100007F", port, "01", 999) + row("0100007F", port + 1, "0A", 998), "", 4242, [111])), { ok: true });
  // someone else on the port: on 127.0.0.1 too (SO_REUSEPORT), on 0.0.0.0, or on ::
  for (const [tcp, tcp6] of [
    [ours + row("0100007F", port, "0A", 222), ""],
    [ours + row("00000000", port, "0A", 222), ""],
    [ours, row("00000000000000000000000000000000", port, "0A", 222)],
    [ours, row("0000000000000000FFFF00000100007F", port, "0A", 222)],
  ])
    assert.match((ownsPort(4242, port, fakeProc(tcp, tcp6, 4242, [111])) as { why: string }).why, /isn't the server/);
  // ours down, someone else up
  assert.equal(ownsPort(4242, port, fakeProc(row("0100007F", port, "0A", 222), "", 4242, [111])).ok, false);
  assert.match((ownsPort(4242, port, fakeProc("", "", 4242, [111])) as { why: string }).why, /nothing is listening/);
  // ::1 can't take a connection to 127.0.0.1, and a 127.0.0.2 listener isn't on 127.0.0.1
  assert.deepEqual(ownsPort(4242, port, fakeProc(ours + row("0200007F", port, "0A", 333), row("00000000000000000000000001000000", port, "0A", 334), 4242, [111])), { ok: true });
  // our process gone
  assert.match((ownsPort(4243, port, fakeProc(ours, "", 4242, [111])) as { why: string }).why, /has gone/);
});

test("the socket table is read as the kernel writes it", () => {
  assert.deepEqual(loopbackListeners(8080, { tcp: HEADER + row("0100007F", 8080, "0A", 5) }), ["5"]);
  assert.deepEqual(loopbackListeners(8080, { tcp: HEADER + row("0100007f", 8080, "0A", 6) }), ["6"]);
});

function listen(): Promise<{ server: net.Server; port: number }> {
  return new Promise((k) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => k({ server, port: (server.address() as net.AddressInfo).port }));
  });
}

test("a real listener: this process owns its own port and not a child's, and the child owns its own", async () => {
  const { server, port } = await listen();
  const child = spawn(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const childPort = Number(await new Promise<string>((k) => child.stdout!.once("data", (d) => k(String(d).trim()))));
    assert.deepEqual(ownsPort(process.pid, port), { ok: true });
    assert.equal(ownsPort(process.pid, childPort).ok, false);
    assert.deepEqual(ownsPort(child.pid!, childPort), { ok: true });
    assert.equal(ownsPort(child.pid!, port).ok, false);
  } finally {
    child.kill("SIGKILL");
    server.close();
  }
});

// ---------- the config ----------

/** The llama.cpp entry (Gemma), kept as the alternative to Strata. */
const GEMMA = "gemma-4-26b";
const shipped = () => llamaOnly(loadConfig(CONFIG_FILE, GEMMA).config);
const gemmaRaw = () => JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).configs[GEMMA];

test("the older one-config form still reads as llama.cpp", () => {
  const c = parseConfig(JSON.stringify(gemmaRaw()));
  assert.equal(c.kind, "llama");
  assert.throws(() => llamaOnly(loadConfig(CONFIG_FILE, "strata-gyro-s").config), /runs on strata/);
});

test("the served config is pinned: publisher hashes, a commit revision, release archives, no graph opt, room to work", () => {
  const c = shipped();
  assert.match(c.model.revision, /^[0-9a-f]{40}$/);
  assert.match(c.engine.commit, /^[0-9a-f]{40}$/);
  for (const a of c.engine.archives) assert.match(a.url, /^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b\d+\//);
  assert.equal(c.env.GGML_CUDA_GRAPH_OPT, undefined);
  assert.ok(contextSize(c) >= 49152, "context for the full prompt plus a conversation");
  assert.ok(c.args.includes("q8_0"));
  assert.ok(!c.args.includes(String(RESEARCH_PORT)));
});

test("the config can't move the files, host or port, can't float on a branch, and must come from the releases", () => {
  const base = gemmaRaw();
  const bad = (patch: (c: any) => void, why: RegExp) => {
    const c = structuredClone(base);
    patch(c);
    assert.throws(() => parseConfig(JSON.stringify(c)), why);
  };
  bad((c) => c.args.push("--port", "9000"), /set by Headquarters/);
  bad((c) => c.args.push("--host=0.0.0.0"), /set by Headquarters/);
  bad((c) => c.args.push("-m", "/models/weights/x.gguf"), /set by Headquarters/);
  bad((c) => (c.model.revision = "main"), /pinned commit/);
  bad((c) => (c.engine.archives[0].url = "https://example.com/llama-b12121-bin-ubuntu-cuda-12.8-x64.tar.gz"), /official llama.cpp/);
  bad((c) => (c.engine.archives[0].url = c.engine.archives[0].url.replace("b12121", "b12000")), /isn't from release/);
  bad((c) => (c.model.sha256 = "abc"), /SHA-256/);
  bad((c) => (c.env.GGML_CUDA_GRAPH_OPT = "1"), /garbled/);
  bad((c) => (c.model.path = "../x.gguf"), /\.\./);
});

test("the server's command line: the store's files, loopback, the port given, and never the research port", () => {
  const c = shipped();
  const inst = { server: "/s/llama-server", libDirs: ["/s/lib"], model: "/s/m.gguf", draft: "/s/d.gguf" };
  const args = serverArgs(c, inst, 40123);
  assert.deepEqual(args.slice(0, 4), ["-m", "/s/m.gguf", "--spec-draft-model", "/s/d.gguf"]);
  assert.deepEqual(args.slice(-4), ["--host", "127.0.0.1", "--port", "40123"]);
  assert.throws(() => serverArgs(c, inst, RESEARCH_PORT), /research/);
  const env = serverEnv(c, inst);
  assert.equal(env.LD_LIBRARY_PATH, "/usr/lib/wsl/lib:/s/lib");
  assert.equal(env.GGML_CUDA_GRAPH_OPT, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
});

/** A store with tiny stand-ins for the files, recorded as an install would. */
function fakeStore() {
  const store = tmp();
  fs.chmodSync(store, 0o700);
  const c = llamaOnly(
    parseConfig(
      JSON.stringify({
        ...gemmaRaw(),
        model: { ...shipped().model, size: 4 },
        draft: { ...shipped().draft, size: 3 },
      }),
    ),
  );
  for (const d of ["models", "engine"]) fs.mkdirSync(path.join(store, d), { mode: 0o700 });
  const dir = engineDir(store, c);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true, mode: 0o755 });
  const server = path.join(dir, "bin", "llama-server");
  fs.writeFileSync(server, "", { mode: 0o755 });
  fs.writeFileSync(modelPath(store, c.model.sha256), "abcd", { mode: 0o400 });
  fs.writeFileSync(modelPath(store, c.draft!.sha256), "abc", { mode: 0o400 });
  const rec = (f: typeof c.model) => ({ source: "test", sha256: f.sha256, size: f.size, verifiedAt: "", local: modelPath(store, f.sha256) });
  fs.writeFileSync(
    MANIFEST(store),
    JSON.stringify({
      files: { [c.model.sha256]: rec(c.model), [c.draft!.sha256]: rec(c.draft!) },
      engines: { [dir]: { release: c.engine.release, commit: c.engine.commit, dir, server, libDirs: [path.join(dir, "bin")], archives: c.engine.archives.map((a) => a.sha256), urls: [], tree: "", verifiedAt: "" } },
    }),
  );
  return { store, c, server };
}

test("the store: used when it holds what the config says, refused when anything is missing, the wrong size or writable by others", () => {
  const { store, c, server } = fakeStore();
  const inst = resolveInstall(c, store);
  assert.equal(inst.server, server);
  assert.equal(inst.model, modelPath(store, c.model.sha256));
  // a different model in the config than the store verified
  assert.throws(() => resolveInstall({ ...c, model: { ...c.model, sha256: "0".repeat(64) } }, store), /hasn't been verified/);
  assert.throws(() => resolveInstall({ ...c, model: { ...c.model, size: 5 } }, store), /size/);
  assert.throws(() => resolveInstall({ ...c, engine: { ...c.engine, release: "b1" } }, store), /hasn't been verified/);
  fs.chmodSync(server, 0o775);
  assert.throws(() => resolveInstall(c, store), /written by others/);
  fs.chmodSync(server, 0o755);
  fs.chmodSync(store, 0o777);
  assert.throws(() => resolveInstall(c, store), /written by others/);
  assert.throws(() => resolveInstall(c, path.join(store, "nope")), /isn't installed/);
});

test("the server's log gives the whole prompt and how much of it came from the cache", () => {
  assert.deepEqual(promptStat("slot update_slots: id  0 | task 0 | new prompt, n_ctx_slot = 65536, n_keep = 0, task.n_tokens = 23456"), { prompt: 23456, ctx: 65536 });
  assert.deepEqual(promptStat("prompt eval time =    1234.56 ms /   312 tokens (    3.96 ms per token,   252.71 tokens per second)"), { evaluated: 312 });
  assert.equal(promptStat("eval time = 10 ms / 5 runs"), undefined);
});

// ---------- the brain ----------

const harness: ClaudeCodeOptions = {
  cwd: "/repo",
  systemPrompt: "PERSONA channel self-modification car",
  mcpBridge: "/repo/apps/hq/bin/mcp-bridge.mjs",
  hqApi: "http://127.0.0.1:4800",
  hqToken: "t",
  channelId: "c1",
  garthKeyFile: "/secrets/garth.key",
  onSession() {},
};

/** Each flag's values, up to the next flag. */
function flags(args: string[]) {
  const out: Record<string, string[]> = {};
  let cur = "";
  for (const a of args) {
    if (a.startsWith("--") || a === "-p") out[(cur = a)] = [];
    else out[cur].push(a);
  }
  return out;
}

test("the local brain gets what the Claude Code brain gets: tools, permissions, prompt, bridge key and folder, less web search", () => {
  const env = {} as NodeJS.ProcessEnv; // the defaults, as on a machine with no GARTH_ALLOWED_TOOLS or GARTH_PERMISSION_MODE
  const opts = localOptions(harness, () => "http://127.0.0.1:41234");
  assert.equal(opts.cwd, harness.cwd);
  assert.equal(opts.garthKeyFile, harness.garthKeyFile);
  assert.equal(opts.systemPrompt, harness.systemPrompt);
  const cc = flags(claudeLaunch(harness, undefined, env).args);
  const local = flags(claudeLaunch(opts, undefined, env).args);
  assert.deepEqual(local["--allowedTools"], cc["--allowedTools"].filter((t) => t !== "WebSearch"));
  assert.deepEqual(cc["--allowedTools"], ["mcp__hq", "Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebSearch", "WebFetch"]);
  assert.deepEqual(local["--disallowedTools"], ["WebSearch"]);
  assert.deepEqual(local["--permission-mode"], cc["--permission-mode"]);
  assert.deepEqual(local["--permission-mode"], ["acceptEdits"]);
  assert.deepEqual(local["--append-system-prompt"], cc["--append-system-prompt"]);
  // every HQ tool, with the bridge key; the local brain finds them through the bridge's search, as Claude Code has its own
  const bridgeEnv = (f: string[]) => JSON.parse(f[0]).mcpServers.hq.env;
  assert.deepEqual({ ...bridgeEnv(local["--mcp-config"]), HQ_TOOL_SEARCH: undefined }, { ...bridgeEnv(cc["--mcp-config"]), HQ_TOOL_SEARCH: undefined });
  assert.equal(bridgeEnv(local["--mcp-config"]).HQ_TOOL_SEARCH, "1");
  assert.equal(bridgeEnv(cc["--mcp-config"]).HQ_TOOL_SEARCH, undefined);
  assert.equal(JSON.parse(local["--mcp-config"][0]).mcpServers.hq.env.HQ_GARTH_KEY_FILE, "/secrets/garth.key");
  assert.equal(JSON.parse(local["--mcp-config"][0]).mcpServers.hq.env.HQ_TOOLS, undefined);
  for (const gone of ["--tools", "--setting-sources", "--disable-slash-commands", "--system-prompt"]) assert.equal(local[gone], undefined, gone);
  const served = loadConfig().config;
  assert.deepEqual(local["--model"], [served.kind === "remote" ? served.modelName : "local"]);
  // and GARTH_ALLOWED_TOOLS applies to both alike
  const narrowed = { GARTH_ALLOWED_TOOLS: "mcp__hq Read WebSearch", GARTH_PERMISSION_MODE: "default" } as NodeJS.ProcessEnv;
  assert.deepEqual(flags(claudeLaunch(opts, undefined, narrowed).args)["--allowedTools"], ["mcp__hq", "Read"]);
  assert.deepEqual(flags(claudeLaunch(opts, undefined, narrowed).args)["--permission-mode"], ["default"]);
});

test("the local brain talks to its own server only: the operator's login never goes with it", () => {
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "operator-login";
  try {
    let port = 41234;
    const opts = localOptions(harness, () => `http://127.0.0.1:${port}`);
    const env = claudeLaunch(opts).env;
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:41234");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "local");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");
    // a new server start means a new port, read at the harness's next start
    port = 41999;
    assert.equal(claudeLaunch(opts).env.ANTHROPIC_BASE_URL, "http://127.0.0.1:41999");
    // and the Claude Code brain is left alone
    assert.equal(claudeLaunch(harness).env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_AUTH_TOKEN);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
  }
});
