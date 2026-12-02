import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { cleanEnv } from "@hq/outpost";
import { BCL_RECALL_TOKEN_ENV, HQ_CODEX_PROVIDER, bclCodexArgs, bclCodexProvider, bclSessionId, type BclElide, type BclLink } from "./bcl.js";
import { bridgeSearch, describe, terminate, type Sink } from "./garth-cc.js";

export interface CodexOptions {
  cwd: string; // the Headquarters repo: G.A.R.T.H. can read and modify it
  systemPrompt: string;
  threadId?: string;
  /** The model provider threadId was made under (unset: Codex's built-in "openai"). Codex resumes a thread only under its own. */
  provider?: string;
  /** provider: the one this thread is on now, to be kept with it. */
  onThread(id: string | undefined, provider?: string): void;
  /** bclShare (docs/brains.md): new threads go on HQ's own provider (bcl over HTTPS, with the channel's key), and bcl_recall is given. */
  share?: () => boolean;
  model?: string;
  mcpBridge: string; // path to bin/mcp-bridge.mjs
  hqApi: string;
  hqToken: string;
  garthKeyFile?: string; // where the bridge key is (secrets.ts): unlocks the Spotify and Signal tools
  channelId?: string; // tool calls from this thread are attributed to this channel
  /** billion-context-lite (bcl.ts): as for the Claude Code brain, asked when the app-server process starts; nothing while off. */
  bcl?: () => BclLink | undefined;
}

/** A turn's or warm-up's check against stops and aborts, with bcl on. */
interface Gate {
  cancels: number;
  link: BclLink;
}

interface Turn {
  sink: Sink;
  threadId: string;
  turnId?: string; // known once turn/start answers; a steer before that queues
  error?: string;
  resolve(): void;
  reject(e: Error): void;
}

type Json = Record<string, any>;

/**
 * G.A.R.T.H.'s brain on the Codex harness: one persistent `codex app-server` process, spoken to in
 * JSON-RPC over stdio. Each operator message is one turn on a Codex thread; the thread id is persisted
 * so the conversation survives Headquarters restarts (resumed with thread/resume). Fleet tools reach
 * it through the same MCP bridge Claude Code uses; the operator's own Codex MCP servers are left out.
 */
export class CodexBrain {
  private proc: ChildProcess | null = null;
  private ready: Promise<string[]> | null = null; // resolves to the operator's own MCP server names
  private rpc = 0;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private current: Turn | null = null;
  private stderr = "";
  private threadId?: string;
  private loaded?: string; // thread live in the current process
  private dying?: Promise<void>; // an aborted process still on its way out
  private context = 0; // input tokens of the thread's last model call: what a compaction starts from
  private cancels = 0; // stop() and abort() calls: a turn or warm-up still waiting (on bcl's health, say) goes no further after one
  private cancelReason = "Codex was stopped";
  private provider?: string; // the stored thread's provider
  private launched: CodexLaunch | null = null; // what the running process was started with

  constructor(private opts: CodexOptions) {
    this.threadId = opts.threadId;
    this.provider = opts.provider;
  }

  async turn(text: string, sink: Sink): Promise<void> {
    const link = this.opts.bcl?.();
    const gate = link && { cancels: this.cancels, link }; // the setting off: none, and every step as before bcl
    await this.dying;
    this.goOn(gate);
    const threadId = await this.thread(gate);
    this.goOn(gate); // aborted while the thread opened: no turn/start
    const env = process.env;
    return new Promise((resolve, reject) => {
      this.current = { sink, threadId, resolve, reject };
      this.request("turn/start", {
        threadId,
        input: [{ type: "text", text, text_elements: [] }],
        effort: env.GARTH_CODEX_EFFORT ?? "medium",
        ...(this.model ? { model: this.model } : {}),
      }).then((r) => {
        if (this.current?.threadId === threadId) this.current.turnId = r?.turn?.id;
      }).catch((e) => this.fail(e));
    });
  }

  /** The operator's new message, into the turn under way. Codex refuses if the turn has just ended, and then it's a turn of its own. */
  steer(text: string, refused: () => void): boolean {
    const t = this.current;
    if (!t?.turnId) return false;
    this.request("turn/steer", { threadId: t.threadId, expectedTurnId: t.turnId, input: [{ type: "text", text, text_elements: [] }] }).catch(refused);
    return true;
  }

  /** Start Codex and open the thread ahead of the first message so the first reply is fast. */
  warm() {
    const link = this.opts.bcl?.();
    this.thread(link && { cancels: this.cancels, link }).catch((e) => console.error("[garth] codex warm-up failed:", (e as Error).message));
  }

