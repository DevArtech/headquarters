import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Agent, Op, OpArgs, TaskEvent } from "@hq/protocol";
import { newId } from "@hq/protocol";
import { adapters, type RunHandle } from "./harness/index.js";
import { codeManifest, rollbackCode, writeCode } from "./code.js";
import { burnReset, resetsReading } from "./usage/index.js";
import type { AgentLedger } from "./survivors.js";
import * as worktrees from "./worktree.js";

export interface OpsCtx {
  outpostId: string;
  emitEvent(taskId: string, agentId: string, event: TaskEvent): void;
  agentsChanged(agents: Agent[]): void;
  /** Where agent PIDs go, for the next boot if this process dies without stopping them. */
  ledger?: AgentLedger;
}

/**
 * An agent, across every process of its session, of which only one is ever alive. handle: the latest process, unset only
 * in the moment before a dropped agent's follow-up starts. closed: that process has gone. queue: follow-ups waiting for it.
 */
interface Live { agent: Agent; handle?: RunHandle; closed: boolean; queue: string[]; allowedTools?: string[]; cwd?: string; model?: string; advisor?: string; isolate?: boolean; mainCwd?: string; readOnly?: boolean }

/** Harnesses that edit files, and so get a worktree of their own when asked to (shell tasks run in place). */
const ISOLATED = new Set(["claude", "codex"]);

const isTerminal = (type: string) => type === "result" || type === "error";
const isAlive = (status: Agent["status"]) => status === "starting" || status === "running" || status === "waiting";

/** Everything an Outpost can be asked to do, keyed by op. */
export class Ops {
  private live = new Map<string, Live>();

  constructor(private ctx: OpsCtx) {}

  agents(): Agent[] {
    return [...this.live.values()].map((l) => l.agent);
  }

