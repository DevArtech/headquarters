import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { ClaudeCodeBrain, type ClaudeCodeOptions, type Sink } from "./garth-cc.js";
import {
  contextSize,
  dropPageCache,
  freePort,
  gpuRefusal,
  gpuUsedMb,
  loadConfig,
  ownsPort,
  promptStat,
  ramAvailableMb,
  ramRefusal,
  researchInLab,
  resolveInstall,
  resolveStrata,
  serverArgs,
  sessionName,
  serverEnv,
  storeProcesses,
  strataLaunch,
  strataStat,
  type AnyConfig,
  type Launch,
  type PcConfig,
  type RemoteConfig,
  type Research,
} from "./local-model.js";

/**
 * G.A.R.T.H. on a model running on this PC: Claude Code talking to a local server's Anthropic-style API, with the same
 * tools, prompt and permissions as the Claude Code brain. Off unless GARTH_LOCAL=1. docs/local-brain.md has the rest.
 *
 * The server is Strata serving Gyro-S (or llama.cpp serving Gemma), pinned in apps/hq/local-model.json and run from a
 * store in this distro that only a verifying install writes (local-model.ts), never from hq-lab, where an unattended
 * research agent can write. hq-lab shares this machine's loopback, so before every turn the brain checks that the
 * listener on its port is a socket held by the server process it started, and nothing else. Each start has a fresh
 * port and an API key of its own.
 *
 * Its life: switching a channel to it starts the server cold. When the last channel using it switches away, it's been
 * idle a while, or Headquarters goes down, it is stopped, and Headquarters checks that nothing of it is left: no
 * process from the store, and the GPU's memory back where it was. Anything that goes wrong (a start that fails, a stop
 * that doesn't clear, a turn that crashes) moves the channels on it to the Claude Code brain, through onFailure.
 *
 * A "remote" config (the default since 2026-11-09) is a server on another machine, the DGX Spark: the same life, but
 * started, checked, warmed and stopped through that machine's HQ outpost (RemoteDeps), with a small proxy in
 * Headquarters on loopback between Claude Code and it. The proxy holds the server's real key, which Claude Code never
 * sees, and keeps each start's first full request so the next cold start can replay it to warm the prompt cache.
 */

const START_FALLBACK_MS = 180_000;

/** A failure the brain can't carry on from: Headquarters moves these channels to Claude Code and says why. */
export interface LocalFailure {
  phase: "start" | "stop" | "crash";
  why: string;
  channels: string[];
  /** false if Headquarters couldn't confirm the GPU and memory were given back: something to look into. */
  cleared: boolean;
  /** What was left: processes, GPU figures. */
  detail?: string;
  /** For a remote server: what Claude Code is asked to do when it isn't cleared, in place of the PC's own checks. */
  investigate?: string;
}

/** What an outpost's exec op gives back. */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The proxy on loopback between Claude Code and a remote server: its own port and key; the server's key stays inside it. */
export interface Proxy {
  port: number;
  key: string;
  close(): Promise<void>;
}

/** What a remote config needs of the world: its outpost, and a proxy. Fakes in the tests. */
export interface RemoteDeps {
  online(outpost: string): boolean;
  exec(outpost: string, cmd: string, timeoutMs: number): Promise<ExecResult>;
  readFile(outpost: string, path: string): Promise<string>;
  writeFile(outpost: string, path: string, content: string): Promise<void>;
  /** The server's own /health, straight over the tailnet: no key, no outpost. */
  healthy(baseUrl: string): Promise<boolean>;
  /** A proxy to target that answers only to a key of its own and sends the server's; onMessages sees each /v1/messages body. */
  proxy(target: string, key: string, onMessages: (body: Buffer) => void, efforts?: string[]): Promise<Proxy>;
}

/** The slice of Headquarters' fleet the remote server uses (fleet.ts), set by garth.ts. */
export interface Outposts {
  online(): string[];
  request(outpostId: string, op: "exec" | "fs.read" | "fs.write", args: never, timeoutMs?: number): Promise<unknown>;
}

let outposts: Outposts | undefined;
export function useOutposts(o: Outposts) {
  outposts = o;
}

/** A turn that couldn't run on the local brain. retry: nothing of it ran, so it can go to another brain as it was. */
export class LocalBrainFailed extends Error {
  constructor(
    readonly phase: LocalFailure["phase"],
    message: string,
    readonly retry = phase === "start",
    readonly cancelled = false,
  ) {
    super(message);
  }
}

export interface ClearResult {
  ok: boolean;
  why?: string;
  detail?: string;
  usedMb?: number;
  baselineMb?: number;
  /** A remote server's: what Claude Code is asked to check when it isn't clear. */
  investigate?: string;
}

/** A remote server in use: its config, the proxy in front of it, and the start it belongs to. */
interface RemoteRun {
  config: RemoteConfig;
  proxy: Proxy;
  generation: number;
  /** This start's first full request has been saved for warming. */
  saved: boolean;
  misses: number;
}

/** What `status` says about a remote server (serve-best.sh's one JSON line). */
export interface RemoteStatus {
  state: string;
  ready?: boolean;
  base_url?: string;
  model?: string;
  mem_available_gib?: number;
}

export function parseStatus(r: ExecResult): RemoteStatus {
  const line = r.stdout.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
  try {
    const s = JSON.parse(line ?? "");
    if (typeof s?.state === "string") return s;
  } catch {
    /* below */
  }
  throw new Error(`its status said nothing readable (exit ${r.code}${tail(r.stderr)})`);
}

const tail = (s: string) => {
  const l = s.trim().split("\n").slice(-2).join(" ").slice(-300);
  return l ? `: ${l}` : "";
};

/** Where a remote config's warm-up request is kept on its machine: one file per config entry. */
export const warmPath = (c: RemoteConfig) => `${c.warmDir.replace(/\/$/, "")}/hq-warm-${crypto.createHash("sha256").update(c.id).digest("hex").slice(0, 12)}.json`;

/** What makes a running server stale: the file's text for those on this PC (it names the store's build), the entry itself for a remote one. */
const configKey = (l: { config: AnyConfig; text: string }) => (l.config.kind === "remote" ? JSON.stringify(l.config) : l.text);

/** What Claude Code is asked to do when a remote server's stop can't be confirmed. */
export function investigateRemote(c: RemoteConfig): string {
  const keep = c.protectContainers.join(", ");
  return (
    `Investigate through outpost_exec on outpost ${c.outpost} (${c.machine}): run \`${c.commands.status}\`; if it still says running, run \`${c.commands.stop}\` and check the status again.` +
    (keep ? ` Check with \`docker ps\` that ${keep} is up. Never stop, restart or change ${keep} yourself: if it's down, tell the operator.` : "") +
    " Use nothing there but those commands and read-only ones. Don't start the local model again. Tell the operator briefly what you found and did."
  );
}

