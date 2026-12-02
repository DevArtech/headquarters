import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { cleanEnv, noteClaudeRateLimit } from "@hq/outpost";
import { BCL_RECALL_TOKEN_ENV, bclClaudeEnv, bclSessionId, type BclLink } from "./bcl.js";

/** What a brain reports while it works. */
export interface Sink {
  delta(text: string): void; // streamed text as it is generated
  message(text: string): void; // a completed block of spoken text
  activity(text: string): void; // a tool call, described in a few words
  alive(): void; // anything else showing the turn is moving (tool results, thinking, sub-agents): for the stall watchdog, never shown
  compaction?(e: Compaction): void; // the harness started or finished compacting its context: replies pause meanwhile
}

/**
 * A brain's harness summarising its own conversation to fit its context window. On a context near a million tokens it
 * takes a minute or two with nothing else to show, and looked like a freeze (2026-11-12: rebooted twice, each reboot
 * starting it over). Token counts and time come when the harness gives them.
 */
export type Compaction = { phase: "start"; tokens?: number } | { phase: "end"; before?: number; after?: number; ms?: number; failed?: boolean };

/** Every brain process this HQ has running, so going down can take them with it. */
const live = new Set<ChildProcess>();

/**
 * At exit or on a signal: a brain left running outlives this HQ, re-parented to init, and goes on acting by itself beside
 * the next HQ's brain on the same session. Two copies of G.A.R.T.H. did exactly that, each doing work, until found.
 * Synchronous, as the exit handler must be.
 */
export function stopAllBrains() {
  for (const p of live) if (p.exitCode === null && p.signalCode === null) p.kill("SIGTERM");
  live.clear();
}

/**
 * At startup: brains an earlier HQ left behind, as it went down without stopping them (SIGKILL, a crash). A brain is a
 * `claude -p ... --replay-user-messages` whose MCP config runs this repo's bridge, now parented to init and run by this
 * user. Anything else, a task's agent among them, doesn't look like that.
 */
export function sweepOrphanBrains(bridge: string): number[] {
  const gone: number[] = [];
  let pids: string[] = [];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return gone; // no /proc: not Linux
  }
  for (const d of pids) {
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid !== 1 || fs.statSync(`/proc/${d}`).uid !== process.getuid?.()) continue;
      const args = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0");
      const isBrain = args.includes("-p") && args.includes("--replay-user-messages") && args.some((a) => a.includes(bridge));
      if (!isBrain) continue;
      process.kill(Number(d), "SIGTERM");
      gone.push(Number(d));
    } catch {
      /* gone already, or not ours to read */
    }
  }
  return gone;
}

/** How long a brain has to go after SIGTERM before SIGKILL. */
const ABORT_KILL_MS = 5_000;

/**
 * Stop a brain's process: SIGTERM, then SIGKILL if it hasn't gone after a few seconds. Resolves once it has exited, so
 * the next process doesn't open the same session beside it. Only this process: a brain's own tool subprocesses are
 * its to clean up (they may be things it started on purpose).
 */
export function terminate(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const kill = setTimeout(() => proc.kill("SIGKILL"), ABORT_KILL_MS);
    const giveUp = setTimeout(() => done(), ABORT_KILL_MS + 2_000); // don't hold the next turn if even that didn't take
    kill.unref();
    giveUp.unref();
    const done = () => {
      clearTimeout(kill);
      clearTimeout(giveUp);
      resolve();
    };
    proc.once("exit", done);
    proc.kill("SIGTERM");
  });
}