  async handle<K extends Op>(op: K, args: OpArgs<K>): Promise<unknown> {
    switch (op) {
      case "fs.list": {
        const { path: p } = args as OpArgs<"fs.list">;
        const dir = expand(p);
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return entries
          .filter((e) => !e.name.startsWith(".") || e.name === ".env.example")
          .map((e) => ({ name: e.name, dir: e.isDirectory() }))
          .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      }
      case "fs.read": {
        const { path: p, maxBytes = 200_000 } = args as OpArgs<"fs.read">;
        const buf = await fs.readFile(expand(p));
        return { content: buf.subarray(0, maxBytes).toString("utf8"), truncated: buf.length > maxBytes, size: buf.length };
      }
      case "fs.write": {
        const { path: p, content } = args as OpArgs<"fs.write">;
        await fs.mkdir(path.dirname(expand(p)), { recursive: true });
        await fs.writeFile(expand(p), content);
        return { bytes: Buffer.byteLength(content) };
      }
      case "exec": {
        const { cmd, cwd, timeoutMs = 30_000 } = args as OpArgs<"exec">;
        return new Promise((resolve) =>
          execFile("/bin/sh", ["-c", cmd], { cwd: cwd ? expand(cwd) : os.homedir(), timeout: timeoutMs, maxBuffer: 2_000_000 }, (err, stdout, stderr) =>
            resolve({ code: err ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1) : 0, stdout: stdout.slice(-20_000), stderr: stderr.slice(-5_000) }),
          ),
        );
      }
      case "agent.run": {
        const a = args as OpArgs<"agent.run">;
        const adapter = adapters[a.harness];
        const agentId = newId("a_");
        const emit = this.emitter(a.taskId, agentId);
        const mainCwd = a.cwd ? expand(a.cwd) : undefined;
        // a worktree of its own, from a snapshot of the tree as it is now (docs/isolation.md); none when there is no repo
        const isolate = !!a.isolate && ISOLATED.has(a.harness) && a.lane !== "cloud";
        const worktree = isolate ? await worktrees.prepare(a.taskId, mainCwd ?? process.cwd(), { fresh: true }) : undefined;
        const cwd = worktree?.cwd ?? mainCwd;
        const opts = { agentId, taskId: a.taskId, instruction: a.instruction, cwd, allowedTools: a.allowedTools, model: a.model, advisor: a.advisor, readOnly: a.readOnly };
        let handle: RunHandle;
        if (a.lane === "cloud") {
          if (!adapter.runCloud) throw new Error(`${a.harness} has no cloud lane on this outpost yet`);
          handle = adapter.runCloud(opts, emit);
        } else {
          handle = adapter.run(opts, emit);
        }
        const agent: Agent = { id: agentId, outpostId: this.ctx.outpostId, taskId: a.taskId, harness: a.harness, lane: a.lane, status: "starting", startedAt: Date.now(), updatedAt: Date.now() };
        this.track({ agent, closed: false, queue: [], allowedTools: a.allowedTools, cwd, model: a.model, advisor: a.advisor, isolate, mainCwd, readOnly: a.readOnly }, handle);
        if (worktree) emit({ type: "status", payload: `isolated: worktree ${worktree.path} on branch ${worktree.branch}` });
        return { agentId, ...(worktree ? { worktree } : {}) };
      }
      case "agent.send": {
        const a = args as OpArgs<"agent.send">;
        const l = this.live.get(a.agentId) ?? this.droppedAgent(a);
        // a follow-up keeps the run's extra tools (an older HQ doesn't send them)
        if (a.allowedTools) l.allowedTools = a.allowedTools;
        if (a.model) l.model = a.model;
        if (a.advisor) l.advisor = a.advisor;
        if (a.isolate !== undefined) l.isolate = a.isolate && ISOLATED.has(l.agent.harness);
        if (a.readOnly !== undefined) l.readOnly = a.readOnly;
        // a session never has two processes: they'd write the same files, and whichever finished first would end the task
        if (!l.closed) {
          l.queue.push(a.text);
          this.emitter(l.agent.taskId!, a.agentId)({ type: "status", payload: "follow-up waiting for the current process to close" }); // also marks the agent as busy
          return { ok: true, queued: true };
        }
        const worktree = await this.resume(l, a.text);
        return { ok: true, ...(worktree ? { worktree } : {}) };
      }
      case "agent.cancel": {
        const { agentId } = args as OpArgs<"agent.cancel">;
        const l = this.live.get(agentId);
        if (l) {
          l.queue.length = 0;
          if (!l.closed) l.handle?.cancel();
        }
        return { ok: true };
      }
      case "worktree.status":
        return worktrees.status((args as OpArgs<"worktree.status">).taskId);
      case "worktree.merge":
        return worktrees.merge((args as OpArgs<"worktree.merge">).taskId);
      case "worktree.remove": {
        const { taskId, dropBranch } = args as OpArgs<"worktree.remove">;
        return worktrees.remove(taskId, dropBranch);
      }
      case "cloud.list": {
        const { harness } = args as OpArgs<"cloud.list">;
        return (await adapters[harness].listCloud?.()) ?? [];
      }
      // update_outpost: always this outpost's own checkout, never a path HQ names
      case "files.manifest":
        return codeManifest();
      case "files.write":
        return writeCode(args as OpArgs<"files.write">);
      case "files.rollback":
        return rollbackCode(args as OpArgs<"files.rollback">);
      // reset credits: HQ's operator-only route (apps/hq/src/usage-resets.ts) is the only caller
      case "usage.resets.read": {
        const { service, account } = args as OpArgs<"usage.resets.read">;
        return resetsReading(service, account);
      }
      case "usage.resets.consume": {
        const { service, account, idempotencyKey } = args as OpArgs<"usage.resets.consume">;
        return burnReset(service, account, idempotencyKey);
      }
      default:
        throw new Error(`unsupported op ${op}`);
    }
  }

  private emitter(taskId: string, agentId: string) {
    return (e: Omit<TaskEvent, "ts"> & { ts?: number }) => {
      const l = this.live.get(agentId);
      if (l && isTerminal(e.type) && l.queue.length) {
        // the end of this run isn't the end of the task: a follow-up is next, and only the last run finishes it
        l.agent.updatedAt = Date.now();
        this.ctx.emitEvent(taskId, agentId, { ts: e.ts ?? Date.now(), type: "text", payload: `Before the follow-up (${e.type}): ${String(e.payload ?? "")}` });
        return;
      }
      if (l) {
        l.agent.updatedAt = Date.now();
        if (e.type === "status") l.agent.status = e.payload === "waiting" ? "waiting" : "running";
        if (e.type === "session" && typeof e.payload === "object" && e.payload) l.agent.sessionId = (e.payload as { sessionId?: string }).sessionId;
        if (e.type === "result") l.agent.status = "done";
        if (e.type === "error") l.agent.status = "failed";
        this.ctx.agentsChanged(this.agents());
      }
      this.ctx.emitEvent(taskId, agentId, { ts: e.ts ?? Date.now(), type: e.type, payload: e.payload });
    };
  }

  /** A follow-up for an agent this outpost has dropped (or never had: it restarted): HQ says what's needed to resume its session. */
  private droppedAgent(a: OpArgs<"agent.send">): Live {
    if (!a.taskId || !a.harness) throw new Error(`no agent ${a.agentId} on this outpost`);
    const holder = a.sessionId && [...this.live.values()].find((x) => !x.closed && x.agent.sessionId === a.sessionId);
    if (holder) throw new Error(`session ${a.sessionId} still has a live process, under agent ${holder.agent.id}`);
    const now = Date.now();
    return {
      agent: { id: a.agentId, outpostId: this.ctx.outpostId, taskId: a.taskId, harness: a.harness, lane: a.lane ?? "local", sessionId: a.sessionId, status: "starting", startedAt: now, updatedAt: now },
      closed: true,
      queue: [],
      allowedTools: a.allowedTools,
      model: a.model,
      advisor: a.advisor,
      cwd: a.cwd ? expand(a.cwd) : undefined,
      mainCwd: a.cwd ? expand(a.cwd) : undefined,
      isolate: !!a.isolate && ISOLATED.has(a.harness) && a.lane !== "cloud",
      readOnly: a.readOnly,
    };
  }

  /**
   * The agent's process has closed: the next turn of its session. Throws if it can't start. An isolated task's turn runs
   * in its worktree: the same one while it is there, or one made again from the current tree once its work was merged
   * (at the same path, so the harness finds its session again).
   */
  private async resume(l: Live, text: string) {
    const { id: agentId, taskId, harness, sessionId } = l.agent;
    const sid = l.handle?.sessionId ?? sessionId;
    if (!sid && harness !== "shell") throw new Error("agent has no session id to resume");
    const worktree = l.isolate ? await worktrees.prepare(taskId!, l.mainCwd ?? process.cwd(), { fresh: false }) : undefined;
    if (worktree) l.cwd = worktree.cwd;
    const handle = adapters[harness].send(sid ?? "", text, { agentId, taskId: taskId!, allowedTools: l.allowedTools, cwd: l.cwd, model: l.model, advisor: l.advisor, readOnly: l.readOnly }, this.emitter(taskId!, agentId));
    this.track(l, handle);
    return worktree;
  }

  private track(l: Live, handle: RunHandle) {
    const { agent } = l;
    l.handle = handle;
    l.closed = false;
    agent.status = "starting";
    this.live.set(agent.id, l);
    if (handle.pid) this.ctx.ledger?.add({ pid: handle.pid, agentId: agent.id, taskId: agent.taskId, harness: agent.harness });
    this.ctx.agentsChanged(this.agents());
    handle.done.then(() => this.closed(l, handle));
  }

  private closed(l: Live, handle: RunHandle) {
    const { agent } = l;
    l.closed = true;
    if (handle.pid) this.ctx.ledger?.remove(handle.pid);
    const next = l.queue.shift();
    if (next !== undefined) {
      // marked busy until the next turn has started (or failed to): preparing its worktree takes a moment
      l.closed = false;
      this.resume(l, next).catch((e) => {
        l.closed = true;
        // nothing else will end the task now: this run's own finish went by as text, since this was waiting
        l.queue.length = 0;
        this.emitter(agent.taskId!, agent.id)({ type: "error", payload: `The follow-up could not start: ${(e as Error).message}` });
        this.afterClose(l, handle);
      });
      return;
    }
    this.afterClose(l, handle);
  }

  private afterClose(l: Live, handle: RunHandle) {
    const { agent } = l;
    // its finish went by as text and the follow-up was then cancelled: it isn't alive, so it mustn't look so
    if (isAlive(agent.status)) {
      agent.status = "failed";
      this.ctx.agentsChanged(this.agents());
    }
    // keep finished agents visible briefly so the graph can show the handoff, then drop them
    setTimeout(() => {
      if (this.live.get(agent.id) === l && l.handle === handle && l.closed && !l.queue.length) {
        this.live.delete(agent.id);
        this.ctx.agentsChanged(this.agents());
      }
    }, 15_000);
  }

  /** On the way out, synchronously: every agent still alive gets its SIGTERM. Any that won't go are in the ledger for the next boot. */
  stopAll() {
    for (const l of this.live.values()) {
      l.queue.length = 0;
      if (!l.closed) l.handle?.cancel();
    }
  }
}

function expand(p: string) {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}