  stop() {
    this.cancels++;
    this.cancelReason = "Codex was stopped";
    this.proc?.kill("SIGTERM");
    this.proc = null;
    this.close(new Error("Codex was stopped"));
  }

  /** Give up on the current turn: its process goes and the turn rejects now. The next turn starts a new process and thread/resume. */
  abort(reason: string) {
    this.cancels++;
    this.cancelReason = reason;
    const p = this.proc;
    this.proc = null;
    if (p) this.dying = terminate(p);
    this.close(new Error(reason));
  }

  private get model() {
    return this.opts.model ?? process.env.GARTH_CODEX_MODEL;
  }

  /**
   * After an await on the way to a turn, with bcl on: throws if the brain was stopped or the turn aborted meanwhile.
   * With the setting off there is no gate and nothing is checked, as before bcl.
   */
  private goOn(gate: Gate | undefined) {
    if (gate && gate.cancels !== this.cancels) throw new Error(this.cancelReason);
  }

  /** The thread, opened in a process started if need be. `gate` is the caller's (bcl on): a stop or abort since then ends it. */
  private async thread(gate?: Gate): Promise<string> {
    if (gate && !(this.proc && this.proc.exitCode === null && this.ready)) {
      await gate.link.ready(); // a process about to start: whether it goes through bcl is known first
      this.goOn(gate); // stopped or aborted while waiting: no process
    }
    const others = await this.ensure();
    this.goOn(gate);
    if (this.loaded) return this.loaded;
    const env = process.env;
    const params = {
      cwd: this.opts.cwd,
      approvalPolicy: "never", // nobody is at a prompt to approve; the sandbox is the boundary
      sandbox: env.GARTH_CODEX_SANDBOX ?? "workspace-write",
      developerInstructions: this.opts.systemPrompt,
      ...(this.model ? { model: this.model } : {}),
      config: {
        "sandbox_workspace_write.network_access": true,
        "features.apps": false,
        "features.plugins": false,
        ...Object.fromEntries(others.filter((n) => n !== "hq" && n !== "bcl").map((n) => [`mcp_servers.${n}.enabled`, false])),
        "mcp_servers.hq": {
          command: process.execPath,
          args: [this.opts.mcpBridge],
          env: { HQ_API: this.opts.hqApi, HQ_TOKEN: this.opts.hqToken, HQ_CHANNEL: this.opts.channelId ?? "", HQ_GARTH_KEY_FILE: this.opts.garthKeyFile ?? "", ...bridgeSearch() },
          default_tools_approval_mode: "approve",
          tool_timeout_sec: 600,
        },
        // bclShare: bcl_recall, as the Claude Code brain has it; the bearer is the channel's key, read from the process's environment
        ...(this.launched?.recall ? { "mcp_servers.bcl": codexRecallServer(this.launched.recall, this.opts.channelId ?? "codex") } : {}),
        // and the key stays out of the shells Codex runs (proven 2026-12-02: without this, its shell could read it)
        ...(this.launched?.env[BCL_RECALL_TOKEN_ENV] ? { "shell_environment_policy.exclude": [BCL_RECALL_TOKEN_ENV] } : {}),
      },
    };
    let res: Json | undefined;
    if (this.threadId) {
      // a stale/unknown thread id fails to resume; start fresh instead
      res = await this.request("thread/resume", { threadId: this.threadId, excludeTurns: true, ...params }).catch(() => undefined);
      this.goOn(gate); // a resume that failed because of an abort is no reason to start a fresh thread
    }
    res ??= await this.request("thread/start", params);
    const id: string = res!.thread.id;
    const provider = this.launched?.provider;
    if (id !== this.threadId || provider !== this.provider) {
      this.threadId = id;
      this.provider = provider;
      this.opts.onThread(id, provider);
    }
    return (this.loaded = id);
  }