/** Everything the server does to the world, so the tests can put fakes in its place. */
export interface ServerDeps {
  loadConfig(): { config: AnyConfig; text: string };
  /** The command for this config on this port; throws if the store doesn't hold what it needs. */
  prepare(config: PcConfig, port: number): Launch;
  /** Why the GPU or memory can't be had now, or nothing. */
  refusal(config: PcConfig): Promise<string | undefined>;
  freePort(): Promise<number>;
  spawn(l: Launch): ChildProcess;
  healthy(port: number): Promise<boolean>;
  ownsPort(pid: number, port: number): { ok: true } | { ok: false; why: string };
  gpuUsedMb(): Promise<number>;
  ramMb(): number;
  /** Processes still running from the store. */
  leftovers(): { pid: number; cmd: string }[];
  kill(pid: number, signal: NodeJS.Signals): void;
  dropCache(files: string[]): Promise<void>;
  research(): Promise<Research>;
  /** New text in a log file since `from`. */
  readLog(file: string, from: number): { text: string; size: number };
  sleep(ms: number): Promise<void>;
  /** Strata's slot API on this start: save or restore the conversation it holds, to or from `name` in its slot path. */
  session?(port: number, key: string, action: "save" | "restore", name: string): Promise<{ ok: boolean; text: string }>;
  /** For remote configs: the outpost and the proxy. */
  remote?: RemoteDeps;
  timing: {
    stopGraceMs: number; // SIGTERM to SIGKILL
    killWaitMs: number;
    clearWaitMs: number; // how long the GPU has to give its memory back
    clearPollMs: number;
    healthPollMs: number;
    watchMs: number;
    idleMs: number;
    /** GPU memory over the level before the start that still counts as given back. */
    gpuSlackMb: number;
  };
}

async function realHealthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

const newKey = () => crypto.randomBytes(24).toString("base64url");
const SETPRIV = fs.existsSync("/usr/bin/setpriv") ? ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--"] : [];

/** llama.cpp's command for a config: as before, with the key in its environment and tied to Headquarters as Strata is. */
function llamaLaunch(config: AnyConfig & { kind: "llama" }, port: number): Launch {
  const install = resolveInstall(config);
  const key = newKey();
  const [cmd, ...args] = [...SETPRIV, install.server, ...serverArgs(config, install, port)];
  return { cmd, args, env: { ...serverEnv(config, install), LLAMA_ARG_API_KEY: key }, key, files: [install.model, ...(install.draft ? [install.draft] : [])] };
}

const sameKey = (a: string | undefined, b: string) => !!a && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const HOP = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "content-length", "authorization", "x-api-key"]);

/**
 * The proxy: loopback only, a key of its own (hq-lab shares this loopback), the server's key added on the way out, the
 * reply streamed back as it comes. Request bodies are buffered (they're a few hundred KB at most) so onMessages can
 * read them; nothing of them or of the keys is logged.
 */
/**
 * A server's chat template may accept only some reasoning efforts (Qwen3.8 on SGLang: xhigh, medium, low) and answer
 * 500 to the rest, and Claude Code sends "high". With `efforts`, any other level in output_config.effort or
 * reasoning_effort becomes "medium" (or the first level it accepts, if it has no medium). Anything unreadable goes through as it is.
 */
export function fitEffort(body: Buffer, efforts?: string[]): Buffer {
  if (!efforts?.length || !body.length) return body;
  try {
    const j = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    const to = efforts.includes("medium") ? "medium" : efforts[0];
    let changed = false;
    const fix = (o: Record<string, unknown> | undefined, k: string) => {
      if (o && typeof o[k] === "string" && !efforts.includes(o[k] as string)) (o[k] = to), (changed = true);
    };
    fix(j, "reasoning_effort");
    fix(j.output_config as Record<string, unknown> | undefined, "effort");
    return changed ? Buffer.from(JSON.stringify(j)) : body;
  } catch {
    return body;
  }
}

export async function startProxy(target: string, key: string, onMessages: (body: Buffer) => void, efforts?: string[]): Promise<Proxy> {
  const own = newKey();
  const t = new URL(target);
  const srv = http.createServer((req, res) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const given = bearer ?? (typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined);
    if (!sameKey(given, own)) {
      res.writeHead(401, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "not this proxy's key" } }));
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = fitEffort(Buffer.concat(chunks), efforts);
      if (req.method === "POST" && /^\/v1\/messages(\?|$)/.test(req.url ?? "")) {
        try {
          onMessages(body);
        } catch {
          /* only warming is lost */
        }
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers[k] = v;
      headers.authorization = `Bearer ${key}`;
      headers["content-length"] = body.length;
      const up = http.request({ host: t.hostname, port: t.port || 80, method: req.method, path: req.url, headers }, (ur) => {
        const back: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k) && v !== undefined) back[k] = v;
        res.writeHead(ur.statusCode ?? 502, back);
        ur.pipe(res);
      });
      up.on("error", (e) => {
        if (res.headersSent) return void res.destroy();
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `the local model's server can't be reached: ${e.message}` } }));
      });
      res.on("close", () => {
        if (!res.writableFinished) up.destroy(); // Claude Code went: the server stops generating for nobody
      });
      up.end(body);
    });
  });
  srv.requestTimeout = 0; // a long turn streams for minutes
  await new Promise<void>((resolve, reject) => (srv.once("error", reject), srv.listen(0, "127.0.0.1", () => resolve())));
  return {
    port: (srv.address() as { port: number }).port,
    key: own,
    close: () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections();
      }),
  };
}

function realRemote(): RemoteDeps {
  const fleet = () => {
    if (!outposts) throw new Error("Headquarters' fleet isn't connected to the local brain yet");
    return outposts;
  };
  const call = (id: string, op: "exec" | "fs.read" | "fs.write", args: object, ms: number) => fleet().request(id, op, args as never, ms);
  return {
    online: (id) => !!outposts?.online().includes(id),
    exec: async (id, cmd, ms) => {
      const r = (await call(id, "exec", { cmd, timeoutMs: ms }, ms + 10_000)) as Partial<ExecResult>;
      return { code: Number.isInteger(r?.code) ? Number(r.code) : 1, stdout: String(r?.stdout ?? ""), stderr: String(r?.stderr ?? "") };
    },
    readFile: async (id, p) => String(((await call(id, "fs.read", { path: p, maxBytes: 4096 }, 20_000)) as { content?: string })?.content ?? ""),
    writeFile: async (id, p, content) => void (await call(id, "fs.write", { path: p, content }, 30_000)),
    healthy: async (url) => {
      try {
        return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(20_000) })).ok;
      } catch {
        return false;
      }
    },
    proxy: startProxy,
  };
}

