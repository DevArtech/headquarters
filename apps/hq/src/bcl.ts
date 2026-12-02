import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

/**
 * billion-context-lite (tools/bcl, docs/research/billion-context-lite.md): a proxy on loopback between G.A.R.T.H.'s
 * brains and their APIs. Phase 1 forwards every byte unchanged and logs sizes and usage to data/bcl/requests.jsonl.
 *
 * Behind the bcl setting, off by default. On: HQ runs the binary as a supervised child (restarted with backoff) and a
 * brain process starting while bcl answers its health check is pointed at it. Otherwise, and whenever bcl isn't
 * healthy, brains start exactly as before, direct. A brain already running keeps whatever it started with until its
 * next normal restart, so turning the setting off leaves bcl itself running for the processes still using it; it goes
 * with HQ.
 *
 * Phase 2, behind a second setting (bclElide, off by default): bcl elides stale tool output from requests that carry
 * their session's key (x-bcl-key: HMAC of the session under a secret HQ makes for each bcl it starts, passed in
 * BCL_SECRET, never logged nor in an argument), and serves bcl_recall over MCP to read the originals back. A Claude
 * Code process starting while both settings are on and bcl is healthy gets the key in its headers and bcl_recall in
 * its MCP config, with the same key as its bearer token (in BCL_RECALL_TOKEN). The session is the HQ channel: a later
 * process of the same channel may recall what an earlier one's requests folded, by design; another channel's key
 * opens nothing. With bclShare on (docs/brains.md), Codex (on HQ's own provider, over HTTPS) and the API brain get the
 * key and bcl_recall too; every other brain sends no key, so bcl only measures its requests. The switch reaches a running bcl at once (POST /__bcl/control), and
 * each start's arguments follow it (--elide). It takes effect per process from its next start, like the bcl setting.
 *
 * Phase 3, behind a third setting (bclFold, off by default, needing bclElide): bcl also folds old exchanges into
 * summaries and elides old tool-result images, for the same requests elision is on for, so nothing changes in what a
 * brain is given. Switched the same way (--fold, and POST /__bcl/control {"fold": ...}). Only a model writes
 * summaries: always Claude Haiku, through HQ's own loopback summary service (bcl-summary.ts: its URL and a random
 * key), whether or not the local model is up. While folding is on, bcl is given it (a restarted bcl again, at the next
 * health check); folding off takes it away. A summary that fails sends that request unfolded.
 */

export const BCL_PORT = Number(process.env.HQ_BCL_PORT ?? 8790);
/** The environment variable holding a Claude Code process's bcl_recall bearer token (its channel's key). */
export const BCL_RECALL_TOKEN_ENV = "BCL_RECALL_TOKEN";

/** What a brain asks of bcl when its process starts. */
export interface BclLink {
  /** Settles once bcl's health is freshly known (at most ~2 s); at once when the setting is off. */
  ready(): Promise<void>;
  /** bcl's address if a process starting now should go through it, else undefined: direct. */
  base(): string | undefined;
  /**
   * Phase 2: with elision on and bcl healthy, what a Claude Code process for `session` needs to ask for elision and to
   * read its folds back: its key and bcl's MCP endpoint. Undefined otherwise: no key, no bcl_recall, nothing elided.
   */
  elide?(session: string): BclElide | undefined;
}

export interface BclElide {
  /** x-bcl-key for this session */
  key: string;
  /** bcl_recall's MCP endpoint (streamable HTTP) */
  mcpUrl: string;
}

/** A session id as bcl reads it from x-bcl-session (its clean_session): safe characters, at most 64. */
export function bclSessionId(session: string): string {
  return session.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);
}

/** The key bcl expects for a session (session.rs session_key): HMAC-SHA256 of "bcl-session:<session>", in hex. */
export function bclSessionKey(secret: string, session: string): string {
  return createHmac("sha256", secret).update(`bcl-session:${bclSessionId(session)}`).digest("hex");
}

/** Where bcl may ask a model for fold summaries (phase 3): HQ's loopback summary service (Claude Haiku), and its key. */
/** One target per route family bcl knows: the Anthropic route, and the OpenAI and ChatGPT ones (as `openai`). */
export interface BclSummariserTargets {
  anthropic?: BclSummariser;
  openai?: BclSummariser;
}