export interface ClaudeCodeOptions {
  cwd: string; // the Headquarters repo: G.A.R.T.H. can read and modify it
  systemPrompt: string;
  sessionId?: string;
  model?: string;
  onSession(id: string | undefined): void;
  mcpBridge: string; // path to bin/mcp-bridge.mjs
  hqApi: string;
  hqToken: string;
  garthKeyFile?: string; // where the bridge key is (secrets.ts): unlocks the Spotify and Signal tools
  channelId: string; // tool calls from this session are attributed to this channel
  steerWaitMs?: number; // tests only
  /** Where a run nobody's turn asked for goes: Claude Code starts one by itself when a background job of its own finishes. Its words would otherwise go nowhere. */
  unprompted?: Sink & { end(): void };
  /**
   * The Local brain (garth-local.ts): the same harness and tools, pointed at a server on this PC. env is read at each
   * process start, as the server's port changes with each of its starts. replaceSystemPrompt drops Claude Code's own prompt.
   */
  local?: { env(): NodeJS.ProcessEnv; replaceSystemPrompt?: boolean };
  /**
   * billion-context-lite (bcl.ts): with the bcl setting on and bcl healthy when a process starts, that process talks to
   * the API through it, its requests tagged with this channel. Asked at each process start only: a running process is
   * never moved. It gives nothing while the setting is off, and then the brain starts its process exactly as it did before
   * bcl existed: synchronously, with no wait. Not for the local brain, guests or contact calls.
   */
  bcl?: () => BclLink | undefined;
  /**
   * A guest's channel (guests.ts): no built-in tools at all (--tools ""), so no shell, files or web; only HQ's MCP tools, which the
   * bridge lists and HQ runs for the guest profile alone. Its own prompt replaces Claude Code's, no settings, skills or slash commands
   * load, and cwd should be an empty folder outside the repository, so no CLAUDE.md or memory is found. GARTH_ALLOWED_TOOLS doesn't apply.
   */
  guest?: boolean;
  /**
   * A contact call's agent (contacts.ts): no tools of any kind. No built-in tools (--tools ""), no MCP server at all (an empty
   * --mcp-config with --strict-mcp-config, so none configured anywhere loads, and no HQ address or token is passed), no settings,
   * skills or slash commands, no auto memory, and no session written to disk. Its prompt replaces Claude Code's. mcpBridge, hqApi,
   * hqToken, garthKeyFile and channelId are ignored, and sessionId must be unset: each call is a new, throwaway session.
   */
  contact?: boolean;
}

/** The contact agent's command line: everything that could give it a tool or a memory is switched off. Exported for the tests. */
export function contactLaunch(opts: Pick<ClaudeCodeOptions, "systemPrompt" | "model">, env: NodeJS.ProcessEnv = process.env): { args: string[]; env: NodeJS.ProcessEnv } {
  const model = opts.model || env.GARTH_CC_MODEL;
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--system-prompt", opts.systemPrompt,
    "--tools", "",
    "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--strict-mcp-config",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode", "default",
    ...(model ? ["--model", model] : []),
  ];
  // with no tools it can't read its environment anyway, but HQ's own settings and tokens stay out of it all the same
  const clean = cleanEnv();
  for (const k of Object.keys(clean)) if (/^(HQ_|GARTH_|TWILIO_|SPOTIFY_|SIGNAL_|PHONE_|CAR_)/.test(k)) delete clean[k];
  return { args, env: { ...clean, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } };
}

/**
 * The bridge's tool search (bin/mcp-bridge.mjs), for brains whose harness loads every tool up front: they see a few core
 * tools plus find_tools and use_tool. Claude Code defers its MCP tools itself, so it gets the full list. GARTH_TOOL_SEARCH=off
 * gives every brain the full list.
 */
export const bridgeSearch = (): Record<string, string> => (process.env.GARTH_TOOL_SEARCH === "off" ? {} : { HQ_TOOL_SEARCH: "1" });

const DEFAULT_TOOLS = "mcp__hq Bash Read Edit Write Glob Grep WebSearch WebFetch";
/** Tools Anthropic's API runs itself: a llama-server has nothing behind them. */
const SERVER_SIDE_TOOLS = ["WebSearch"];