export function realDeps(): ServerDeps {
  return {
    remote: realRemote(),
    loadConfig: () => loadConfig(),
    prepare: (config, port) => (config.kind === "strata" ? strataLaunch(config, resolveStrata(config), port, newKey()) : llamaLaunch(config, port)),
    refusal: async (config) => (await gpuRefusal(config.vramMb)) ?? (config.kind === "strata" ? ramRefusal(config.ramMb) : undefined),
    freePort,
    spawn: (l) => spawn(l.cmd, l.args, { cwd: l.cwd, env: l.env, stdio: ["ignore", "pipe", "pipe"], detached: true }),
    healthy: realHealthy,
    ownsPort: (pid, port) => ownsPort(pid, port),
    gpuUsedMb,
    ramMb: () => ramAvailableMb(),
    leftovers: () => storeProcesses(),
    kill: (pid, sig) => process.kill(pid, sig),
    dropCache: dropPageCache,
    research: researchInLab,
    readLog: (file, from) => {
      try {
        const size = fs.statSync(file).size;
        if (size <= from) return { text: "", size };
        const fd = fs.openSync(file, "r");
        try {
          const len = Math.min(size - from, 1 << 20);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, size - len);
          return { text: buf.toString(), size };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return { text: "", size: from };
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    session: async (port, key, action, name) => {
      const r = await fetch(`http://127.0.0.1:${port}/slots/0?action=${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}` },
        body: JSON.stringify({ filename: name }),
        signal: AbortSignal.timeout(60_000),
      });
      return { ok: r.ok, text: (await r.text()).slice(0, 300) };
    },
    timing: {
      stopGraceMs: 20_000,
      killWaitMs: 5_000,
      clearWaitMs: 30_000,
      clearPollMs: 1_000,
      healthPollMs: 1_000,
      watchMs: 60_000,
      idleMs: Number(process.env.GARTH_LOCAL_IDLE_MIN ?? 15) * 60_000,
      gpuSlackMb: 512,
    },
  };
}

type ExitListener = (generation: number, why: string, crashed: boolean) => void;

const quiet: Sink = { delta() {}, message() {}, activity() {}, alive() {} };
const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

/** One server for all channels: up from the first channel's switch to the local brain until the last one leaves. */
export class LocalServer {
  private proc: ChildProcess | null = null;
  private upProc: ChildProcess | null = null; // the process once its start succeeded: before that, its exit is the start's to report
  private wasUp: ChildProcess | null = null; // upProc as it was when stop() began
  private port = 0;
  private key = "";
  private launch?: Launch;
  private configText = "";
  private ctx = 0;
  private baselineMb = NaN;
  private starting: Promise<void> | null = null;
  private stopping: Promise<ClearResult> | null = null;
  private idle?: NodeJS.Timeout;
  private watch?: NodeJS.Timeout;
  private inFlight = 0;
  private yieldWhenIdle = "";
  private listeners = new Set<ExitListener>();
  private stopReason = "";
  private logAt = 0;
  private out = "";
  /** A remote server in use (a "remote" config): up, our proxy in front of it. */
  private remote: RemoteRun | null = null;
  /** A remote start under way, so leaving can cancel it. */
  private remoteStarting: { cancelled: boolean } | null = null;
  private bootCheck?: NodeJS.Timeout;
  /** The channels on the local brain that have asked for it since it last failed. */
  readonly users = new Set<string>();
  generation = 0;
  /** Set by Headquarters (garth.ts): where failures go. Without it they're only logged. */
  onFailure?: (f: LocalFailure) => void;

  constructor(private deps: ServerDeps) {}

  url() {
    return `http://127.0.0.1:${this.remote ? this.remote.proxy.port : this.port}`;
  }

  /** What Claude Code sends: the proxy's own key for a remote server, never the server's. */
  apiKey() {
    return this.remote ? this.remote.proxy.key : this.key;
  }

  get running() {
    return !!this.proc || !!this.remote;
  }

