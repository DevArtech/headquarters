import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { cleanEnv } from "@hq/outpost";
import { bridgeSearch, describe, terminate, type Sink } from "./garth-cc.js";

export interface CursorOptions {
  cwd: string; // the Headquarters repo: G.A.R.T.H. can read and modify it
  systemPrompt: string;
  agentId?: string;
  onAgent(id: string | undefined): void;
  model?: string;
  worker: string; // path to bin/cursor-worker.mjs
  mcpBridge: string; // path to bin/mcp-bridge.mjs
  hqApi: string;
  hqToken: string;
  garthKeyFile?: string; // where the bridge key is (secrets.ts): unlocks the Spotify and Signal tools
  channelId?: string; // tool calls from this agent are attributed to this channel
}

interface Turn {
  sink: Sink;
  said: string; // agent text since the last tool call, spoken as one message
}

type Json = Record<string, any>;

/**
 * G.A.R.T.H.'s brain on Cursor: a local Cursor agent run through the official @cursor/sdk, in its own
 * worker process (bin/cursor-worker.mjs) so the SDK can't take Headquarters down with it. Each
 * operator message is one agent.send; the agent id is persisted so the conversation survives
 * Headquarters restarts (Agent.resume). Fleet tools reach it through the same MCP bridge the other
 * harnesses use. The SDK's system-prompt override needs per-account enablement, so the persona is
 * given with the first message of a new agent instead.
 */
export class CursorBrain {
  private proc: ChildProcess | null = null;
  private ready: Promise<{ fresh: boolean }> | null = null; // agent open in the current worker
  private rpc = 0;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private current: Turn | null = null;
  private stderr = "";
  private agentId?: string;
  private dying?: Promise<void>; // an aborted worker still on its way out
  private unbriefed = false; // a new agent hasn't finished a run with the persona yet: an aborted first run may not have kept it

  constructor(private opts: CursorOptions) {
    this.agentId = opts.agentId;
  }

  async turn(text: string, sink: Sink): Promise<void> {
    await this.dying;
    const open = await this.ensure();
    const t: Turn = { sink, said: "" };
    this.current = t;
    try {
      if (open.fresh) this.unbriefed = true;
      open.fresh = false;
      const brief = this.unbriefed ? `[instructions]\n${this.opts.systemPrompt}\n[end instructions]\n\n` : "";
      const res = await this.request("send", { text: brief + text });
      this.unbriefed = false;
      this.flush(t);
      if (res.status !== "finished") throw new Error(res.error ?? `Cursor run ${res.status}`);
    } finally {
      if (this.current === t) this.current = null;
    }
  }

  /** Start the worker and open the agent ahead of the first message so the first reply is fast. */
  warm() {
    this.ensure().catch((e) => console.error("[garth] Cursor warm-up failed:", (e as Error).message));
  }

  stop() {
    this.proc?.kill("SIGTERM");
    this.proc = null;
    this.close(new Error("the Cursor worker was stopped"));
  }

  /** Give up on the current turn: the worker goes and its send rejects now. The next turn starts a new worker and Agent.resume. */
  abort(reason: string) {
    const p = this.proc;
    this.proc = null;
    if (p) this.dying = terminate(p);
    this.close(new Error(reason));
  }