export type BclSummariserSpec = BclSummariser | BclSummariserTargets;

export interface BclSummariser {
  url: string;
  model: string;
  key: string;
}

export interface BclDeps {
  bin: string;
  args: string[];
  logFile: string;
  /** Appended to args when elision is on as bcl starts (phase 2: --elide). */
  elideArgs?: string[];
  /** Appended when folding is on as bcl starts (phase 3: --fold). */
  foldArgs?: string[];
  /** GET /__bcl/health: false if bcl didn't answer as itself; true, or what it says of elision (and phase 3), if it did. */
  health(): Promise<boolean | { elide: boolean; fold?: boolean; summariser?: boolean }>;
  /** POST /__bcl/control: switch elision in the running bcl. True if it took it. */
  control?(elide: boolean, secret: string): Promise<boolean>;
  /** POST /__bcl/control with phase 3's fields (fold, summariser). True if it took it. */
  controlPhase3?(msg: { fold?: boolean; summariser?: BclSummariserSpec | null }, secret: string): Promise<boolean>;
  /** More environment for bcl (BCL_FOLD_DB). */
  env?: Record<string, string>;
  /** env: what bcl needs from HQ (BCL_SECRET, BCL_FOLD_DB), on top of a bare PATH */
  spawn(bin: string, args: string[], env: Record<string, string>): ChildProcess;
  exists(p: string): boolean;
  log(line: string): void;
}

const HEALTH_FRESH_MS = 30_000; // a check older than this doesn't count
const POLL_MS = 10_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
const STEADY_MS = 60_000; // up this long: the next exit starts the backoff over
const ROTATE_BYTES = 50 * 1024 * 1024;

/** Models only, for the log: never an address or a key. */
function describeSpec(s: BclSummariserSpec): string {
  if ("url" in s) return s.model;
  return Object.entries(s).map(([k, v]) => `${k}=${v?.model}`).join(", ");
}

export class Bcl implements BclLink {
  private wanted = false;
  private elideWanted = false;
  private foldWanted = false;
  /** Phase 3: where summaries come from (HQ's Haiku summary service), and what bcl was last told. */
  private summariserSource?: () => BclSummariserSpec | undefined;
  private summariserTold: string | null = null;
  /** This HQ's secret for its bcl: sessions' keys are made from it (bclSessionKey). Never logged. */
  private readonly secret = randomBytes(32).toString("hex");
  private proc: ChildProcess | null = null;
  private healthy = false;
  private checkedAt = 0;
  private checking: Promise<void> | null = null;
  private restarts = 0;
  private timer?: NodeJS.Timeout;
  private poll?: NodeJS.Timeout;
  private missingTold = false;
  private stopped = false;

  constructor(private deps: BclDeps) {}

  /** The setting changed (or HQ started): on starts bcl if it isn't running; off only stops routing new processes to it. */
  sync(on: boolean) {
    this.wanted = on;
    if (!on) return;
    this.stopped = false;
    if (!this.proc) this.start();
    if (!this.poll) {
      this.poll = setInterval(() => void this.check(), POLL_MS);
      this.poll.unref();
    }
  }

  async ready(): Promise<void> {
    if (!this.wanted) return;
    if (Date.now() - this.checkedAt < 3_000) return;
    await Promise.race([this.check(), new Promise((r) => setTimeout(r, 2_000).unref())]);
  }

  /** The setting is on: brains are given this bcl (bclLink). */
  get on() {
    return this.wanted;
  }

  /** The bclElide setting changed (or HQ started): the running bcl is told at once; later starts get --elide. */
  syncElide(on: boolean) {
    const changed = on !== this.elideWanted;
    this.elideWanted = on;
    if (changed && this.proc && this.healthy) void this.tell(on);
  }

  get elideOn() {
    return this.elideWanted;
  }

  /** The bclFold setting changed (or HQ started): the running bcl is told at once; later starts get --fold. */
  syncFold(on: boolean) {
    const changed = on !== this.foldWanted;
    this.foldWanted = on;
    if (changed && this.proc && this.healthy) void this.tellFold(on);
    if (changed) void this.tellSummariser();
  }