  /** Told whenever a server process goes, with which start it was, and whether it went by itself. */
  onExit(fn: ExitListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** A channel switched to the local brain: start now, cold. A failure goes to onFailure, as for any start. */
  async acquire(channelId: string, sink: Sink = quiet): Promise<boolean> {
    try {
      await this.ensure(channelId, sink);
      return true;
    } catch {
      return false;
    }
  }

  /** A channel left the local brain. Once none is left, the server stops, and a stop that doesn't clear is a failure. */
  async release(channelId: string): Promise<ClearResult> {
    this.users.delete(channelId);
    if (this.users.size) return { ok: true };
    if (this.starting) {
      const s = this.starting;
      this.cancelStart();
      await s.catch(() => {});
    }
    return this.stopAndCheck("no channel uses it now", [channelId]);
  }

  /** Before each turn: our server, up, on the current config, and alone on its port. Throws LocalBrainFailed if any of that can't be had. */
  async ensure(channelId: string, sink: Sink) {
    this.users.add(channelId);
    this.touch();
    if (this.stopping) await this.stopping;
    if (this.starting) await this.starting;
    if (this.running && !this.inFlight && this.configChanged()) {
      const r = await this.stop("its config changed");
      if (!r.ok) {
        this.fail({ phase: "stop", why: r.why!, channels: [...this.users], cleared: false, detail: r.detail, investigate: r.investigate });
        throw new LocalBrainFailed("stop", `the local model didn't clear when its config changed: ${r.why}`, true);
      }
    }
    if (!this.running) {
      this.starting ??= this.start(sink).finally(() => (this.starting = null));
      await this.starting;
    }
    await this.verify();
  }

  begin() {
    this.inFlight++;
  }

  end() {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.touch();
    this.readStats();
    if (!this.inFlight && this.yieldWhenIdle) void this.stopAndCheck(this.yieldWhenIdle, [...this.users]);
  }

  /**
   * Give the GPU back once nobody has used it for a while. Each turn pushes this along. The next turn starts it again.
   * A start still under way when it fires pushes it along too: stopping then would find nothing yet (a remote one) or
   * kill the start (a local one), and either way leave no timer behind, so the server would stay up for good.
   */
  touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void (this.inFlight || this.starting ? this.touch() : this.stopAndCheck("it was idle", [...this.users])), this.deps.timing.idleMs);
    this.idle.unref?.();
  }

  /** Stop and clear: the server's process group, anything else from the store, the page cache, and the GPU checked. */
  stop(why = "it was stopped"): Promise<ClearResult> {
    clearTimeout(this.idle);
    clearInterval(this.watch);
    this.yieldWhenIdle = "";
    if (this.stopping) return this.stopping;
    if (this.remote) {
      const run = this.remote;
      this.remote = null;
      this.stopReason = why;
      void run.proxy.close();
      for (const l of this.listeners) l(run.generation, why, false);
      this.stopping = this.remoteClear(run.config, why).finally(() => (this.stopping = null));
      return this.stopping;
    }
    const p = this.proc;
    this.proc = null;
    this.wasUp = this.upProc;
    this.upProc = null;
    if (!p) return Promise.resolve({ ok: true });
    this.stopReason = why;
    // a server that came up, stopped between turns for an ordinary reason: its conversation is kept for the next start
    const keep = this.wasUp === p && !this.inFlight && !/port/.test(why);
    this.stopping = (keep ? this.saveSession() : Promise.resolve())
      .then(() => this.clear(p))
      .finally(() => (this.stopping = null));
    return this.stopping;
  }

  /**
   * The saved conversation (Strata's slot file) lets the first turn after a cold start resume from the end of the
   * system prompt: about 1.5 s instead of 12 s for a 16K-token prompt. A failure only costs that; it never fails a
   * start or a stop. The file name is tied to the config's text, so files of other builds are deleted, not offered.
   */
  private async saveSession() {
    const l = this.launch;
    if (!l?.session || !this.deps.session) return;
    const t0 = Date.now();
    try {
      const r = await this.deps.session(this.port, this.key, "save", l.session.name);
      console.log(`[garth-local] conversation ${r.ok ? `saved in ${Date.now() - t0} ms` : `not saved: ${r.text}`}`);
      if (!r.ok) fs.rmSync(`${l.session.dir}/${l.session.name}`, { force: true });
    } catch (e) {
      console.warn(`[garth-local] conversation not saved: ${(e as Error).message}`);
    }
  }

  private async restoreSession(l: Launch) {
    if (!l.session || !this.deps.session) return;
    try {
      for (const f of fs.readdirSync(l.session.dir)) if (/^garth-[0-9a-f]{16}\.bin$/.test(f) && f !== l.session.name) fs.rmSync(`${l.session.dir}/${f}`, { force: true });
    } catch {
      /* no folder yet */
    }
    if (!fs.existsSync(`${l.session.dir}/${l.session.name}`)) return;
    const t0 = Date.now();
    try {
      const r = await this.deps.session(this.port, this.key, "restore", l.session.name);
      console.log(`[garth-local] conversation ${r.ok ? `restored in ${Date.now() - t0} ms` : `not restored: ${r.text}`}`);
      if (!r.ok) fs.rmSync(`${l.session.dir}/${l.session.name}`, { force: true });
    } catch (e) {
      console.warn(`[garth-local] conversation not restored: ${(e as Error).message}`);
    }
  }

  /** On exit: synchronous, no GPU left held by a server nobody can reach. The next boot's sweep catches the rest. */
  killNow() {
    // a remote server is left up: the next Headquarters adopts it, or stops it once idle (sweep). Only the proxy goes, with us.
    void this.remote?.proxy.close();
    const p = this.proc ?? this.upProc;
    if (p?.pid && alive(p)) this.signalGroup(p.pid, "SIGKILL");
    try {
      for (const l of this.deps.leftovers()) this.deps.kill(l.pid, "SIGKILL");
    } catch {
      /* going down anyway */
    }
  }

  /** At boot: anything from the store an earlier Headquarters left running (it went down by SIGKILL, say). Stopped, and returned. */
  sweep(): { pid: number; cmd: string }[] {
    this.armBootCheck();
    const left = this.deps.leftovers();
    for (const l of left) {
      try {
        this.deps.kill(l.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    return left;
  }

  /** A turn on a channel failed by itself: reported as the server's own failures are. */
  fail(f: LocalFailure) {
    for (const c of f.channels) this.users.delete(c);
    if (!f.channels.length && f.cleared) return;
    console.warn(`[garth-local] ${f.phase} failed: ${f.why}${f.detail ? ` (${f.detail})` : ""}`);
    try {
      this.onFailure?.(f);
    } catch (e) {
      console.error("[garth-local] reporting a failure:", e);
    }
  }

  private async stopAndCheck(why: string, channels: string[]): Promise<ClearResult> {
    const r = await this.stop(why);
    if (!r.ok) this.fail({ phase: "stop", why: r.why!, channels, cleared: false, detail: r.detail, investigate: r.investigate });
    return r;
  }

  private cancelStart() {
    if (this.remoteStarting) {
      this.remoteStarting.cancelled = true; // the start stops itself at its next step, and stops what it started
      return;
    }
    const p = this.proc;
    this.proc = null;
    this.stopReason = "it was stopped while starting";
    if (p) this.stopping = this.clear(p).finally(() => (this.stopping = null));
  }

  private signalGroup(pid: number, sig: NodeJS.Signals) {
    try {
      this.deps.kill(-pid, sig); // spawned detached: its group is its own, the engine with it
    } catch {
      try {
        this.deps.kill(pid, sig);
      } catch {
        /* gone */
      }
    }
  }

  private exited(p: ChildProcess, ms: number): Promise<boolean> {
    if (!alive(p)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(!alive(p)), ms);
      p.once("exit", () => (clearTimeout(t), resolve(true)));
    });
  }

  /**
   * Everything of a start gone: SIGTERM to its process group (the server, and Strata's engine under it), SIGKILL if it
   * lingers, SIGKILL to anything else still running from the store, its files' page cache given back, and the GPU's
   * memory back within gpuSlackMb of where it was before the start. ok only if all of that is so.
   */
  private async clear(p: ChildProcess | null): Promise<ClearResult> {
    const d = this.deps;
    const t = d.timing;
    if (p?.pid && alive(p)) {
      this.signalGroup(p.pid, "SIGTERM");
      if (!(await this.exited(p, t.stopGraceMs))) {
        this.signalGroup(p.pid, "SIGKILL");
        await this.exited(p, t.killWaitMs);
      }
    }
    let left = d.leftovers();
    if (left.length) {
      for (const l of left) {
        try {
          d.kill(l.pid, "SIGKILL");
        } catch {
          /* gone meanwhile */
        }
      }
      await d.sleep(t.killWaitMs);
      left = d.leftovers();
    }
    if (this.launch) await d.dropCache(this.launch.files).catch(() => {});
    const baseline = this.baselineMb;
    const limit = (Number.isFinite(baseline) ? baseline : 0) + t.gpuSlackMb;
    let used = await d.gpuUsedMb();
    for (let waited = 0; !(used <= limit) && waited < t.clearWaitMs; waited += t.clearPollMs) {
      await d.sleep(t.clearPollMs);
      used = await d.gpuUsedMb();
    }
    const gpu = Number.isFinite(used) ? `GPU ${used} MiB in use, ${Number.isFinite(baseline) ? `${baseline} MiB before it started` : "its level before the start unknown"}` : "the GPU's memory couldn't be read";
    const ram = `${(d.ramMb() / 1024).toFixed(1)} GB of memory free`;
    const problems: string[] = [];
    if (left.length) problems.push(`${left.length} process${left.length === 1 ? "" : "es"} from the store still running (${left.map((l) => `pid ${l.pid}: ${l.cmd}`).join("; ")})`);
    if (!(used <= limit)) problems.push(Number.isFinite(used) ? `the GPU still has ${Math.round(used - (Number.isFinite(baseline) ? baseline : 0))} MiB more in use than before it started` : "the GPU's memory couldn't be read to check it was given back");
    const detail = `${gpu}; ${ram}`;
    console.log(`[garth-local] stopped (${this.stopReason || "cleared"}): ${detail}${problems.length ? `; NOT clear: ${problems.join("; ")}` : ""}`);
    return problems.length ? { ok: false, why: problems.join("; "), detail, usedMb: used, baselineMb: baseline } : { ok: true, detail, usedMb: used, baselineMb: baseline };
  }

  private configChanged() {
    try {
      return configKey(this.deps.loadConfig()) !== this.configText;
    } catch {
      return false; // a broken edit to the config doesn't take down a server that works; the next start reports it
    }
  }

  private async verify() {
    if (this.remote) return this.verifyRemote(this.remote);
    const p = this.proc;
    if (!p?.pid || !alive(p)) throw new LocalBrainFailed("start", "The local model's server isn't running.");
    const own = this.deps.ownsPort(p.pid, this.port);
    if (own.ok) return;
    const r = await this.stop("its port wasn't its own");
    const why = `${own.why}. Something else may be trying to answer in its place, so I've stopped its server`;
    this.fail({ phase: "start", why, channels: [...this.users], cleared: r.ok, detail: r.ok ? r.detail : `${r.why}; ${r.detail}` });
    throw new LocalBrainFailed("start", `I won't use the local model: ${why}.`);
  }

  /** A start that failed: whatever it left is cleared, every channel on it is reported, and the error comes back to throw. */
  private async startFailed(why: string, p: ChildProcess | null): Promise<LocalBrainFailed> {
    if (p && this.proc === p) this.proc = null;
    this.stopReason = "its start failed";
    const r = p ? await this.clear(p) : { ok: true };
    const msg = r.ok ? why : `${why}. Stopping it didn't clear: ${r.why}`;
    this.fail({ phase: "start", why: msg, channels: [...this.users], cleared: r.ok, detail: r.detail });
    return new LocalBrainFailed("start", `The local model can't start: ${msg}.`);
  }

  private async start(sink: Sink) {
    const d = this.deps;
    let loaded: { config: AnyConfig; text: string };
    try {
      loaded = d.loadConfig();
    } catch (e) {
      throw await this.startFailed(`its config can't be read (${(e as Error).message})`, null);
    }
    const { config, text } = loaded;
    if (config.kind === "remote") return this.startRemote(config, configKey(loaded), sink);
    const refused = await d.refusal(config);
    if (refused) throw await this.startFailed(refused, null);
    this.baselineMb = await d.gpuUsedMb();
    const port = await d.freePort();
    let launch: Launch;
    try {
      launch = d.prepare(config, port);
    } catch (e) {
      throw await this.startFailed((e as Error).message, null);
    }
    if (launch.session) launch.session.name = sessionName(text);
    sink.activity("starting the local model");
    const proc = d.spawn(launch);
    const generation = ++this.generation;
    this.proc = proc;
    this.upProc = null;
    this.port = port;
    this.key = launch.key;
    this.launch = launch;
    this.configText = configKey(loaded);
    this.stopReason = "";
    this.ctx = contextSize(config);
    this.logAt = 0;
    this.out = "";
    let partial = "";
    let prompt = 0;
    const keep = (b: Buffer) => {
      const s = b.toString();
      this.out = (this.out + s).slice(-3000);
      const lines = (partial + s).split("\n");
      partial = lines.pop() ?? "";
      for (const l of lines) {
        const st = promptStat(l); // llama-server's own lines; Strata's are in its engine log (readStats)
        if (st && "prompt" in st) prompt = st.prompt;
        else if (st && prompt) {
          console.log(`[garth-local] prompt ${prompt} tokens, ${st.evaluated} evaluated, ${prompt - st.evaluated} from cache; context ${this.ctx}`);
          if (prompt > this.ctx / 2) console.warn(`[garth-local] the prompt is over half the context (${prompt} of ${this.ctx}): raise it in apps/hq/local-model.json`);
          prompt = 0;
        }
      }
    };
    proc.stdout?.on("data", keep);
    proc.stderr?.on("data", keep);
    let gone = false;
    proc.on("error", (e) => ((gone = true), (this.out += `\n${e.message}`)));
    proc.on("close", (code, signal) => {
      gone = true;
      this.closed(proc, generation, code ?? signal);
    });
    const timeout = config.kind === "strata" ? config.startTimeoutSec * 1000 : START_FALLBACK_MS;
    const t0 = Date.now();
    const cancelled = () => new LocalBrainFailed("start", "The local model was stopped while it was starting.", false, true);
    while (!gone && Date.now() - t0 < timeout) {
      if (this.proc !== proc) throw cancelled();
      if (await d.healthy(port)) {
        if (this.proc !== proc) throw cancelled();
        const refuse = launch.refuse?.(this.engineText());
        if (refuse) throw await this.startFailed(refuse, proc);
        const own = d.ownsPort(proc.pid!, port);
        if (!own.ok) throw await this.startFailed(`its port wasn't its own (${own.why}), so I've stopped it`, proc);
        console.log(`[garth-local] ${config.id} up in ${Math.round((Date.now() - t0) / 1000)} s on 127.0.0.1:${port}`);
        await this.restoreSession(launch);
        if (this.proc !== proc) throw cancelled();
        if (!alive(proc)) throw await this.startFailed(`its server exited while restoring its conversation${this.lastLines()}`, proc);
        this.upProc = proc;
        this.watchServer(proc);
        return;
      }
      sink.alive();
      await d.sleep(d.timing.healthPollMs);
    }
    if (this.proc !== proc && !gone) throw cancelled();
    const last = this.lastLines();
    throw await this.startFailed(gone ? `its server exited while loading${last}` : `it didn't load within ${Math.round(timeout / 1000)} s${last}`, proc);
  }

  // ---------- a remote server ("remote" configs: the DGX Spark) ----------

  private async remoteStatus(c: RemoteConfig): Promise<RemoteStatus> {
    return parseStatus(await this.deps.remote!.exec(c.outpost, c.commands.status, 30_000));
  }

  /** Which of the containers that must never be harmed are up there now, or undefined if that can't be read. */
  private async protectedUp(c: RemoteConfig): Promise<string[] | undefined> {
    if (!c.protectContainers.length) return [];
    try {
      const r = await this.deps.remote!.exec(c.outpost, "docker ps --format '{{.Names}}'", 30_000);
      if (r.code !== 0) return undefined;
      const up = new Set(r.stdout.split("\n").map((s) => s.trim()));
      return c.protectContainers.filter((n) => up.has(n));
    } catch {
      return undefined;
    }
  }

  /**
   * Start a remote server, or adopt one already up: its status through the outpost, `start` if it isn't serving
   * (polling `health` meanwhile), then the checks that it's the server the config names, at the address it names, the
   * protected containers still up, its key read there, our proxy in front of it, and the saved prompt replayed.
   */
  private async startRemote(c: RemoteConfig, key: string, sink: Sink) {
    const d = this.deps;
    const r = d.remote;
    if (!r) throw await this.startFailed("this Headquarters has no way to reach its outposts", null);
    if (!r.online(c.outpost)) throw await this.startFailed(`${c.machine}'s outpost (${c.outpost}) is offline, so its model can't be started there`, null);
    const token = { cancelled: false };
    this.remoteStarting = token;
    this.launch = undefined;
    let started = false;
    let before: string[] | undefined;
    const t0 = Date.now();
    const cancelled = async () => {
      if (started) {
        this.stopReason = "it was stopped while starting";
        this.stopping = this.remoteClear(c, "it was stopped while starting", before).finally(() => (this.stopping = null));
        const cl = await this.stopping;
        if (!cl.ok) this.fail({ phase: "stop", why: cl.why!, channels: [], cleared: false, detail: cl.detail, investigate: cl.investigate });
      }
      return new LocalBrainFailed("start", "The local model was stopped while it was starting.", false, true);
    };
    const failed = async (why: string) => {
      const cl = started ? await this.remoteClear(c, "its start failed", before) : { ok: true as const, detail: undefined, why: undefined, investigate: undefined };
      const msg = cl.ok ? why : `${why}. Stopping it didn't clear: ${cl.why}`;
      this.fail({ phase: "start", why: msg, channels: [...this.users], cleared: cl.ok, detail: cl.detail, investigate: cl.investigate });
      return new LocalBrainFailed("start", `The local model can't start: ${msg}.`);
    };
    const healthy = async () => (await r.exec(c.outpost, c.commands.health, 20_000).catch(() => ({ code: 1 }))).code === 0;
    let proxy: Proxy | undefined;
    try {
      let status: RemoteStatus;
      try {
        status = await this.remoteStatus(c);
      } catch (e) {
        throw await failed(`its server on ${c.machine} can't be checked: ${(e as Error).message}`);
      }
      before = await this.protectedUp(c);
      if (token.cancelled) throw await cancelled();
      if (!(status.state === "running" && status.ready)) {
        sink.activity(`starting the local model on ${c.machine}`);
        started = true;
        const timeout = c.startTimeoutSec * 1000;
        let done: ExecResult | Error | undefined;
        void r.exec(c.outpost, c.commands.start, timeout).then(
          (x) => (done = x),
          (e: Error) => (done = e),
        );
        let healthyAt = 0;
        for (;;) {
          if (token.cancelled) throw await cancelled();
          const end = done;
          if (end instanceof Error) throw await failed(`its start through the outpost failed: ${end.message}`);
          if (end && end.code !== 0) throw await failed(`its start on ${c.machine} failed (exit ${end.code}${end.code === 2 ? ", its preflight: memory, address, weights or image" : ""}${tail(end.stderr)})`);
          if (await healthy()) {
            healthyAt ||= Date.now();
            // up: let the start's own first request (the engine's warm-up) finish first, but not for ever
            if (end || Date.now() - healthyAt > 30_000) break;
          }
          if (Date.now() - t0 > timeout) throw await failed(`it didn't come up on ${c.machine} within ${c.startTimeoutSec} s`);
          sink.alive();
          await d.sleep(d.timing.healthPollMs);
        }
        status = await this.remoteStatus(c);
      }
      // ours to use: the server the config names, where it says, and nothing that must be kept harmed by starting it
      if (status.state !== "running" || !status.ready) throw await failed(`its status on ${c.machine} says ${status.state}${status.ready === false ? ", not ready" : ""}`);
      if (status.base_url && status.base_url !== c.baseUrl) throw await failed(`the server on ${c.machine} answers at ${status.base_url}, not ${c.baseUrl} as its config says`);
      if (status.model && status.model !== c.modelName) throw await failed(`the server on ${c.machine} serves ${status.model}, not ${c.modelName}`);
      if (!(await r.healthy(c.baseUrl))) throw await failed(`${c.baseUrl} doesn't answer from this PC (is the tailnet up here?)`);
      if (started) {
        const after = await this.protectedUp(c);
        const lost = before && after ? before.filter((n) => !after.includes(n)) : [];
        if (lost.length) throw await failed(`${lost.join(", ")} was up before the start and isn't now`);
      }
      const secret = (await r.readFile(c.outpost, c.keyFile)).trim();
      if (!secret) throw await failed(`its key can't be read on ${c.machine}`);
      if (token.cancelled) throw await cancelled();
      const run: RemoteRun = { config: c, proxy: undefined as unknown as Proxy, generation: 0, saved: false, misses: 0 };
      proxy = await r.proxy(c.baseUrl, secret, (b) => this.captured(run, b), c.reasoningEfforts);
      run.proxy = proxy;
      if (started) await this.warm(c);
      if (token.cancelled) throw await cancelled();
      run.generation = ++this.generation;
      this.remote = run;
      proxy = undefined; // the run's now
      this.configText = key;
      this.ctx = c.contextTokens;
      this.stopReason = "";
      console.log(`[garth-local] ${c.id} ${started ? `up in ${Math.round((Date.now() - t0) / 1000)} s` : "adopted: already up"} on ${c.machine} (${c.baseUrl}), proxy 127.0.0.1:${run.proxy.port}`);
      this.watchRemote(run);
    } catch (e) {
      if (e instanceof LocalBrainFailed) throw e;
      throw await failed((e as Error).message);
    } finally {
      void proxy?.close();
      if (this.remoteStarting === token) this.remoteStarting = null;
    }
  }

  /** The saved prompt from an earlier start, replayed so the first turn finds it in the prompt cache. Failing costs only that. */
  private async warm(c: RemoteConfig) {
    const t0 = Date.now();
    try {
      const w = await this.deps.remote!.exec(c.outpost, `${c.commands.warm} ${warmPath(c)}`, 120_000);
      console.log(`[garth-local] prompt ${w.code === 0 ? `warmed in ${((Date.now() - t0) / 1000).toFixed(1)} s` : /not found/.test(w.stderr) ? "not warmed: none saved yet" : `not warmed${tail(w.stderr)}`}`);
    } catch (e) {
      console.warn(`[garth-local] prompt not warmed: ${(e as Error).message}`);
    }
  }

  /**
   * Each start's first full request (Claude Code's system prompt and tools), kept on the server's machine for the next
   * cold start's warm-up. Only those two: the conversation itself is replaced by a one-character message.
   */
  private captured(run: RemoteRun, body: Buffer) {
    if (run.saved) return;
    let b: { system?: unknown; tools?: unknown[]; tool_choice?: unknown };
    try {
      b = JSON.parse(body.toString("utf8"));
    } catch {
      return;
    }
    if (!b.system || !Array.isArray(b.tools) || !b.tools.length) return;
    run.saved = true;
    const c = run.config;
    const text = JSON.stringify({ model: c.modelName, max_tokens: 1, system: b.system, tools: b.tools, ...(b.tool_choice ? { tool_choice: b.tool_choice } : {}), messages: [{ role: "user", content: "." }] });
    this.deps.remote!.writeFile(c.outpost, warmPath(c), text).then(
      () => console.log(`[garth-local] saved this start's prompt (${Math.round(text.length / 1024)} KB, ${b.tools!.length} tools) on ${c.machine} for the next cold start`),
      (e: Error) => console.warn(`[garth-local] prompt not saved for warming: ${e.message}`),
    );
  }

  /** Before a turn: the server still answers. If not, it's gone: reported, and this turn goes to Claude Code as it was. */
  private async verifyRemote(run: RemoteRun) {
    if (await this.deps.remote!.healthy(run.config.baseUrl)) return;
    const why = `its server on ${run.config.machine} stopped answering at ${run.config.baseUrl}`;
    await this.remoteLost(run, why);
    throw new LocalBrainFailed("start", `The local model can't be used: ${why}.`);
  }

  /** A remote server that went by itself: harnesses cut off, whatever is left of it stopped, every channel on it moved. */
  private async remoteLost(run: RemoteRun, why: string) {
    if (this.remote !== run) return;
    this.remote = null;
    clearInterval(this.watch);
    clearTimeout(this.idle);
    void run.proxy.close();
    for (const l of this.listeners) l(run.generation, why, true);
    const channels = [...this.users];
    this.stopReason = "it stopped answering";
    this.stopping = this.remoteClear(run.config, why).finally(() => (this.stopping = null));
    const r = await this.stopping;
    this.fail({ phase: "crash", why, channels, cleared: r.ok, detail: r.ok ? r.detail : `${r.why}; ${r.detail}`, investigate: r.investigate });
  }

  /** While it's in use: it answers over the tailnet, and its outpost still says it's up (nothing else stopped it). */
  private watchRemote(run: RemoteRun) {
    clearInterval(this.watch);
    const c = run.config;
    this.watch = setInterval(async () => {
      if (this.remote !== run) return;
      if (!(await this.deps.remote!.healthy(c.baseUrl))) {
        // a server busy with a long answer can be slow to answer /health (2026-11-29: two slow probes in a row killed a working
        // server mid-turn): while a turn is in flight a miss isn't counted, and otherwise it takes three
        if (this.inFlight) {
          // ...but a server that is really gone (2026-11-29: killed mid-reply, the turn hung for ever) must not wait for the turn to
          // end. The outpost can tell a slow server (still running) from a dead one (not running), so ask it
          if (this.deps.remote!.online(c.outpost)) {
            const st = await this.remoteStatus(c).catch(() => undefined);
            if (st && st.state !== "running" && this.remote === run) void this.remoteLost(run, `its server on ${c.machine} stopped while a turn was running (${st.state})`);
          }
          return;
        }
        if (++run.misses >= 3) void this.remoteLost(run, `its server on ${c.machine} stopped answering at ${c.baseUrl}`);
        return;
      }
      run.misses = 0;
      if (!this.deps.remote!.online(c.outpost)) return; // it answers; the outpost's link only matters to start and stop it
      const st = await this.remoteStatus(c).catch(() => undefined);
      if (st && st.state !== "running" && this.remote === run) void this.remoteLost(run, `its server on ${c.machine} was stopped by something other than Headquarters`);
    }, this.deps.timing.watchMs);
    this.watch.unref?.();
  }

  /**
   * Stop a remote server and check: `stop` through the outpost, `status` saying stopped, and every protected container
   * that was up before still up. ok only if all of that is so. `before`: the protected containers up before its start.
   */
  private async remoteClear(c: RemoteConfig, why: string, before?: string[]): Promise<ClearResult> {
    const r = this.deps.remote!;
    const investigate = investigateRemote(c);
    if (!r.online(c.outpost)) {
      const msg = `${c.machine}'s outpost is offline, so its server there couldn't be stopped and may still be running`;
      console.warn(`[garth-local] NOT stopped (${why}): ${msg}`);
      return { ok: false, why: msg, detail: `${c.machine} unreachable`, investigate };
    }
    const prev = before ?? (await this.protectedUp(c));
    const problems: string[] = [];
    try {
      const s = await r.exec(c.outpost, c.commands.stop, c.stopTimeoutSec * 1000);
      if (s.code !== 0) problems.push(`its stop on ${c.machine} exited ${s.code}${tail(s.stderr)}`);
    } catch (e) {
      problems.push(`its stop through the outpost failed (${(e as Error).message})`);
    }
    const st = await this.remoteStatus(c).catch((e: Error) => e);
    if (st instanceof Error) problems.push(`its status can't be read after the stop (${st.message})`);
    else if (st.state !== "stopped") problems.push(`its status on ${c.machine} still says ${st.state} after the stop`);
    const after = await this.protectedUp(c);
    if (c.protectContainers.length) {
      if (!prev || !after) problems.push(`I couldn't read whether ${c.protectContainers.join(", ")} is still up`);
      else {
        const lost = prev.filter((n) => !after.includes(n));
        if (lost.length) problems.push(`${lost.join(", ")} was up before and isn't now`);
      }
    }
    const mem = st instanceof Error || st.mem_available_gib === undefined ? "" : `, ${st.mem_available_gib} GiB of memory free`;
    const kept = c.protectContainers.length && after ? `; ${after.length ? `${after.join(", ")} still up` : `${c.protectContainers.join(", ")} not up`}` : "";
    const detail = `${c.machine}: server ${st instanceof Error ? "status unknown" : st.state}${mem}${kept}`;
    console.log(`[garth-local] stopped on ${c.machine} (${why}): ${detail}${problems.length ? `; NOT clear: ${problems.join("; ")}` : ""}`);
    return problems.length ? { ok: false, why: problems.join("; "), detail, investigate } : { ok: true, detail };
  }

  /**
   * After a restart of Headquarters, a remote server it left up (killNow leaves it) is adopted by the next turn on the
   * local brain. If no channel uses it within the idle time, it's stopped as any idle server is.
   */
  private armBootCheck() {
    let c: AnyConfig;
    try {
      c = this.deps.loadConfig().config;
    } catch {
      return;
    }
    if (c.kind !== "remote" || !this.deps.remote) return;
    clearTimeout(this.bootCheck);
    this.bootCheck = setTimeout(() => void this.idleSinceBoot(), this.deps.timing.idleMs);
    this.bootCheck.unref?.();
  }

  private async idleSinceBoot() {
    const free = () => !this.running && !this.starting && !this.stopping && !this.users.size;
    if (!free()) return;
    let c: AnyConfig;
    try {
      c = this.deps.loadConfig().config;
    } catch {
      return;
    }
    if (c.kind !== "remote" || !this.deps.remote?.online(c.outpost)) return;
    const st = await this.remoteStatus(c).catch(() => undefined);
    if (st?.state !== "running" || !free()) return;
    this.stopReason = "no channel used it since Headquarters started";
    this.stopping = this.remoteClear(c, this.stopReason).finally(() => (this.stopping = null));
    const r = await this.stopping;
    if (!r.ok) this.fail({ phase: "stop", why: r.why!, channels: [], cleared: false, detail: r.detail, investigate: r.investigate });
  }

  /** The server process went. Deliberately (stop, a failed start): listeners are told. By itself once up: a crash. */
  private closed(proc: ChildProcess, generation: number, code: number | string | null) {
    const crashed = this.proc === proc && this.upProc === proc;
    if (this.proc === proc && !crashed) return; // still starting: start() reports it
    const why = crashed ? `its server exited by itself (${code})${this.lastLines()}` : this.stopReason || "it was stopped";
    if (crashed) {
      this.proc = null;
      this.upProc = null;
      clearInterval(this.watch);
      clearTimeout(this.idle);
    }
    for (const l of this.listeners) l(generation, why, crashed);
    if (!crashed) return;
    const channels = [...this.users];
    this.stopReason = "it crashed";
    this.stopping = this.clear(proc).finally(() => (this.stopping = null));
    void this.stopping.then((r) => this.fail({ phase: "crash", why, channels, cleared: r.ok, detail: r.ok ? r.detail : `${r.why}; ${r.detail}` }));
  }

  private engineText() {
    if (!this.launch?.log) return this.out;
    return this.deps.readLog(this.launch.log, 0).text + "\n" + this.out;
  }

  private lastLines() {
    const last = this.engineText().trim().split("\n").slice(-3).join(" ").slice(-400);
    return last ? `: ${last}` : "";
  }

  /** Strata's per-request lines from its engine log, since the last turn: the prompt, the cache, the speed. */
  private readStats() {
    if (!this.launch?.log) return;
    const r = this.deps.readLog(this.launch.log, this.logAt);
    this.logAt = r.size;
    for (const l of r.text.split("\n")) {
      const s = strataStat(l);
      if (!s) continue;
      console.log(`[garth-local] prompt ${s.prompt} tokens, ${s.reused} from cache, ${s.read} read; ${s.generated} generated at ${s.tokS} tok/s; context ${this.ctx}`);
      if (s.prompt > this.ctx / 2) console.warn(`[garth-local] the prompt is over half the context (${s.prompt} of ${this.ctx}): raise --max-context in apps/hq/local-model.json`);
    }
  }

  /** While it runs: the research run has first call on the GPU, and the port must stay ours. */
  private watchServer(proc: ChildProcess) {
    clearInterval(this.watch);
    this.watch = setInterval(async () => {
      if (this.proc !== proc || !proc.pid) return;
      const own = this.deps.ownsPort(proc.pid, this.port);
      if (!own.ok) {
        const channels = [...this.users];
        const r = await this.stop("its port stopped being its own");
        return void this.fail({ phase: "crash", why: `its port stopped being its own (${own.why}), so I stopped it`, channels, cleared: r.ok, detail: r.ok ? r.detail : `${r.why}; ${r.detail}` });
      }
      if ((await this.deps.research()) !== "running" || this.proc !== proc) return;
      if (this.inFlight) this.yieldWhenIdle = "the research run came back";
      else void this.stopAndCheck("the research run came back", [...this.users]);
    }, this.deps.timing.watchMs);
    this.watch.unref?.();
  }
}

