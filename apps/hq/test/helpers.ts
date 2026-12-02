/**
 * The test sandbox. Every HQ and outpost a test starts runs here, cut off from the real ones on this machine:
 *
 * - a temp port, data dir, secrets dir, outpost id file and $HOME, and a random token
 * - an environment built from nothing (never process.env, which may hold real keys), with HQ_NO_DOTENV=1
 * - a PATH holding only stub `claude` and `codex` plus /usr/bin and /bin, so no real harness can start, even for
 *   `claude --version`; G.A.R.T.H.'s brain is the stub, and signal-cli is a stub that only stays alive
 * - no Web Push subscriptions in the temp data dir, so nothing can reach a phone
 * - HQ_DEV_UI_PORT on a closed port, so nothing is proxied to the real Vite server
 *
 * start() refuses to run if any of that doesn't hold.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const repoRoot = path.resolve(import.meta.dirname, "../../..");
const REAL_HQ_PORT = 4800;

/** All of this run's temp dirs start with this; the runner (the parent of every test file) names it. */
export const runPrefix = `hq-test-${process.ppid}-`;

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), runPrefix));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => (port === REAL_HQ_PORT ? freePort().then(resolve, reject) : resolve(port)));
    });
  });
}

export async function waitFor<T>(what: string, check: () => T | Promise<T>, opts: { timeout?: number; logs?: () => string } = {}): Promise<NonNullable<T>> {
  const deadline = Date.now() + (opts.timeout ?? 20_000);
  let last: unknown;
  for (;;) {
    try {
      const v = await check();
      if (v) return v as NonNullable<T>;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${(last as Error).message})` : ""}${opts.logs ? `\n--- logs ---\n${opts.logs()}` : ""}`);
    await sleep(50);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** PIDs whose command line matches, via /usr/bin/pgrep. */
export function pgrep(pattern: string): number[] {
  try {
    return execFileSync("/usr/bin/pgrep", ["-f", pattern], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

/** Signal a whole process group. Never with a bad pid: kill(-0) would hit the test runner's own group. */
function killGroup(pid: number | undefined, sig: NodeJS.Signals) {
  if (!Number.isInteger(pid) || pid! <= 1) return;
  try {
    process.kill(-pid!, sig);
  } catch {
    /* already gone */
  }
}

export interface Proc {
  child: ChildProcess;
  pid: number;
  logs(): string;
  exited: Promise<void>;
  /** Freeze and thaw the process (SIGSTOP/SIGCONT); children it started keep running. */
  pause(): void;
  resume(): void;
}

const sandboxes = new Set<Sandbox>();
function disposeAllNow() {
  for (const s of sandboxes) s.disposeNow();
}
// a last resort when a test file is torn down without its after() hooks (runner timeout, Ctrl-C)
process.on("exit", disposeAllNow);
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    disposeAllNow();
    process.exit(sig === "SIGTERM" ? 143 : 130);
  });
}

const CLAUDE_STUB = (turnsFile: string, runsFile: string) => `#!${process.execPath}
// Stands in for Claude Code. Speaks just enough stream-json; records each turn it is given.
const fs = require("node:fs");
const readline = require("node:readline");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
if (!argv.includes("--input-format")) {
  // a task on an outpost's claude harness: recorded in runs.jsonl; "STUB-EDIT <file> <line>" in its prompt appends that
  // line to that file (relative to its cwd), so a test can see where a task's edits land
  const prompt = argv[argv.indexOf("-p") + 1] || "";
  fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
  const edit = prompt.match(/STUB-EDIT (\\S+) (.+)/);
  if (edit) fs.appendFileSync(edit[1], edit[2] + "\\n");
  say({ type: "system", subtype: "init" });
  say({ type: "result", subtype: "success", is_error: false, result: "stub task result" });
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify({ started: process.pid }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  fs.appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify({ turn: text }) + "\\n");
  say({ type: "system", subtype: "init" });
  say({ type: "assistant", message: { content: [{ type: "text", text: "stub reply" }] } });
  say({ type: "result", subtype: "success", is_error: false, result: "stub reply" });
}).on("close", () => process.exit(0));
`;

const CODEX_STUB = `#!/bin/sh
case "$*" in *--version*) echo "0.0.0 (stub)"; exit 0;; esac
exit 1
`;

const SIGNAL_STUB = (startsFile: string) => `#!${process.execPath}
// Stands in for signal-cli: records how it was started and stays alive until signalled.
require("node:fs").appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n");
setInterval(() => {}, 60000);
`;

const TERMUX_STUB = (callsFile: string, modeFile: string, contacts: unknown) => `#!${process.execPath}
// Stands in for a termux-* command: records exactly what it was given. Contacts no device and sends nothing.
const fs = require("node:fs");
const cmd = require("node:path").basename(process.argv[1]);
const argv = process.argv.slice(2);
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ cmd, argv, stdin }) + "\\n");
let modes = {};
try { modes = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8")); } catch {}
const mode = modes[cmd];
if (mode === "hang") setInterval(() => {}, 60000);
else if (mode === "permission") console.log(JSON.stringify({ error: "Please grant the following permission to use this command: android.permission.SEND_SMS" }));
else if (mode === "fail") { console.error("stub failure for " + argv.join(" ")); process.exit(3); }
else if (cmd === "termux-contact-list") console.log(JSON.stringify(${JSON.stringify(contacts)}));
else if (cmd === "termux-battery-status") console.log(JSON.stringify({ percentage: 77, status: "CHARGING", plugged: "PLUGGED_USB", temperature: 30 }));
`;

/** Preloaded into each process: on SIGUSR2, write the names of its environment variables to a file. */
const ENV_DUMP = (dumpFile: string) => `import fs from "node:fs";
process.on("SIGUSR2", () => fs.writeFileSync(${JSON.stringify(dumpFile)} + process.pid, JSON.stringify(Object.keys(process.env))));
`;

export class Sandbox {
  readonly root = tempDir();
  readonly token = crypto.randomBytes(24).toString("hex");
  readonly dataDir = path.join(this.root, "data");
  readonly secretsDir = path.join(this.root, "secrets");
  readonly home = path.join(this.root, "home");
  readonly work = path.join(this.root, "work");
  readonly bin = path.join(this.root, "bin");
  readonly idFile = path.join(this.root, "outpost-id");
  readonly turnsFile = path.join(this.root, "turns.jsonl");
  /** Every claude task run of the stub (not the brain's turns): its argv and cwd. */
  readonly runsFile = path.join(this.root, "runs.jsonl");
  readonly signalStartsFile = path.join(this.root, "signal-starts.jsonl");
  readonly signalBin = path.join(this.bin, "signal-cli");
  private preload = path.join(this.root, "env-dump.mjs");
  private dumpPrefix = path.join(this.root, "env-");
  private procs = new Set<Proc>();
  port = 0;
  private devUiPort = 0;

  constructor() {
    for (const d of [this.dataDir, this.home, this.work, this.bin]) fs.mkdirSync(d);
    fs.mkdirSync(this.secretsDir, { mode: 0o700 });
    const script = (name: string, body: string) => fs.writeFileSync(path.join(this.bin, name), body, { mode: 0o755 });
    script("claude", CLAUDE_STUB(this.turnsFile, this.runsFile));
    script("codex", CODEX_STUB);
    script("signal-cli", SIGNAL_STUB(this.signalStartsFile));
    fs.writeFileSync(this.preload, ENV_DUMP(this.dumpPrefix));
    sandboxes.add(this);
  }

  /** The fake account that makes HQ start its signal-cli daemon. */
  linkFakeSignalAccount() {
    fs.writeFileSync(path.join(this.secretsDir, "signal.json"), JSON.stringify({ number: "+15550000000", linkedAt: Date.now() }), { mode: 0o600 });
  }

  private baseEnv(): NodeJS.ProcessEnv {
    return {
      PATH: `${this.bin}:/usr/bin:/bin`,
      HOME: this.home,
      TMPDIR: os.tmpdir(),
      LANG: "en_US.UTF-8",
      HQ_NO_DOTENV: "1",
      // a task with no cwd runs in the outpost's own folder, inside this repo: no test may snapshot or merge into the real
      // checkout (task-isolation.test.ts turns it back on, against a temp repo)
      HQ_ISOLATE: "0",
    };
  }

  /**
   * Environment variables a running process has that the sandbox didn't give it: anything here came from somewhere
   * else, such as the repo's .env. Excepted: what macOS (__CF_USER_TEXT_ENCODING) and libvips, loaded through
   * kokoro-js (VIPSHOME), set for themselves.
   */
  async unexpectedEnv(proc: Proc): Promise<string[]> {
    const allowed = new Set([...Object.keys(this.hqEnv()), ...Object.keys(this.outpostEnv()), "__CF_USER_TEXT_ENCODING", "VIPSHOME"]);
    return (await this.envOf(proc)).filter((k) => !allowed.has(k));
  }

  private hqEnv(): NodeJS.ProcessEnv {
    return {
      ...this.baseEnv(),
      HQ_PORT: String(this.port),
      HQ_HOST: "127.0.0.1",
      HQ_TOKEN: this.token,
      HQ_DATA_DIR: this.dataDir,
      HQ_SECRETS_DIR: this.secretsDir,
      HQ_EMBED_OUTPOST: "0",
      HQ_DEV_UI_PORT: String(this.devUiPort),
      ...(process.env.GARTH_STEER ? { GARTH_STEER: process.env.GARTH_STEER } : {}),
      GARTH_BRAIN: "claude-code",
      GARTH_CLAUDE_BIN: path.join(this.bin, "claude"),
      GARTH_CODEX_BIN: path.join(this.bin, "codex"),
      GARTH_ANTIGRAVITY_HOME: path.join(this.home, "antigravity"),
      GARTH_TTS: "browser", // no model download
      GARTH_STT: "off", // no model download
      SIGNAL_CLI_BIN: this.signalBin,
    };
  }

  private outpostEnv(): NodeJS.ProcessEnv {
    return {
      ...this.baseEnv(),
      HQ_URL: `ws://127.0.0.1:${this.port}/ws/outpost`,
      HQ_TOKEN: this.token,
      OUTPOST_NAME: "test-outpost",
      OUTPOST_ID_FILE: this.idFile,
    };
  }

  /** The last line of defence: nothing starts unless it is plainly pointed at this sandbox. */
  private assertIsolated(env: NodeJS.ProcessEnv) {
    const inside = (p?: string) => !!p && p.startsWith(this.root + path.sep);
    const fail = (why: string) => {
      throw new Error(`refusing to start a test process: ${why}`);
    };
    if (!Number.isInteger(this.port) || this.port <= 0 || this.port === REAL_HQ_PORT) fail(`bad port ${this.port}`);
    if (env.HQ_NO_DOTENV !== "1") fail("HQ_NO_DOTENV is not set");
    if (!inside(env.HOME)) fail("HOME is outside the sandbox");
    if (!env.HQ_TOKEN || env.HQ_TOKEN !== this.token) fail("not the sandbox's token");
    if (env.HQ_URL !== undefined && !env.HQ_URL.includes(`127.0.0.1:${this.port}/`)) fail("HQ_URL is not the sandbox's HQ");
    if (env.HQ_URL === undefined) {
      if (env.HQ_PORT !== String(this.port)) fail("HQ_PORT is not the sandbox's");
      if (!inside(env.HQ_DATA_DIR)) fail("HQ_DATA_DIR is outside the sandbox");
      if (!inside(env.HQ_SECRETS_DIR)) fail("HQ_SECRETS_DIR is outside the sandbox");
      if (!inside(env.GARTH_CLAUDE_BIN)) fail("GARTH_CLAUDE_BIN is outside the sandbox");
      if (!inside(env.SIGNAL_CLI_BIN)) fail("SIGNAL_CLI_BIN is outside the sandbox");
    } else if (!inside(env.OUTPOST_ID_FILE)) fail("OUTPOST_ID_FILE is outside the sandbox");
    if (env.OUTPOST_LOCAL) fail("a test outpost must not claim to be hq-local");
    if (env.PATH !== `${this.bin}:/usr/bin:/bin`) fail("PATH could reach a real harness");
  }

  private start(cwd: string, env: NodeJS.ProcessEnv, args = ["--import", "tsx", "--import", this.preload, "src/index.ts"]): Proc {
    this.assertIsolated(env);
    return this.launch(cwd, env, args);
  }

  // ── the phone client (scripts/phone-outpost.mjs): stub termux-* commands, a temp $HOME, and no HQ_TOKEN ──

  readonly phoneBin = path.join(this.root, "phone-bin");
  readonly phoneHome = path.join(this.root, "phone-home");
  readonly phoneDir = path.join(this.phoneHome, ".hq-phone");
  private termuxCallsFile = path.join(this.root, "termux-calls.jsonl");
  private termuxModeFile = path.join(this.root, "termux-mode.json");

  /** Stub termux-* commands that record exactly what they receive, plus `pkg` and `node`. omit: leave these out. */
  installTermuxStubs(contacts: Array<{ name: string; number: string }> = [], omit: string[] = []) {
    fs.mkdirSync(this.phoneBin, { recursive: true });
    fs.mkdirSync(this.phoneHome, { recursive: true });
    const stub = TERMUX_STUB(this.termuxCallsFile, this.termuxModeFile, contacts);
    for (const c of ["termux-sms-send", "termux-telephony-call", "termux-contact-list", "termux-battery-status", "termux-wake-lock"]) {
      if (!omit.includes(c)) fs.writeFileSync(path.join(this.phoneBin, c), stub, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(this.phoneBin, "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    // pkg: records its arguments and "installs" termux-api by putting the stub in place
    const smsStub = path.join(this.phoneBin, "termux-sms-send");
    fs.writeFileSync(path.join(this.root, "termux-stub-source"), stub, { mode: 0o755 });
    fs.writeFileSync(path.join(this.phoneBin, "pkg"), `#!/bin/sh\necho "pkg $*" >> ${JSON.stringify(path.join(this.root, "pkg-calls"))}\ncp ${JSON.stringify(path.join(this.root, "termux-stub-source"))} ${JSON.stringify(smsStub)}\n`, { mode: 0o755 });
  }

  /** How each stub should behave: "hang", "permission" or "fail"; anything else is the normal answer. */
  setTermuxMode(modes: Record<string, string>) {
    fs.writeFileSync(this.termuxModeFile, JSON.stringify(modes));
  }

  termuxCalls(): Array<{ cmd: string; argv: string[]; stdin: string }> {
    if (!fs.existsSync(this.termuxCallsFile)) return [];
    return fs.readFileSync(this.termuxCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  pkgCalls(): string[] {
    const f = path.join(this.root, "pkg-calls");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n") : [];
  }

  private phoneEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env = { PATH: `${this.phoneBin}:/usr/bin:/bin`, HOME: this.phoneHome, TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8", ...extra };
    if (!env.HOME.startsWith(this.root + path.sep) || !env.PATH.startsWith(this.phoneBin + ":") || "HQ_TOKEN" in env) throw new Error("refusing to start a phone client outside the sandbox");
    return env;
  }

  /** The real client against a URL in this test, with url and token files as the installer would write them. */
  startPhoneClient(url: string, token: string, extra: NodeJS.ProcessEnv = {}): Proc {
    if (!url.startsWith("ws://127.0.0.1:") || url.includes(`:${REAL_HQ_PORT}/`)) throw new Error(`refusing to point a phone client at ${url}`);
    fs.mkdirSync(this.phoneDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.phoneDir, "url"), url + "\n", { mode: 0o600 });
    fs.writeFileSync(path.join(this.phoneDir, "token"), token + "\n", { mode: 0o600 });
    return this.launch(".", this.phoneEnv({ HQ_PHONE_NAME: "Test Pixel", ...extra }), [path.join(repoRoot, "scripts/phone-outpost.mjs")]);
  }

  /** Run the pairing command with a shell, as Termux would, in this sandbox's phone environment. */
  async runPhoneCommand(command: string, extra: NodeJS.ProcessEnv = {}) {
    if (!command.includes("http://127.0.0.1:") || command.includes(`:${REAL_HQ_PORT}/`)) throw new Error(`refusing to run ${command}`);
    const proc = this.launch(".", this.phoneEnv(extra), ["-e", `require("node:child_process").execFileSync("/bin/sh", ["-c", ${JSON.stringify(command)}], { stdio: "inherit" })`]);
    await proc.exited;
    return { code: proc.child.exitCode, logs: proc.logs() };
  }

  private launch(cwd: string, env: NodeJS.ProcessEnv, args: string[]): Proc {
    // its own process group, so the agents and daemons it starts can be stopped with it, whatever happens to it
    const child = spawn(process.execPath, args, {
      cwd: path.join(repoRoot, cwd),
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const keep = (d: Buffer) => (out = (out + d.toString()).slice(-8000));
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    const proc: Proc = {
      child,
      pid: child.pid!,
      logs: () => out,
      exited: new Promise((r) => child.once("close", () => r())),
      pause: () => void child.kill("SIGSTOP"),
      resume: () => void child.kill("SIGCONT"),
    };
    this.procs.add(proc);
    return proc;
  }

  /** Start HQ (the same port, data and secrets on every call in this sandbox) and wait until it answers. */
  async startHq(extraEnv: NodeJS.ProcessEnv = {}): Promise<Proc> {
    if (!this.port) {
      this.port = await freePort();
      this.devUiPort = await freePort(); // found free, left closed
    }
    const hq = this.start("apps/hq", { ...this.hqEnv(), ...extraEnv });
    let gone = false;
    void hq.exited.then(() => (gone = true));
    await waitFor(
      "HQ to answer",
      async () => {
        if (gone) throw new Error("HQ exited during boot");
        return (await this.api("/api/auth")).ok;
      },
      { timeout: 30_000, logs: hq.logs },
    );
    return hq;
  }

  /**
   * Start HQ under the real scripts/supervise.mjs with --hang-watch, as `pnpm dev` does, and wait until it answers.
   * Its --root is this sandbox (so the crash log lands in the sandbox's data dir), and it watches only an empty dir here.
   * opts.entry replaces src/index.ts; opts.bootCheck adds --boot-check.
   */
  async startSupervisedHq(extraEnv: NodeJS.ProcessEnv = {}, opts: { entry?: string; bootCheck?: boolean } = {}): Promise<Proc> {
    if (!this.port) {
      this.port = await freePort();
      this.devUiPort = await freePort();
    }
    const watched = path.join(this.root, "watched");
    fs.mkdirSync(watched, { recursive: true });
    const script = path.join(repoRoot, "scripts/supervise.mjs");
    const proc = this.start("apps/hq", { ...this.hqEnv(), ...extraEnv }, [script, "--name", "hq", "--entry", opts.entry ?? "src/index.ts", "--watch", watched, "--root", this.root, "--hang-watch", ...(opts.bootCheck ? ["--boot-check"] : [])]);
    await waitFor("supervised HQ to answer", async () => (await this.api("/api/auth")).ok, { timeout: 30_000, logs: proc.logs });
    return proc;
  }

  /** Start HQ under a stand-in for the supervisor, at a path inside this sandbox, and wait until it answers. */
  async startHqUnder(script: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<Proc> {
    if (!script.startsWith(this.root + path.sep)) throw new Error(`refusing to run ${script}: not in this sandbox`);
    if (!this.port) {
      this.port = await freePort();
      this.devUiPort = await freePort();
    }
    const proc = this.start("apps/hq", { ...this.hqEnv(), ...extraEnv }, [script]);
    await waitFor("HQ to answer", async () => (await this.api("/api/auth")).ok, { timeout: 30_000, logs: proc.logs });
    return proc;
  }

  /** Start a standalone outpost and wait until HQ shows it online. Returns the process and its id. */
  async startOutpost(extraEnv: NodeJS.ProcessEnv = {}): Promise<{ proc: Proc; id: string }> {
    const proc = this.start("apps/outpost", { ...this.outpostEnv(), ...extraEnv });
    const id = await this.outpostOnline(proc);
    return { proc, id };
  }

  /** Start an outpost under the real scripts/supervise.mjs, watching only an empty dir here. The process returned is the supervisor. */
  async startSupervisedOutpost(extraEnv: NodeJS.ProcessEnv = {}): Promise<{ proc: Proc; id: string }> {
    const watched = path.join(this.root, "watched-outpost");
    fs.mkdirSync(watched, { recursive: true });
    const script = path.join(repoRoot, "scripts/supervise.mjs");
    const proc = this.start("apps/outpost", { ...this.outpostEnv(), ...extraEnv }, [script, "--name", "outpost", "--entry", "src/index.ts", "--watch", watched, "--root", this.root]);
    const id = await this.outpostOnline(proc);
    return { proc, id };
  }

  /** Wait until HQ shows this sandbox's outpost online. */
  async outpostOnline(proc: Proc): Promise<string> {
    const o = await waitFor(
      "the outpost to come online",
      async () => (await this.state()).outposts.find((x: { name: string; status: string }) => x.name === "test-outpost" && x.status === "online"),
      { timeout: 30_000, logs: proc.logs },
    );
    return o.id as string;
  }

  /** Ask a process to stop (leader only, as a supervisor would), then force it if it won't. */
  async stop(proc: Proc, sig: NodeJS.Signals = "SIGTERM") {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
    proc.child.kill(sig);
    const forced = setTimeout(() => proc.child.kill("SIGKILL"), 8_000);
    await proc.exited;
    clearTimeout(forced);
  }

  url(p: string) {
    if (!this.port || this.port === REAL_HQ_PORT) throw new Error(`refusing a request to port ${this.port}`);
    return `http://127.0.0.1:${this.port}${p}`;
  }

  /** A request with the sandbox's bearer token. */
  api(p: string, init: RequestInit & { json?: unknown } = {}) {
    const { json, ...rest } = init;
    return fetch(this.url(p), {
      ...rest,
      redirect: "manual",
      ...(json !== undefined ? { method: rest.method ?? "POST", body: JSON.stringify(json) } : {}),
      headers: { authorization: `Bearer ${this.token}`, ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers as Record<string, string> | undefined) },
    });
  }

  /** A request with no credentials. */
  anon(p: string, init: RequestInit = {}) {
    return fetch(this.url(p), { redirect: "manual", ...init });
  }

  async state() {
    const r = await this.api("/api/state");
    if (!r.ok) throw new Error(`/api/state answered ${r.status}`);
    return (await r.json()) as Record<string, any>;
  }

  async task(id: string) {
    return (await this.state()).tasks.find((t: { id: string }) => t.id === id) as Record<string, any> | undefined;
  }

  async taskEvents(id: string) {
    return ((await (await this.api(`/api/tasks/${id}/events`)).json()) as { events: Array<{ type: string; payload: unknown }> }).events;
  }

  /** Dispatch a shell task over the API, as the UI would. */
  async shellTask(outpostId: string, title: string, instruction: string) {
    const r = await this.api("/api/tasks", { json: { title, instruction, outpostId, harness: "shell", cwd: this.work } });
    if (!r.ok) throw new Error(`/api/tasks answered ${r.status}: ${await r.text()}`);
    return (await r.json()) as Record<string, any>;
  }

  /** The turns the stub brain has been given, in order. */
  turns(): string[] {
    if (!fs.existsSync(this.turnsFile)) return [];
    // every turn ends with HQ's "[Local time: …]" line (garth.ts nowStamp); the tests compare what was said
    return fs.readFileSync(this.turnsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).flatMap((e) => (e.turn === undefined ? [] : [(e.turn as string).replace(/\n\n\[Local time: [^\]]*\]$/, "")]));
  }

  /** Every start of the stub brain, whatever it was then asked. */
  brainStarts(): number {
    if (!fs.existsSync(this.turnsFile)) return 0;
    return fs.readFileSync(this.turnsFile, "utf8").split("\n").filter((l) => l.startsWith('{"started"')).length;
  }

  /** Stub signal-cli daemons alive right now, found the way signal.ts's pkill finds them, within this sandbox. */
  signalDaemons(): number[] {
    return pgrep(`${this.signalBin}.*--config ${this.secretsDir}/signal-cli -a .* daemon`);
  }

  signalStarts(): Array<{ pid: number; argv: string[] }> {
    if (!fs.existsSync(this.signalStartsFile)) return [];
    return fs.readFileSync(this.signalStartsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  /** The names of the environment variables a running process really has. */
  async envOf(proc: Proc): Promise<string[]> {
    const f = this.dumpPrefix + proc.pid;
    fs.rmSync(f, { force: true });
    proc.child.kill("SIGUSR2");
    await waitFor("the environment dump", () => fs.existsSync(f) && fs.statSync(f).size > 0);
    return JSON.parse(fs.readFileSync(f, "utf8"));
  }

  /** Stop everything this sandbox started and remove its files. Synchronous, so it also works on the way out. */
  disposeNow() {
    if (!sandboxes.delete(this)) return;
    for (const p of this.procs) {
      killGroup(p.pid, "SIGCONT"); // a frozen process only dies of SIGKILL, but its log pipes want draining
      killGroup(p.pid, "SIGKILL");
    }
    // anything that left its group but still names this sandbox on its command line
    for (const pid of pgrep(this.root)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  /** after() hook: dispose, then give the kernel a moment to reap. */
  async dispose() {
    this.disposeNow();
    await sleep(50);
  }
}

// ── guarding the real system ──────────────────────────────────────────────

/** The operator's real $HOME: os.userInfo reads the password database, so it's right even under a changed $HOME. */
const realHome = os.userInfo().homedir;
const realIdFile = path.join(realHome, ".hq-outpost-id");
const guardFile = path.join(os.tmpdir(), `${runPrefix}guard.json`);

export interface RealDaemon {
  pid: number;
  ppid: number;
}

/** signal-cli daemons not started by any test run, with who started them. */
export function realSignalDaemons(): RealDaemon[] {
  const out: RealDaemon[] = [];
  for (const pid of pgrep("signal-cli.*daemon")) {
    try {
      const line = execFileSync("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }).trim();
      const [, ppid, command] = /^(\d+)\s+(.*)$/s.exec(line) ?? [];
      if (command?.includes("signal-cli") && command.includes(" daemon") && !command.includes("hq-test-")) out.push({ pid, ppid: Number(ppid) });
    } catch {
      /* exited meanwhile */
    }
  }
  return out;
}

const idFileState = () => {
  try {
    const st = fs.statSync(realIdFile);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
};

export interface GuardBaseline {
  daemons: RealDaemon[];
  idFile: ReturnType<typeof idFileState>;
}

export const guard = {
  /** Record the real system's state at the start of the suite. */
  record() {
    const b: GuardBaseline = { daemons: realSignalDaemons(), idFile: idFileState() };
    fs.writeFileSync(guardFile, JSON.stringify(b));
    return b;
  },
  /** What was recorded, if the first test file ran; removes the record. */
  take(): GuardBaseline | null {
    try {
      const b = JSON.parse(fs.readFileSync(guardFile, "utf8")) as GuardBaseline;
      fs.rmSync(guardFile, { force: true });
      return b;
    } catch {
      return null;
    }
  },
  idFileState,
  /**
   * The verdict on a real daemon recorded earlier. If it died while the HQ that started it is still alive, something
   * else killed it: that's the failure this guards against. If its HQ went too, the operator's HQ restarted during
   * the suite (another agent's edit, say), which takes its daemon with it: inconclusive, not a failure.
   */
  daemonVerdict(d: RealDaemon): "alive" | "killed" | "hq-restarted" {
    if (isAlive(d.pid)) return "alive";
    return d.ppid > 1 && isAlive(d.ppid) ? "killed" : "hq-restarted";
  },
};