  get foldOn() {
    return this.foldWanted;
  }

  /** Where summaries come from (index.ts: the summary service, once it listens). Checked with every health check. */
  setSummariserSource(source: () => BclSummariserSpec | undefined) {
    this.summariserSource = source;
  }

  /** The source may have become available: hand it over now rather than at the next health check. */
  refreshSummariser() {
    void this.tellSummariser();
  }

  private async tellFold(on: boolean) {
    const ok = await (this.deps.controlPhase3?.({ fold: on }, this.secret) ?? Promise.resolve(false)).catch(() => false);
    this.deps.log(ok ? `folding ${on ? "on" : "off"}` : `could not switch folding ${on ? "on" : "off"} (it follows at bcl's next start)`);
  }

  /**
   * bcl gets a summariser while folding is on: HQ's loopback summary service (Haiku) and its key. Folding off, or
   * the service not listening: none, and nothing new is folded. Told when it changes, and again to a restarted bcl.
   */
  private async tellSummariser(force = false) {
    if (!this.proc || !this.healthy || !this.deps.controlPhase3) return;
    if (!this.foldWanted && this.summariserTold === null && !force) return; // folding off, and this bcl was never given one
    const want = this.foldWanted ? this.summariserSource?.() : undefined;
    const said = JSON.stringify(want ?? null);
    if (!force && said === this.summariserTold) return;
    const ok = await this.deps.controlPhase3({ summariser: want ?? null }, this.secret).catch(() => false);
    if (ok) {
      this.summariserTold = said;
      this.deps.log(want ? `summaries from ${describeSpec(want)}` : "no summariser: nothing new is folded");
    }
  }

  elide(session: string): BclElide | undefined {
    const base = this.base();
    if (!this.elideWanted || !base) return undefined;
    return { key: bclSessionKey(this.secret, session), mcpUrl: `${base}/__bcl/mcp` };
  }

  private async tell(on: boolean) {
    const ok = await (this.deps.control?.(on, this.secret) ?? Promise.resolve(false)).catch(() => false);
    this.deps.log(ok ? `elision ${on ? "on" : "off"}` : `could not switch elision ${on ? "on" : "off"} (it follows at bcl's next start)`);
  }

  base(): string | undefined {
    if (!this.wanted || !this.healthy || Date.now() - this.checkedAt > HEALTH_FRESH_MS) return undefined;
    return `http://127.0.0.1:${BCL_PORT}`;
  }