export const server = new LocalServer(realDeps());

/** Headquarters going down (index.ts): the server's group and anything else from the store, SIGKILLed now. */
export function stopLocalModel() {
  server.killNow();
}

/** What Claude Code is told about where its model is: the server (or its proxy) and its key, in place of the operator's login, which never goes there. */
/** Most a reply may ask for: Claude Code's default (32000) can't fit beside a prompt in a 64K context, compaction's least of all. */
export const LOCAL_MAX_OUTPUT = 8192;

/** What a remote config adds: its model's name for every model Claude Code may ask for, and its output and thinking caps. */
export interface RemoteEnv {
  model: string;
  maxOutputTokens: number;
  maxThinkingTokens: number;
}

export function localEnv(url: string, key = "local", ctx = 0, remote?: RemoteEnv): NodeJS.ProcessEnv {
  // Claude Code assumes a 200K window for a model it doesn't know, so it never compacts in time: tell it the server's
  // real size, so it compacts before the server refuses the prompt (2026-11-06: "Prompt is too long", then a
  // compaction that asked for 32000 output tokens in a 32K context)
  const window = ctx > 0 ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(ctx), CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(ctx) } : {};
  // the Spark's server knows one model name, so a side call for "haiku" (compaction, say) must use it too; and
  // Qwen3.6 overthinks (REPORT.md: every miss was still thinking at 16K tokens), so its thinking is capped
  const more: NodeJS.ProcessEnv = remote
    ? {
        ANTHROPIC_MODEL: remote.model,
        ANTHROPIC_SMALL_FAST_MODEL: remote.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: remote.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: remote.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: remote.model,
        MAX_THINKING_TOKENS: String(remote.maxThinkingTokens),
        API_TIMEOUT_MS: "900000",
      }
    : {};
  return {
    ...window,
    ...more,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(remote?.maxOutputTokens ?? LOCAL_MAX_OUTPUT),
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: key || "local",
    ANTHROPIC_API_KEY: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined, // the operator's Claude login must never reach the local server
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1", // side calls would take the server's one slot and evict the conversation's cache
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0", // it changes per request, and would defeat the server's prompt cache
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", // the memory folder is shared by every session in this repo; this model has made things up before
    ENABLE_TOOL_SEARCH: "false", // deferred tools need the API's tool_reference blocks; the HQ bridge's own search stands in
  };
}