/** One Claude Code process's command line and environment. The Local brain's differs only where its server does. */
export function claudeLaunch(opts: ClaudeCodeOptions, sessionId?: string, env: NodeJS.ProcessEnv = process.env): { args: string[]; env: NodeJS.ProcessEnv } {
  if (opts.contact) {
    if (sessionId) throw new Error("a contact agent never resumes a session");
    return contactLaunch(opts, env);
  }
  const local = opts.local;
  const mcp: { mcpServers: Record<string, unknown> } = {
    mcpServers: {
      hq: { command: process.execPath, args: [opts.mcpBridge], env: { HQ_API: opts.hqApi, HQ_TOKEN: opts.hqToken, HQ_CHANNEL: opts.channelId, HQ_GARTH_KEY_FILE: opts.garthKeyFile ?? "", ...(local ? bridgeSearch() : {}) } },
    },
  };
  if (opts.guest) {
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--system-prompt", opts.systemPrompt,
      "--tools", "",
      "--setting-sources", "",
      "--disable-slash-commands",
      "--mcp-config", JSON.stringify(mcp),
      "--strict-mcp-config",
      "--permission-mode", "default",
      "--allowedTools", "mcp__hq",
      ...(opts.model ?? env.GARTH_CC_MODEL ? ["--model", (opts.model ?? env.GARTH_CC_MODEL)!] : []),
      ...(sessionId ? ["--resume", sessionId] : []),
    ];
    return { args, env: { ...cleanEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } };
  }
  const allowed = (env.GARTH_ALLOWED_TOOLS ?? DEFAULT_TOOLS).split(/[\s,]+/).filter((t) => t && !(local && SERVER_SIDE_TOOLS.includes(t)));
  // bcl (bcl.ts): asked once, at this start. The setting off: no link, and nothing below changes.
  const link = local ? undefined : opts.bcl?.();
  const base = link?.base();
  const recall = base ? link?.elide?.(opts.channelId) : undefined;
  const bclEnv = link ? bclClaudeEnv(base, opts.channelId, cleanEnv(), recall?.key) : undefined;
  if (recall && bclEnv?.ANTHROPIC_BASE_URL) {
    // phase 2, elision on: its requests carry the channel's key, and bcl_recall reads back what was elided in this
    // channel (by design: one channel is one operator conversation, so a later process of it may read an earlier one's).
    // The token is the channel's key, HMAC(HQ's per-launch secret, channel): bcl serves only that channel's folds to it.
    // It goes in the environment and the config names it (Claude Code expands ${VAR} in MCP headers), so it is never
    // in the arguments, which other local processes can read.
    mcp.mcpServers.bcl = { type: "http", url: recall.mcpUrl, headers: { "x-bcl-session": bclSessionId(opts.channelId), Authorization: `Bearer \${${BCL_RECALL_TOKEN_ENV}}` } };
    bclEnv[BCL_RECALL_TOKEN_ENV] = recall.key;
    allowed.push("mcp__bcl");
  }
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--replay-user-messages", // how a steer is known to have been taken up
    local?.replaceSystemPrompt ? "--system-prompt" : "--append-system-prompt", opts.systemPrompt,
    "--mcp-config", JSON.stringify(mcp),
    "--strict-mcp-config",
    "--permission-mode", env.GARTH_PERMISSION_MODE ?? "acceptEdits",
    "--allowedTools", ...allowed,
    ...(local ? ["--disallowedTools", ...SERVER_SIDE_TOOLS] : []),
    ...(opts.model ?? env.GARTH_CC_MODEL ? ["--model", (opts.model ?? env.GARTH_CC_MODEL)!] : []),
    // the operator, 2026-11-28: an Opus advisor for the Sonnet main model (Claude's own brains only, never the local model)
    ...(!local && env.GARTH_CC_ADVISOR ? ["--advisor", env.GARTH_CC_ADVISOR] : []),
    ...(sessionId ? ["--resume", sessionId] : []),
  ];
  // ...and Haiku for web fetches and Claude Code's other quick internal calls
  const fast: Record<string, string> = !local && env.GARTH_CC_FAST_MODEL ? { ANTHROPIC_SMALL_FAST_MODEL: env.GARTH_CC_FAST_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL: env.GARTH_CC_FAST_MODEL } : {};
  // the channel this brain speaks in, for what its shell starts: a pilot the order-lunch skill launches is announced here when it ends
  // (pilot-launch.sh). Just a name: it opens nothing
  const channel = { HQ_CHANNEL: opts.channelId };
  if (local) return { args, env: { ...cleanEnv(local.env()), ...channel } };
  if (!bclEnv) return { args, env: { ...cleanEnv(), ...fast, ...channel } }; // the setting off: as before bcl
  return { args, env: { ...cleanEnv(bclEnv), ...fast, ...channel } };
}