  /** HQ going down. Synchronous, as the exit handler must be. */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.poll = undefined;
    this.proc?.kill("SIGTERM");
    this.proc = null;
    this.healthy = false;
  }

  private check(): Promise<void> {
    this.checking ??= this.deps
      .health()
      .catch(() => false)
      .then((h) => {
        const ok = h !== false;
        if (ok !== this.healthy) this.deps.log(ok ? "healthy: new brain processes go through it" : "not answering: new brain processes go direct");
        this.healthy = ok;
        this.checkedAt = Date.now();
        // a bcl whose elision isn't what the setting says (a switch it missed): told again
        if (typeof h === "object" && h.elide !== this.elideWanted && this.proc) void this.tell(this.elideWanted);
        // phase 3 the same way; and a restarted bcl (which has no summariser) is given it again
        if (typeof h === "object" && h.fold !== undefined && h.fold !== this.foldWanted && this.proc) void this.tellFold(this.foldWanted);
        if (ok && this.proc) {
          const restarted = typeof h === "object" && h.summariser === false && this.summariserTold !== null && this.summariserTold !== "null";
          void this.tellSummariser(restarted);
        }
      })
      .finally(() => (this.checking = null));
    return this.checking;
  }

  private start() {
    if (this.stopped || this.proc) return; // a retry that finds one running (started by a sync meanwhile) does nothing
    if (!this.deps.exists(this.deps.bin)) {
      if (!this.missingTold) this.deps.log(`no binary at ${this.deps.bin} (build it with tools/bcl/build.sh): brains go direct`);
      this.missingTold = true;
      this.timer = setTimeout(() => this.start(), 60_000); // built later: picked up without a restart
      this.timer.unref();
      return;
    }
    this.missingTold = false;
    rotate(this.deps.logFile);
    const startedAt = Date.now();
    let proc: ChildProcess;
    try {
      const args = [...this.deps.args, ...(this.elideWanted ? this.deps.elideArgs ?? [] : []), ...(this.foldWanted ? this.deps.foldArgs ?? [] : [])];
      this.summariserTold = null; // a new bcl has no summariser until told
      proc = this.deps.spawn(this.deps.bin, args, { ...this.deps.env, BCL_SECRET: this.secret });
    } catch (e) {
      this.deps.log(`could not start: ${(e as Error).message}`);
      return this.again(startedAt);
    }
    this.proc = proc;
    // bcl writes requests to its own log file; stderr has only its start line and errors
    if (proc.stderr) readline.createInterface({ input: proc.stderr }).on("line", (l) => this.deps.log(l.slice(0, 500)));
    if (proc.stdout) readline.createInterface({ input: proc.stdout }).on("line", (l) => this.deps.log(l.slice(0, 500)));
    // Gone, once: by 'exit', or by an 'error' for a process that never started (EACCES, ENOENT: no pid, and Node
    // may emit no 'exit' after it). Either clears the child and goes through the same retry with backoff.
    let over = false;
    const gone = (why: string) => {
      if (over) return;
      over = true;
      if (this.proc === proc) this.proc = null;
      this.healthy = false;
      if (this.stopped) return;
      this.deps.log(why);
      this.again(startedAt);
    };
    proc.on("error", (e) => {
      if (proc.pid === undefined) gone(`could not start: ${e.message}`);
      else this.deps.log(`process error: ${e.message}`); // a failed kill, say: it is still running
    });
    proc.once("exit", (code, signal) => gone(`exited (${signal ?? code})`));
    setTimeout(() => void this.check(), 300).unref(); // it listens within milliseconds
  }

  private again(startedAt: number) {
    if (Date.now() - startedAt > STEADY_MS) this.restarts = 0;
    const wait = BACKOFF_MS[Math.min(this.restarts++, BACKOFF_MS.length - 1)];
    this.deps.log(`restarting in ${wait / 1000} s`);
    this.timer = setTimeout(() => this.start(), wait);
    this.timer.unref();
  }
}

/** The request log goes to <file>.1 once it passes 50 MB (one old copy kept). */
function rotate(file: string) {
  try {
    if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no log yet */
  }
}

async function realHealth(): Promise<boolean | { elide: boolean; fold?: boolean; summariser?: boolean }> {
  try {
    const r = await fetch(`http://127.0.0.1:${BCL_PORT}/__bcl/health`, { signal: AbortSignal.timeout(1_500) });
    if (!r.ok) return false;
    const j = (await r.json()) as { ok?: boolean; name?: string; elide?: unknown; fold?: unknown; summariser?: unknown };
    if (j.ok !== true || j.name !== "bcl") return false;
    if (typeof j.elide !== "boolean") return true; // a phase-1 bcl says nothing of elision
    // a phase-2 bcl says nothing of folding
    return { elide: j.elide, ...(typeof j.fold === "boolean" ? { fold: j.fold } : {}), ...(typeof j.summariser === "boolean" ? { summariser: j.summariser } : {}) };
  } catch {
    return false;
  }
}

async function realControlPhase3(msg: { fold?: boolean; summariser?: BclSummariserSpec | null }, secret: string): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${BCL_PORT}/__bcl/control`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bcl-secret": secret },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(2_000),
    });
    if (!r.ok) return false;
    const h = (await r.json()) as { fold?: unknown; summariser?: unknown };
    return (msg.fold === undefined || h.fold === msg.fold) && (msg.summariser === undefined || h.summariser === !!msg.summariser);
  } catch {
    return false;
  }
}

async function realControl(elide: boolean, secret: string): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${BCL_PORT}/__bcl/control`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bcl-secret": secret },
      body: JSON.stringify({ elide }),
      signal: AbortSignal.timeout(2_000),
    });
    return r.ok && ((await r.json()) as { elide?: unknown }).elide === elide;
  } catch {
    return false;
  }
}