/** The Claude Code brain's options, pointed at the Local brain's server (or its proxy). Everything else (cwd, tools, prompt, bridge key) is as given. */
export function localOptions(opts: ClaudeCodeOptions, url = () => server.url(), key = () => server.apiKey()): ClaudeCodeOptions {
  let replace = false;
  let ctx = 0;
  let remote: RemoteEnv | undefined;
  try {
    const c = loadConfig().config;
    replace = c.systemPrompt === "replace";
    ctx = contextSize(c);
    if (c.kind === "remote") remote = { model: c.modelName, maxOutputTokens: c.maxOutputTokens, maxThinkingTokens: c.maxThinkingTokens };
  } catch {
    /* reported when the server starts */
  }
  return { ...opts, model: remote ? remote.model : (opts.model ?? "local"), local: { env: () => localEnv(url(), key(), ctx, remote), replaceSystemPrompt: replace } };
}

/** The part of the Claude Code brain the local brain uses: a seam for the tests. */
export interface Harness {
  turn(text: string, sink: Sink): Promise<void>;
  stop(): void;
  abort(reason: string): void;
  steer(text: string): boolean;
}

export class LocalBrain {
  private inner: Harness;
  private generation = -1; // the server start the harness's process was pointed at
  private turning = false;
  private aborted = false; // Headquarters stopped this turn (the operator, the watchdog, a reboot): not the brain's failure
  private crashed = ""; // the server went by itself under this turn
  private unsubscribe: () => void;
  private channelId: string;