interface Turn {
  sink: Sink;
  resolve(): void;
  reject(e: Error): void;
  sawInit: boolean;
  closing?: NodeJS.Timeout; // its run ended with a steer unseen, which starts another: the last resort if that never comes
}

/** How long a turn stays open for a steer that was written but hasn't come back, with not a line from the process. */
const STEER_WAIT_MS = 15_000;

/** How long after an interrupt a run that ends in error_during_execution counts as the one it cut short. */
const INTERRUPT_WINDOW_MS = 30_000;

/**
 * G.A.R.T.H.'s brain on the local Claude Code harness: one persistent `claude -p` process in
 * stream-json mode. Each operator message is one turn; the session id is persisted so the
 * conversation survives Headquarters restarts (resumed with --resume).
 */
export class ClaudeCodeBrain {
  private proc: ChildProcess | null = null;
  private current: Turn | null = null;
  private stderr = "";
  private sessionId?: string;
  private dying?: Promise<void>; // an aborted process still on its way out
  private steers: string[] = []; // written mid-turn, and not yet echoed back as taken up
  private interrupts = 0; // interrupt requests sent, for their ids
  private interruptUntil = 0; // until then, a run that ends in error_during_execution is the one an interrupt cut short, not a failure
  private context = 0; // tokens in the last request G.A.R.T.H.'s own model was sent: what a compaction starts from
  private compacting = false; // Claude Code repeats its "compacting" status every 30 s: one start is reported
  private cancels = 0; // stop() and abort() calls: a turn or warm-up still waiting (on bcl's health, say) starts no process after one
  private cancelReason = "Claude Code was stopped";

  constructor(private opts: ClaudeCodeOptions) {
    this.sessionId = opts.sessionId;
  }

  async turn(text: string, sink: Sink): Promise<void> {
    const link = this.opts.bcl?.();
    if (!link) await this.dying; // the setting off: exactly as before bcl
    else {
      const cancels = this.cancels;
      await this.dying;
      this.goOn(cancels);
      if (!this.running()) {
        await link.ready(); // a process about to start: whether it goes through bcl is known first
        this.goOn(cancels); // aborted or stopped while waiting: no process, no message
      }
    }
    try {
      await this.once(text, sink);
    } catch (e) {
      // a stale/unknown session id makes claude exit before it starts; retry once fresh
      if (this.sessionId && (e as Error & { beforeInit?: boolean }).beforeInit) {
        console.warn(`[garth-cc] session ${this.sessionId} could not be resumed (${(e as Error).message}); starting a fresh one`);
        this.stop(); // the failed process is still exiting: don't reuse it
        this.sessionId = undefined;
        this.opts.onSession(undefined);
        return this.once(text, sink);
      }
      throw e;
    }
  }

  /** Start the Claude Code process ahead of the first message so the first reply is fast. */
  warm() {
    const link = this.opts.bcl?.();
    if (!link) return this.ensure(); // the setting off: synchronously, as before bcl
    const cancels = this.cancels;
    void link.ready().then(() => cancels === this.cancels && this.ensure()); // stopped or aborted meanwhile: no process
  }

  /** After an await on the way to starting a process: throws if the brain was stopped or the turn aborted meanwhile. */
  private goOn(cancels: number) {
    if (cancels !== this.cancels) throw new Error(this.cancelReason);
  }

  private running() {
    return !!this.proc && this.proc.exitCode === null;
  }

  stop() {
    this.cancels++;
    this.cancelReason = "Claude Code was stopped";
    const p = this.proc;
    this.proc = null;
    if (!p) return;
    p.removeAllListeners("close"); // a stopped process must not fail whatever turn comes next
    p.kill("SIGTERM");
  }

  /**
   * Give up on the current turn: its process goes and the turn rejects now, whatever the process does. The error
   * carries no beforeInit, so turn() doesn't take it for a stale session and run the message again. The next turn
   * starts a new process with --resume.
   */
  abort(reason: string) {
    this.cancels++;
    this.cancelReason = reason;
    const p = this.proc;
    this.proc = null;
    if (p) {
      p.removeAllListeners("close");
      this.dying = terminate(p);
    }
    this.fail(new Error(reason));
  }