/** The binary HQ runs, its arguments and its log, for a repository and data folder. */
export function realDeps(repoRoot: string, dataDir: string): BclDeps {
  const bin = process.env.HQ_BCL_BIN || path.join(repoRoot, "tools/bcl/dist/bcl");
  const logFile = path.join(dataDir, "bcl", "requests.jsonl");
  return {
    bin,
    logFile,
    args: ["--listen", `127.0.0.1:${BCL_PORT}`, "--log", logFile, "--watch-parent"],
    elideArgs: ["--elide"],
    foldArgs: ["--fold"],
    // the fold store is named always (in the environment, so the arguments stay phase 1's while elision is off), so
    // elision can be switched on at run time; bcl makes the file only when it first elides
    env: { BCL_FOLD_DB: path.join(dataDir, "bcl", "folds.db") },
    health: realHealth,
    control: realControl,
    controlPhase3: realControlPhase3,
    // its own environment holds nothing it needs but bcl's own secret: no HQ or harness secrets go to it
    spawn: (b, a, env) => spawn(b, a, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.RUST_BACKTRACE ? { RUST_BACKTRACE: process.env.RUST_BACKTRACE } : {}), ...env } }),
    exists: (p) => fs.existsSync(p),
    log: (l) => console.log(`[bcl] ${l}`),
  };
}

/** HQ's one bcl, set up by index.ts (configure) before the setting is applied. Off, and going nowhere, until then. */
let instance: Bcl | null = null;

export function configureBcl(repoRoot: string, dataDir: string, on: boolean, elide = false, fold = false, summariser?: () => BclSummariserSpec | undefined): Bcl {
  instance ??= new Bcl(realDeps(repoRoot, dataDir));
  foldDb = path.join(dataDir, "bcl", "folds.db");
  if (summariser) instance.setSummariserSource(summariser);
  instance.syncElide(elide); // first, so a bcl started now starts with it
  instance.syncFold(fold);
  instance.sync(on);
  return instance;
}

/** The summary service is listening (index.ts): hand it to bcl now. */
export function syncBclSummariser() {
  instance?.refreshSummariser();
}

/** The bclFold setting changed (settings.ts). */
export function syncBclFold(on: boolean) {
  instance?.syncFold(on);
}

/** The setting changed (settings.ts). */
export function syncBcl(on: boolean) {
  instance?.sync(on);
}

/** The bclElide setting changed (settings.ts). */
export function syncBclElide(on: boolean) {
  instance?.syncElide(on);
}

export function stopBcl() {
  instance?.stop();
}

/**
 * What a brain asks for each time it is about to start a process (or, for the API brain, a turn): HQ's bcl while the
 * setting is on, else nothing at all, so a brain with the setting off takes exactly the path it took before bcl existed
 * (no wait, no reordering). Nothing before HQ has set it up (the tests).
 */
export function bclLink(): BclLink | undefined {
  return instance?.on ? instance : undefined;
}

/**
 * The Anthropic SDK client options that send the API brain through bcl, tagged with its channel: undefined for direct
 * (off, unhealthy, or an ANTHROPIC_BASE_URL already chosen in the environment, as for Claude Code).
 */
export function bclAnthropicOptions(base: string | undefined, session: string, env: NodeJS.ProcessEnv = process.env, key?: string): { baseURL: string; defaultHeaders: Record<string, string> } | undefined {
  if (!base || env.ANTHROPIC_BASE_URL) return undefined;
  // key (bclShare with elision on): the channel's x-bcl-key, so the API brain's requests are elided and folded too
  return { baseURL: `${base}/anthropic`, defaultHeaders: { "x-bcl-session": bclSessionId(session), ...(key ? { "x-bcl-key": key } : {}) } };
}

/**
 * The environment that points a Claude Code process at bcl, for a session; {} for direct. An ANTHROPIC_BASE_URL already
 * in its environment is someone's choice of endpoint: left alone, direct. Custom headers already there are kept.
 * `key` (phase 2, elision on): the session's x-bcl-key, which asks bcl to elide this process's requests.
 */
export function bclClaudeEnv(base: string | undefined, session: string, env: NodeJS.ProcessEnv, key?: string): NodeJS.ProcessEnv {
  if (!base || env.ANTHROPIC_BASE_URL) return {};
  const header = `x-bcl-session: ${bclSessionId(session)}${key ? `\nx-bcl-key: ${key}` : ""}`;
  return { ANTHROPIC_BASE_URL: `${base}/anthropic`, ANTHROPIC_CUSTOM_HEADERS: env.ANTHROPIC_CUSTOM_HEADERS ? `${env.ANTHROPIC_CUSTOM_HEADERS}\n${header}` : header };
}