  constructor(
    opts: ClaudeCodeOptions,
    private srv: LocalServer = server,
    harness?: Harness,
  ) {
    this.channelId = opts.channelId;
    this.inner = harness ?? new ClaudeCodeBrain(localOptions(opts, () => srv.url(), () => srv.apiKey()));
    // the harness goes with its server: nothing it does later, a turn or a run of its own, may reach the port once the server is gone
    this.unsubscribe = srv.onExit((generation, why, crashed) => {
      if (generation !== this.generation) return;
      this.generation = -1;
      if (this.turning && crashed) this.crashed = why;
      this.inner.abort(`The local model stopped: ${why}.`);
    });
  }

  async turn(text: string, sink: Sink): Promise<void> {
    await this.srv.ensure(this.channelId, sink);
    if (this.srv.generation !== this.generation) {
      this.inner.abort("the local server restarted"); // a harness on an old port must not carry on; no turn of its own is open here
      this.generation = this.srv.generation;
    }
    this.srv.begin();
    this.turning = true;
    this.aborted = false;
    this.crashed = "";
    try {
      await this.inner.turn(text, sink);
    } catch (e) {
      if (this.aborted) throw e;
      // the server's own crash is reported by the server, for every channel on it; anything else is this turn's alone
      const why = this.crashed || (e as Error).message;
      if (!this.crashed) this.srv.fail({ phase: "crash", why: `a turn failed: ${why}`, channels: [this.channelId], cleared: true });
      throw new LocalBrainFailed("crash", `The local model failed during the turn: ${why}`);
    } finally {
      this.turning = false;
      this.srv.end();
    }
  }

  stop() {
    this.unsubscribe();
    this.inner.stop();
  }

  abort(reason: string) {
    this.aborted = true;
    this.inner.abort(reason);
  }

  steer(text: string): boolean {
    return this.turning && this.inner.steer(text);
  }
}