  /**
   * The operator's new message, into the turn under way. Claude Code takes it up at the next gap between tools. If the run
   * is writing its last words, it finishes them, ends, and starts another for this: both belong to the one turn, so the turn
   * stays open until every steer has been echoed back and the run after it has ended. False if there's no turn to steer.
   */
  steer(text: string): boolean {
    if (!this.current || !this.proc || this.proc.exitCode !== null) return false;
    this.steers.push(text);
    // The operator, 2026-12-02: his message lands the moment he sends it, not at the next gap between tools (a long tool
    // call or a long answer held it back). Claude Code takes an interrupt in stream-json mode: it cancels the run, tool
    // included, and the message written behind it starts the next one. Seen with the real binary: a blocking Bash call was
    // cut at once, the run ended with subtype error_during_execution, and the steer was answered 0.7 s later. A compaction
    // is left to finish. GARTH_STEER_INTERRUPT=off brings back the wait for the next gap.
    if (!this.compacting && process.env.GARTH_STEER_INTERRUPT !== "off") {
      this.interruptUntil = Date.now() + INTERRUPT_WINDOW_MS;
      this.proc.stdin!.write(JSON.stringify({ type: "control_request", request_id: `hq_interrupt_${++this.interrupts}`, request: { subtype: "interrupt" } }) + "\n");
    }
    this.proc.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    return true;
  }

  private once(text: string, sink: Sink): Promise<void> {
    this.ensure();
    return new Promise((resolve, reject) => {
      this.current = { sink, resolve, reject, sawInit: false };
      this.proc!.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    });
  }