  private ensure() {
    if (this.proc && this.proc.exitCode === null && this.ready) return this.ready;
    this.stderr = "";
    const proc = spawn(process.execPath, [this.opts.worker], { cwd: this.opts.cwd, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    proc.stderr!.on("data", (d) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    // once replaced, an old worker's lines and exit say nothing about the new one, which may be mid-turn on the same agent
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => this.proc === proc && this.onLine(l));
    proc.stdin!.on("error", () => {}); // a write racing its exit (EPIPE) is the close handler's to report, not a crash
    proc.on("error", (e) => this.proc === proc && this.close(new Error(`could not start the Cursor worker: ${e.message}`)));
    proc.on("close", (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.close(new Error(`Cursor worker exited (${code})${this.stderr ? ": " + this.stderr.trim().split("\n").slice(-3).join(" ") : ""}`));
    });
    const mcpServers = {
      hq: { command: process.execPath, args: [this.opts.mcpBridge], env: { HQ_API: this.opts.hqApi, HQ_TOKEN: this.opts.hqToken, HQ_CHANNEL: this.opts.channelId ?? "", HQ_GARTH_KEY_FILE: this.opts.garthKeyFile ?? "", ...bridgeSearch() } },
    };
    this.ready = this.request("open", { agentId: this.agentId, model: this.opts.model ?? process.env.GARTH_CURSOR_MODEL ?? "default", cwd: this.opts.cwd, mcpServers }).then(
      (res: { agentId: string; resumed: boolean }) => {
        if (res.agentId !== this.agentId) {
          this.agentId = res.agentId;
          this.opts.onAgent(res.agentId);
        }
        return { fresh: !res.resumed };
      },
    );
    this.ready.catch(() => {});
    return this.ready;
  }

  private request(op: string, params: Json): Promise<any> {
    const id = ++this.rpc;
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error("the Cursor worker isn't running")); // no process, no answer, ever
      this.pending.set(id, { resolve, reject });
      this.proc?.stdin?.write(JSON.stringify({ id, op, ...params }) + "\n");
    });
  }

  /** The worker is gone: everything waiting on it fails. */
  private close(e: Error) {
    this.ready = null;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private flush(t: Turn) {
    if (t.said.trim()) t.sink.message(t.said.trim());
    t.said = "";
  }

  private onLine(line: string) {
    let j: Json;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.id !== undefined) {
      const p = this.pending.get(j.id);
      this.pending.delete(j.id);
      if (j.error) p?.reject(new Error(j.error));
      else p?.resolve(j.result);
      return;
    }
    const t = this.current;
    if (!t) return;
    t.sink.alive(); // the worker also sends a bare "alive" for tool results, thinking and sub-agents
    if (j.event === "delta" && j.text) {
      t.said += j.text;
      t.sink.delta(j.text);
    } else if (j.event === "tool") {
      this.flush(t);
      const what = activity(j.tool, this.opts.cwd);
      if (what) t.sink.activity(what);
    } else if (j.event === "compaction") {
      t.sink.compaction?.(j.phase === "start" ? { phase: "start" } : { phase: "end", failed: !!j.failed });
    }
  }
}

/** A Cursor tool call as a few words, in the same style as the other brains. */
function activity(tool: Json | undefined, cwd: string): string {
  const a: Json = tool?.args ?? {};
  switch (tool?.type) {
    case "shell":
      return describe("Bash", { command: a.command }, cwd);
    case "read":
      return describe("Read", { file_path: a.path }, cwd);
    case "edit":
    case "write":
      return describe("Edit", { file_path: a.path }, cwd);
    case "grep":
    case "glob":
      return describe("Grep", { pattern: a.pattern ?? a.globPattern }, cwd);
    case "mcp":
      return describe(`mcp__${a.providerIdentifier}__${a.toolName}`, a.args ?? {}, cwd);
    case "task":
      return describe("Agent", { description: a.description }, cwd);
    case "updateTodos":
    case "readTodos":
    case "createPlan":
      return ""; // harness bookkeeping, not worth showing
    default:
      return tool?.type ?? "";
  }
}

/** Signed in with `Cursor.auth.login()` (an unexpired key in ~/.cursor/sdk/auth.json) or CURSOR_API_KEY. */
export function cursorSignedIn() {
  if (process.env.CURSOR_API_KEY) return true;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".cursor/sdk/auth.json"), "utf8"));
    return !auth.apiKeyExpiresAtMs || auth.apiKeyExpiresAtMs > Date.now();
  } catch {
    return false;
  }
}