/**
 * The Codex app-server arguments that point it at bcl: its built-in OpenAI provider's base URL, on the route for how it
 * signs in (ChatGPT's backend, or the API), with the session in the path, since that provider takes no custom headers.
 * Its sign-in is untouched: the same tokens go to the same backend, through bcl. [] for direct, and for a Codex whose
 * own config already picks a base URL or another provider.
 */
export function bclCodexArgs(base: string | undefined, session: string, codexHome = defaultCodexHome()): string[] {
  if (!base) return [];
  const route = codexRoute(codexHome);
  if (!route) return [];
  return ["-c", `openai_base_url="${base}/${route}@${bclSessionId(session)}"`];
}

const defaultCodexHome = () => process.env.CODEX_HOME || path.join(process.env.HOME ?? "", ".codex");

/**
 * bcl's route for how Codex signs in (ChatGPT's backend, or the API), or undefined: not signed in the way we know, or
 * its own config already picks a base URL or another provider. Either way it is left be.
 */
function codexRoute(codexHome: string): "chatgpt" | "openai" | undefined {
  let mode = "";
  try {
    mode = String((JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8")) as { auth_mode?: unknown }).auth_mode ?? "");
  } catch {
    return undefined;
  }
  try {
    const cfg = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    if (/^\s*(openai_base_url|chatgpt_base_url|model_provider)\s*=/m.test(cfg)) return undefined;
  } catch {
    /* no config: defaults */
  }
  return mode === "chatgpt" ? "chatgpt" : mode === "apikey" || mode === "api_key" ? "openai" : undefined;
}

/**
 * bclShare (docs/brains.md): the name of the Codex model provider HQ defines for G.A.R.T.H.'s Codex threads. Codex pins a
 * thread to its provider's name and refuses to resume it under another, so this one is defined at every start of a process
 * whose thread is on it: through bcl when bcl is healthy, else straight to the same upstream.
 */
export const HQ_CODEX_PROVIDER = "hq_bcl";
/** Where the built-in provider goes for each sign-in, for the direct case. */
const CODEX_UPSTREAM = { chatgpt: "https://chatgpt.com/backend-api/codex", openai: "https://api.openai.com/v1" } as const;

/**
 * The arguments that define and select HQ's Codex provider for a session, undefined if Codex isn't signed in the way we
 * know or its own config picks a provider (then the built-in one is used, as before). Through bcl it speaks HTTPS, not
 * the WebSocket, so bcl reads (and with the key elides and folds) every request: Codex then sends the whole input each
 * time, with no previous_response_id (proven against codex-cli 0.166, docs/brains.md). The key goes in the environment
 * (BCL_RECALL_TOKEN, named by env_http_headers), never in an argument.
 */
export function bclCodexProvider(link: BclLink | undefined, session: string, codexHome = defaultCodexHome()): { args: string[]; elide?: BclElide } | undefined {
  const route = codexRoute(codexHome);
  if (!route) return undefined;
  const base = link?.base();
  const elide = base ? link?.elide?.(session) : undefined;
  const fields = [
    `name="Headquarters (bcl)"`,
    `base_url="${base ? `${base}/${route}@${bclSessionId(session)}` : CODEX_UPSTREAM[route]}"`,
    `wire_api="responses"`,
    `requires_openai_auth=true`,
    `supports_websockets=${base ? "false" : "true"}`,
    ...(elide ? [`env_http_headers={"x-bcl-key"="${BCL_RECALL_TOKEN_ENV}"}`] : []),
  ];
  return { args: ["-c", `model_provider="${HQ_CODEX_PROVIDER}"`, "-c", `model_providers.${HQ_CODEX_PROVIDER}={${fields.join(",")}}`], ...(elide ? { elide } : {}) };
}

/** Where bcl keeps its folds (set by configureBcl): the context pack reads this channel's summaries from it. */
let foldDb = "";
export function bclFoldDb(): string {
  return foldDb;
}