  private ensure(): Promise<string[]> {
    if (this.proc && this.proc.exitCode === null && this.ready) return this.ready;
    // a thread to resume is started under its own provider; a new one under HQ's while bclShare is on
    const launch = codexLaunch(this.opts, this.threadId ? (this.provider ?? "openai") : undefined);
    if (this.threadId && (this.provider ?? "openai") !== launch.provider) console.warn(`[garth] Codex thread on provider "${this.provider}" can't be resumed here (Codex's sign-in or config changed): a new thread starts`);
    this.launched = launch;
    const args = launch.args;
    this.stderr = "";
    this.loaded = undefined;
    const proc = spawn(process.env.GARTH_CODEX_BIN ?? "codex", args, { cwd: this.opts.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    proc.stderr!.on("data", (d) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    // once replaced, an old process's lines and exit say nothing about the new one, which may be mid-turn on the same thread
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => this.proc === proc && this.onLine(l));
    proc.stdin!.on("error", () => {}); // a write racing its exit (EPIPE) is the close handler's to report, not a crash
    proc.on("error", (e) => this.proc === proc && this.close(new Error(`could not start Codex: ${e.message}`)));
    proc.on("close", (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.close(new Error(`Codex exited (${code})${this.stderr ? ": " + this.stderr.trim().split("\n").slice(-3).join(" ") : ""}`));
    });
    this.ready = (async () => {
      await this.request("initialize", { clientInfo: { name: "headquarters", title: "Headquarters", version: "0.1.0" }, capabilities: { experimentalApi: false, requestAttestation: false } });
      this.send({ method: "initialized" });
      const cfg = await this.request("config/read", {}).catch(() => ({}));
      return Object.keys(cfg?.config?.mcp_servers ?? {});
    })();
    this.ready.catch(() => {});
    return this.ready;
  }

  private send(msg: Json) {
    this.proc?.stdin?.write(JSON.stringify(msg) + "\n");
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = ++this.rpc;
    return new Promise((resolve, reject) => {
      // no process, no answer, ever: thread/resume's fallback to thread/start lands here when the process dies under it
      if (!this.proc) return reject(new Error("Codex isn't running"));
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  /** The process is gone: everything waiting on it fails. */
  private close(e: Error) {
    this.ready = null;
    this.loaded = undefined;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
    this.fail(e);
  }

  private fail(e: Error) {
    const t = this.current;
    this.current = null;
    t?.reject(e);
  }

  private onLine(line: string) {
    let j: Json;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.id !== undefined && j.method) return this.answer(j.id, j.method);
    if (j.id !== undefined) {
      const p = this.pending.get(j.id);
      this.pending.delete(j.id);
      if (j.error) p?.reject(new Error(j.error.message ?? "Codex request failed"));
      else p?.resolve(j.result);
      return;
    }
    const t = this.current;
    const ev: Json = j.params ?? {};
    if (t && ev.threadId) t.sink.alive(); // any thread's progress counts, sub-agents' included; account-wide notices don't
    if (!t || ev.threadId !== t.threadId) return; // sub-agent threads stay out of G.A.R.T.H.'s voice

    switch (j.method) {
      case "item/agentMessage/delta":
        t.sink.delta(ev.delta);
        break;
      case "thread/tokenUsage/updated":
        if (ev.tokenUsage?.last?.inputTokens > 0) this.context = ev.tokenUsage.last.inputTokens;
        break;
      case "item/started": {
        // Codex 0.166: a compaction is a contextCompaction item (the older thread/compacted notice is deprecated)
        if (ev.item?.type === "contextCompaction") {
          t.sink.compaction?.({ phase: "start", tokens: this.context || undefined });
          break;
        }
        const what = activity(ev.item, this.opts.cwd);
        if (what) t.sink.activity(what);
        break;
      }
      case "item/completed":
        if (ev.item?.type === "contextCompaction") t.sink.compaction?.({ phase: "end", before: this.context || undefined });
        if (ev.item?.type === "agentMessage" && ev.item.text?.trim()) t.sink.message(ev.item.text.trim());
        break;
      case "error":
        if (!ev.willRetry) t.error = ev.error?.message;
        break;
      case "turn/completed": {
        this.current = null;
        const turn = ev.turn ?? {};
        if (turn.status === "completed") t.resolve();
        else t.reject(new Error(turn.error?.message ?? t.error ?? `Codex turn ${turn.status ?? "failed"}`));
        break;
      }
    }
  }

  /** Codex asking the client something. With approvals off these should not come; refuse anything that does. */
  private answer(id: number | string, method: string) {
    if (method.endsWith("requestApproval") || method === "execCommandApproval" || method === "applyPatchApproval") this.send({ id, result: { decision: "decline" } });
    else if (method === "mcpServer/elicitation/request") this.send({ id, result: { action: "decline", content: null, _meta: null } });
    else this.send({ id, error: { code: -32601, message: `Headquarters does not handle ${method}` } });
  }
}

/** The app-server's command line: through bcl when the setting is on and bcl is healthy as it starts. Exported for the tests. */
export function codexArgs(opts: Pick<CodexOptions, "bcl" | "channelId">, codexHome?: string): string[] {
  const link = opts.bcl?.();
  return ["app-server", "-c", "notify=[]", ...(link ? bclCodexArgs(link.base(), opts.channelId ?? "codex", codexHome) : []), ...(process.env.GARTH_CODEX_ARGS ?? "").split(/\s+/).filter(Boolean)];
}

export interface CodexLaunch {
  args: string[];
  env: NodeJS.ProcessEnv;
  /** the provider the process's threads are on: Codex's built-in "openai", or HQ's (HQ_CODEX_PROVIDER) */
  provider: string;
  /** bcl_recall for this channel (bclShare, with elision on and bcl healthy) */
  recall?: BclElide;
}

/**
 * One app-server process's command line and environment (docs/brains.md). `stored`: the provider of the thread it will
 * resume; unset for a new thread. A thread on Codex's built-in provider (every thread made before bclShare) starts as it
 * always did (codexArgs). A thread on HQ's provider, or a new one with bclShare on, gets HQ's provider: through bcl over
 * HTTPS with the channel's key when bcl is healthy, else direct. Codex can't be pointed at HQ's provider (it isn't signed
 * in the way we know, or its own config picks one): the built-in, as before. Exported for the tests.
 */
export function codexLaunch(opts: Pick<CodexOptions, "bcl" | "channelId" | "share">, stored?: string, codexHome?: string, baseEnv: NodeJS.ProcessEnv = cleanEnv()): CodexLaunch {
  const share = opts.share?.() ?? false;
  const session = opts.channelId ?? "codex";
  const link = opts.bcl?.();
  const extra = (process.env.GARTH_CODEX_ARGS ?? "").split(/\s+/).filter(Boolean);
  // the channel this brain speaks in, for what its shell starts (as the Claude Code brain has it): a name, it opens nothing
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...(opts.channelId ? { HQ_CHANNEL: opts.channelId } : {}) };
  const want = stored ?? (share ? HQ_CODEX_PROVIDER : "openai");
  const own = want === HQ_CODEX_PROVIDER ? bclCodexProvider(link, session, codexHome) : undefined;
  if (own) {
    // the key reaches Codex only through its environment: its requests' x-bcl-key, and bcl_recall's bearer (its
    // shells don't get it: shell_environment_policy.exclude, in thread()). Requests with the key may be elided, so
    // bcl_recall always comes with it: never a stub it can't open, even after bclShare is turned off
    return { args: ["app-server", "-c", "notify=[]", ...own.args, ...extra], env: { ...env, ...(own.elide ? { [BCL_RECALL_TOKEN_ENV]: own.elide.key } : {}) }, provider: HQ_CODEX_PROVIDER, ...(own.elide ? { recall: own.elide } : {}) };
  }
  // the built-in provider, as before bclShare; bcl_recall still reads this channel's folds with bclShare on
  const elide = share ? link?.base() && link.elide?.(session) : undefined;
  return { args: codexArgs(opts, codexHome), env: { ...env, ...(elide ? { [BCL_RECALL_TOKEN_ENV]: elide.key } : {}) }, provider: "openai", ...(elide ? { recall: elide } : {}) };
}

/** bcl_recall's MCP server, in Codex's config: streamable HTTP, the channel in a header, the key as the bearer from the environment. */
export function codexRecallServer(recall: BclElide, channelId: string) {
  return { url: recall.mcpUrl, bearer_token_env_var: BCL_RECALL_TOKEN_ENV, http_headers: { "x-bcl-session": bclSessionId(channelId) }, default_tools_approval_mode: "approve", tool_timeout_sec: 120 };
}

/** A Codex thread item as a few words, in the same style as the Claude Code brain. */
function activity(item: Json | undefined, cwd: string): string {
  switch (item?.type) {
    case "commandExecution":
      return describe("Bash", { command: item.command }, cwd);
    case "fileChange":
      return describe("Edit", { file_path: item.changes?.[0]?.path }, cwd);
    case "mcpToolCall":
      return describe(`mcp__${item.server}__${item.tool}`, item.arguments ?? {}, cwd);
    case "webSearch":
      return describe("WebSearch", { query: item.query ?? item.action?.query ?? "" }, cwd);
    case "collabAgentToolCall":
      return describe("Agent", { description: item.prompt?.split("\n")[0]?.slice(0, 70) ?? "" }, cwd);
    default:
      return "";
  }
}