  private ensure() {
    if (this.proc && this.proc.exitCode === null) return;
    const { args, env } = claudeLaunch(this.opts, this.sessionId);
    this.stderr = "";
    this.steers = [];
    this.compacting = false;
    const proc = spawn(process.env.GARTH_CLAUDE_BIN ?? "claude", args, { cwd: this.opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    live.add(proc);
    proc.once("exit", () => live.delete(proc));
    proc.stderr!.on("data", (d) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => this.proc === proc && this.onLine(l));
    proc.stdin!.on("error", () => {}); // a write racing its exit (EPIPE) is the close handler's to report, not a crash
    proc.on("error", (e) => this.proc === proc && this.fail(new Error(`could not start Claude Code: ${e.message}`)));
    proc.on("close", (code) => {
      if (this.proc === proc) this.proc = null;
      if (this.current) {
        const err = new Error(`Claude Code exited (${code})${this.stderr ? ": " + this.stderr.trim().split("\n").slice(-3).join(" ") : ""}`) as Error & { beforeInit?: boolean };
        err.beforeInit = !this.current.sawInit;
        this.fail(err);
      }
    });
  }

  private fail(e: Error) {
    const t = this.current;
    this.current = null;
    this.steers = [];
    if (t) clearTimeout(t.closing);
    t?.reject(e);
  }

  /** Nothing has come for the steer this run left unseen: end the turn rather than leave it to the stall watchdog. */
  private closeSoon(t: Turn) {
    clearTimeout(t.closing);
    t.closing = setTimeout(() => {
      if (this.current !== t) return;
      this.current = null;
      this.steers = [];
      t.resolve();
    }, this.opts.steerWaitMs ?? STEER_WAIT_MS);
    t.closing.unref();
  }

  private onLine(line: string) {
    let j: Record<string, any>;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.type === "rate_limit_event") noteClaudeRateLimit(j); // the same figures a task's run reports: usage.ts on the outpost side
    const t = this.current;
    if (t?.closing) this.closeSoon(t);
    if (j.type === "user" && j.isReplay) {
      const content = j.message?.content;
      const at = this.steers.indexOf(typeof content === "string" ? content : (content?.[0]?.text ?? ""));
      if (at >= 0) this.steers.splice(at, 1);
    }
    if (j.session_id && j.session_id !== this.sessionId) {
      this.sessionId = j.session_id;
      this.opts.onSession(j.session_id);
    }
    if (j.type === "system" && j.subtype === "init" && t) t.sawInit = true;
    t?.sink.alive(); // every line counts: tool results, thinking, and sub-agents working under a silent Task call
    if (j.parent_tool_use_id) return; // sub-agent chatter stays out of G.A.R.T.H.'s voice
    if (j.type === "assistant") {
      const u = j.message?.usage;
      const n = (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
      if (n > 0) this.context = n;
    }
    const sink: Sink | undefined = t?.sink ?? this.opts.unprompted;
    if (!sink) return;

    // seen from Claude Code 2.1.321: status "compacting" (again every 30 s), then status null with compact_result, then
    // compact_boundary with the counts. A failure has no boundary.
    if (j.type === "system" && j.subtype === "status") {
      if (j.status === "compacting" && !this.compacting) {
        this.compacting = true;
        sink.compaction?.({ phase: "start", tokens: this.context || undefined });
      } else if (j.status !== "compacting" && this.compacting && j.compact_result && j.compact_result !== "success") {
        this.compacting = false;
        sink.compaction?.({ phase: "end", failed: true });
      }
    } else if (j.type === "system" && j.subtype === "compact_boundary") {
      const m = j.compact_metadata ?? {};
      this.compacting = false;
      if (m.post_tokens) this.context = m.post_tokens;
      sink.compaction?.({ phase: "end", before: m.pre_tokens, after: m.post_tokens, ms: m.duration_ms });
    } else if (j.type === "result" && this.compacting) {
      this.compacting = false; // the run ended with no boundary: whatever happened, it isn't compacting now
      sink.compaction?.({ phase: "end" });
    }

    if (j.type === "stream_event") {
      const ev = j.event;
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") sink.delta(ev.delta.text);
    } else if (j.type === "assistant") {
      let said = "";
      for (const b of j.message?.content ?? []) {
        if (b.type === "text") said += b.text;
        else if (b.type === "tool_use") {
          const what = describe(b.name, b.input ?? {}, this.opts.cwd);
          if (what) sink.activity(what);
        }
      }
      if (said.trim()) sink.message(said.trim());
    } else if (j.type === "result") {
      if (!t) return this.opts.unprompted?.end();
      const cut = j.subtype === "error_during_execution" && Date.now() < this.interruptUntil; // the run an interrupt ended: no failure
      if ((cut || !j.is_error) && this.steers.length) return this.closeSoon(t);
      clearTimeout(t.closing);
      this.current = null;
      this.steers = [];
      if (j.is_error && !cut) {
        // a stale --resume ("No conversation found") fails with a result before the session ever starts
        const err = new Error(String(j.result ?? j.subtype ?? "Claude Code error")) as Error & { beforeInit?: boolean };
        err.beforeInit = !t.sawInit;
        t.reject(err);
      } else t.resolve();
    }
  }
}

export function describe(name: string, input: Record<string, any>, cwd: string): string {
  const rel = (p?: string) => (p ? path.relative(cwd, p) || p : "");
  if (name.startsWith("mcp__hq__")) {
    const tool = name.slice(9);
    const hint = input.title ?? input.question ?? input.note ?? input.cmd ?? input.path ?? input.taskId ?? "";
    return `${tool.replace(/_/g, " ")}${hint ? ": " + String(hint).slice(0, 70) : ""}`;
  }
  switch (name) {
    case "Bash":
      return `$ ${String(input.command ?? "").split("\n")[0].slice(0, 80)}`;
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return `${name.toLowerCase()} ${rel(input.file_path ?? input.notebook_path)}`;
    case "Grep":
    case "Glob":
      return `search ${input.pattern ?? ""}`;
    case "WebSearch":
      return `web search: ${input.query ?? ""}`;
    case "WebFetch":
      return `fetch ${input.url ?? ""}`;
    case "ToolSearch":
    case "TodoWrite":
      return ""; // harness bookkeeping, not worth showing
    case "Task":
    case "Agent":
      return `sub-agent: ${input.description ?? ""}`;
    default:
      return name;
  }
}
