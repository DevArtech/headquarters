import type { Agent, Harness, Lane, Task, TaskEvent } from "@hq/protocol";
import { inferTopic, newId, taskTerms, termSimilarity } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import { lostHeldText, type HeldResult, type StoredTask } from "./task-log.js";
import { PHONE_DEVICE_ID, type World } from "./world.js";

/** After a reconnecting task's outpost says hello again: how long its agent has to show up alive or finish. */
const RECONNECT_GRACE = 60_000;
/**
 * After an outpost's list of agents leaves out a task's agent that was holding a result: how long before the task finishes
 * with what it has. The outpost sends what it buffered right after that list, so the real result would be here by then.
 */
const HELD_SETTLE = 5_000;
/** How long a task stays reconnecting when its outpost never comes back. */
const RECONNECT_TIMEOUT = 10 * 60_000;
const ALIVE = new Set<Agent["status"]>(["starting", "running", "waiting"]);

export interface NewTask {
  title: string;
  instruction: string;
  outpostId: string;
  harness: Harness;
  lane?: Lane;
  cwd?: string;
  allowedTools?: string[]; // extra tools / permission rules for its agent, on top of the harness defaults
  createdBy: "user" | "garth";
  channelId?: string;
  topic?: string; // cloud of related work; the first parent's, or inferred from earlier tasks, when not given
  parentIds?: string[]; // earlier tasks it came from or builds on; a retry or follow-up is looked for when none are given
  fromOperator?: boolean; // the operator asked for it (false: a task's result led G.A.R.T.H. to it)
}

const RETRY_WINDOW = 3 * 3600_000;

/**
 * The failed task a new one retries, when G.A.R.T.H. didn't say: the latest task in the same channel that
 * failed or was cancelled shortly before, under the same title or with much the same instruction, and that
 * nothing has retried yet.
 */
function retryOf(t: Pick<Task, "title" | "instruction" | "channelId">, at: number, earlier: Task[]): Task | undefined {
  const terms = taskTerms(t);
  return earlier
    .filter((e) =>
      (e.status === "failed" || e.status === "cancelled") && e.channelId === t.channelId &&
      e.createdAt < at && at - e.updatedAt < RETRY_WINDOW && e.updatedAt <= at &&
      !earlier.some((x) => x.parentIds?.includes(e.id)) &&
      (e.title.trim().toLowerCase() === t.title.trim().toLowerCase() || termSimilarity(terms, taskTerms(e)) >= 0.5))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

const FOLLOW_UP_WINDOW = 24 * 3600_000;
const paths = (text: string) => text.match(/(?:~|\/)[\w.@-]+(?:\/[\w.@-]+)+/g) ?? [];

/**
 * The finished task a new one follows up, when G.A.R.T.H. didn't say: a task from the same channel in the
 * last day that it plainly builds on — it cites a file from that task's result, or reads like its work or
 * its result (more so under the same topic). The strongest match wins.
 */
function followUpOf(t: Pick<Task, "title" | "instruction" | "channelId" | "topic">, at: number, earlier: Task[]): Task | undefined {
  const terms = taskTerms(t);
  let best: { task?: Task; score: number } = { score: 0.35 };
  for (const e of earlier) {
    if (e.status !== "done" || e.channelId !== t.channelId || e.updatedAt > at || at - e.updatedAt > FOLLOW_UP_WINDOW) continue;
    const result = e.result ?? "";
    const score =
      Math.max(termSimilarity(terms, taskTerms(e)), termSimilarity(terms, taskTerms({ title: e.title, instruction: result }))) +
      (t.topic && t.topic.toLowerCase() === e.topic?.toLowerCase() ? 0.15 : 0) +
      (paths(result).some((p) => t.instruction.includes(p)) ? 0.5 : 0);
    if (score > best.score) best = { task: e, score };
  }
  return best.task;
}

/** A stretch of time in plain words: "45 seconds", "20 minutes", "2 hours". */
export function span(ms: number) {
  const s = Math.round(ms / 1000);
  const [n, unit] = s < 120 ? [s, "second"] : s < 2 * 3600 ? [Math.round(s / 60), "minute"] : [Math.round(s / 3600), "hour"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Task lifecycle: create → dispatch to an Outpost → ingest agent events → finish → notify. */
export class Tasks {
  /** Per outpost: the grace period after it reconnected, at the end of which its unclaimed reconnecting tasks fail. */
  private graceTimers = new Map<string, NodeJS.Timeout>();
  /** Running tasks being watched for silence, timed on HQ's clock: event times are the outpost's, which may differ. */
  private quiet = new Map<string, { updatedAt: number; since: number; warned: boolean }>();
  private silentMs = Number(process.env.GARTH_TASK_SILENT_MS) || 60 * 60_000; // read here: index.ts loads .env after its imports
  /** Tasks holding a result whose agent an outpost's list left out: finished with that result unless something changes first. */
  private heldTimers = new Map<string, NodeJS.Timeout>();
  /** Tasks holding a result, and since when their outpost has been offline. */
  private heldOffline = new Map<string, number>();

  constructor(private world: World, private fleet: Fleet) {
    world.on("agent.event", (m: { taskId: string; agentId: string; event: TaskEvent }) => this.onEvent(m));
    const every = Math.max(250, Math.min(60_000, this.silentMs / 4));
    let lastTick = Date.now();
    setInterval(() => {
      // the machine slept (or HQ froze): that wasn't the task being quiet
      const gap = Date.now() - lastTick;
      lastTick += gap;
      if (gap > Math.max(4 * every, 30_000)) for (const q of this.quiet.values()) q.since += gap;
      this.checkSilent();
      this.checkHeldOffline();
    }, every).unref();
    // tasks left running on remote outposts when HQ went down (see World): wait for their outposts to report
    world.on("outpost.hello", (outpostId: string) => this.onOutpostHello(outpostId));
    world.on("outpost.agents", (outpostId: string, agents: Agent[]) => this.reclaim(outpostId, agents));
    for (const t of world.tasks.values()) {
      if (t.status !== "reconnecting") continue;
      const deadline = (t.reconnectingSince ?? t.updatedAt) + RECONNECT_TIMEOUT;
      setTimeout(() => this.lose(t.id, "outpost did not reconnect after HQ restarted"), Math.max(0, deadline - Date.now())).unref();
    }
    // tasks from before topics and parents existed: file them oldest first, as if they had just been made
    const all = [...world.tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
    let filed = false;
    all.forEach((t, i) => {
      const earlier = all.slice(0, i);
      const legacy = t as Task & { parentId?: string }; // one parent per task, before parentIds
      if (legacy.parentId) (t.parentIds ??= [legacy.parentId]), delete legacy.parentId, (filed = true);
      if (!t.topic) (t.topic = inferTopic(t, earlier)), (filed = true);
      // no parentIds at all: filed before lineage existed (an empty list means none, on purpose)
      if (!t.parentIds) {
        const parent = retryOf(t, t.createdAt, earlier) ?? (t.fromOperator !== false ? followUpOf(t, t.createdAt, earlier) : undefined);
        (t.parentIds = parent ? [parent.id] : []), (filed = true);
      }
    });
    if (filed) world.changed();
  }

  /**
   * The topic to file a new task under: an existing topic matching the name given (any case), else the
   * name, else its first parent's, else inferred.
   */
  private topicFor(input: NewTask, parent?: Task): string {
    const earlier = [...this.world.tasks.values()];
    const name = input.topic?.trim();
    if (!name) return parent?.topic ?? inferTopic(input, earlier);
    return earlier.find((t) => t.topic?.toLowerCase() === name.toLowerCase())?.topic ?? name;
  }

  create(input: NewTask): Task {
    if (input.outpostId === PHONE_DEVICE_ID) throw new Error("the phone isn't an outpost: it can't run tasks");
    const now = Date.now();
    const earlier = [...this.world.tasks.values()];
    const named = [...new Set(input.parentIds ?? [])].flatMap((id) => this.world.tasks.get(id) ?? []);
    const found = named.length ? undefined : retryOf(input, now, earlier) ?? (input.fromOperator !== false ? followUpOf(input, now, earlier) : undefined);
    const parents = found ? [found] : named;
    const task: Task = {
      id: newId("t_"),
      title: input.title,
      instruction: input.instruction,
      outpostId: input.outpostId,
      harness: input.harness,
      lane: input.lane ?? "local",
      cwd: input.cwd,
      ...(input.allowedTools?.length ? { allowedTools: input.allowedTools } : {}),
      status: "queued",
      createdBy: input.createdBy,
      channelId: input.channelId,
      topic: this.topicFor(input, parents[0]),
      parentIds: parents.map((p) => p.id),
      ...(input.fromOperator !== undefined ? { fromOperator: input.fromOperator } : {}),
      createdAt: now,
      updatedAt: now,
      events: [],
      eventCount: 0,
    };
    this.world.tasks.set(task.id, task);
    this.world.changed();
    return task;
  }

  /**
   * Connect a task to more parents, or disconnect it from some. A parent must be older than the task,
   * so links always run forward in time and can never loop.
   */
  link(taskId: string, add: string[] = [], remove: string[] = [], fromGarth?: boolean): Task {
    const task = this.must(taskId);
    for (const id of add) {
      if (task.parentIds?.includes(id)) continue; // linked already, and it may have been archived since
      const p = this.must(id);
      if (p.createdAt >= task.createdAt) throw new Error(`${id} is not older than ${taskId}, so it can't be its parent`);
    }
    task.parentIds = [...new Set([...(task.parentIds ?? []), ...add])].filter((id) => !remove.includes(id));
    // whether it also hangs off G.A.R.T.H. (a task with no parents always does)
    if (fromGarth !== undefined) task.fromOperator = fromGarth;
    this.world.changed();
    return task;
  }

  async dispatch(task: Task): Promise<Task> {
    try {
      const res = (await this.fleet.request(task.outpostId, "agent.run", {
        taskId: task.id,
        harness: task.harness,
        lane: task.lane,
        instruction: task.instruction,
        cwd: task.cwd,
        ...(task.allowedTools?.length ? { allowedTools: task.allowedTools } : {}),
      })) as { agentId: string };
      task.agentId = res.agentId;
      task.status = "running";
    } catch (e) {
      task.status = "failed";
      task.error = (e as Error).message;
      this.world.notify({ level: "error", title: `Could not start: ${task.title}`, body: task.error, taskId: task.id });
      this.world.emit("task.finished", task);
    }
    task.updatedAt = Date.now();
    this.world.changed();
    return task;
  }

  async cancel(taskId: string) {
    const task = this.must(taskId);
    if (task.agentId) await this.fleet.request(task.outpostId, "agent.cancel", { agentId: task.agentId }).catch(() => {});
    task.status = "cancelled";
    delete task.reconnectingSince, delete task.held;
    task.updatedAt = Date.now();
    this.world.changed();
  }

  /**
   * Run a task again from the start, as the same task: stop its agent if it is still going, clear the
   * last result or error, and hand the instruction (or a revised one) to a fresh agent on the same
   * outpost and harness. Earlier events are kept, with a marker where the new run begins.
   */
  async restart(taskId: string, instruction?: string): Promise<Task> {
    const task = this.must(taskId);
    if (task.agentId) await this.fleet.request(task.outpostId, "agent.cancel", { agentId: task.agentId }).catch(() => {});
    if (instruction?.trim()) task.instruction = instruction.trim();
    delete task.agentId, delete task.result, delete task.error, delete task.reconnectingSince, delete task.held, delete task.heldSettled;
    task.status = "queued";
    this.world.addEvent(task, { ts: Date.now(), type: "status", payload: "restarted" });
    task.updatedAt = Date.now();
    this.world.changed();
    return this.dispatch(task);
  }

  async send(taskId: string, text: string) {
    const task = this.must(taskId);
    if (!task.agentId) throw new Error("task has no agent");
    task.status = "running";
    delete task.heldSettled; // a new run: its result is a finish of its own
    task.updatedAt = Date.now();
    this.world.changed();
    await this.fleet.request(task.outpostId, "agent.send", { agentId: task.agentId, text, ...(task.allowedTools?.length ? { allowedTools: task.allowedTools } : {}) });
  }

  /** An outpost that went away for good never reports its agents again: after RECONNECT_TIMEOUT, finish with the held result. */
  private checkHeldOffline(now = Date.now()) {
    for (const t of this.world.tasks.values()) {
      if (!t.held || this.world.outposts.get(t.outpostId)?.status === "online") {
        this.heldOffline.delete(t.id);
        continue;
      }
      const since = this.heldOffline.get(t.id) ?? now;
      this.heldOffline.set(t.id, since);
      if (now - since >= RECONNECT_TIMEOUT) this.settleHeld(t.id);
    }
  }

  private clearHeldTimer(taskId: string) {
    clearTimeout(this.heldTimers.get(taskId));
    this.heldTimers.delete(taskId);
  }

  /** Finish a task with the result its lost agent was holding, marked as such. False if it holds none. */
  private settleHeld(taskId: string): boolean {
    const task = this.world.tasks.get(taskId);
    const held = task?.held;
    if (!task || !held) return false;
    this.heldOffline.delete(taskId);
    this.onEvent({ taskId, agentId: task.agentId ?? "", event: { ts: Date.now(), type: held.kind, payload: lostHeldText(held) } });
    task.heldSettled = true;
    this.world.changed();
    return true;
  }

  /**
   * Warn once about a running task that has said nothing for GARTH_TASK_SILENT_MS. Informational: some shell tasks are
   * rightly quiet, so nothing is stopped. Any change to the task (an event, a follow-up, a reconnect) starts the count
   * over and it may warn again later; so does leaving "running", which is how needs_input and reconnecting are exempt.
   */
  checkSilent(now = Date.now()) {
    for (const id of this.quiet.keys()) if (this.world.tasks.get(id)?.status !== "running") this.quiet.delete(id);
    for (const t of this.world.tasks.values()) {
      if (t.status !== "running") continue;
      const q = this.quiet.get(t.id);
      if (!q || q.updatedAt !== t.updatedAt) {
        this.quiet.set(t.id, { updatedAt: t.updatedAt, since: now, warned: false });
        continue;
      }
      if (q.warned || now - q.since < this.silentMs) continue;
      q.warned = true;
      const quietFor = now - q.since;
      this.world.notify({ level: "warn", title: `Quiet task: ${t.title}`, body: `Still running, but it has said nothing for ${span(quietFor)}. It hasn't been stopped: some tasks are just quiet.`, taskId: t.id });
      this.world.emit("task.silent", t, quietFor);
    }
  }

  /** An outpost said hello: give its reconnecting tasks a little while to be claimed by a live agent or finished. */
  private onOutpostHello(outpostId: string) {
    clearTimeout(this.graceTimers.get(outpostId));
    this.graceTimers.delete(outpostId);
    // a task holding a result needs no grace: the outpost's list of agents, just behind this hello, settles it (reclaim)
    if (![...this.world.tasks.values()].some((t) => t.outpostId === outpostId && t.status === "reconnecting")) return;
    const timer = setTimeout(() => {
      this.graceTimers.delete(outpostId);
      for (const t of [...this.world.tasks.values()]) if (t.outpostId === outpostId) this.lose(t.id, "agent lost while HQ was down");
    }, RECONNECT_GRACE);
    timer.unref();
    this.graceTimers.set(outpostId, timer);
  }

  /**
   * An outpost reported its agents: a reconnecting task whose agent is still alive is running again. One whose
   * agent has ended (or isn't listed) stays reconnecting: the outpost's buffered events finish it, else the grace
   * period does.
   */
  private reclaim(outpostId: string, agents: Agent[]) {
    let changed = false;
    for (const t of this.world.tasks.values()) {
      if (t.outpostId !== outpostId) continue;
      if (t.held) {
        // a restarted outpost lists nothing of what it was running, and has no real result to send: don't wait forever
        const alive = agents.some((x) => x.id === t.agentId && ALIVE.has(x.status));
        if (alive) this.clearHeldTimer(t.id);
        else if (!this.heldTimers.has(t.id)) {
          this.heldTimers.set(t.id, setTimeout(() => {
            this.heldTimers.delete(t.id);
            this.settleHeld(t.id);
          }, HELD_SETTLE).unref());
        }
      }
      if (t.status !== "reconnecting") continue;
      // a task still queued when HQ went down may have had its agent started without HQ hearing the id back
      const a = agents.find((x) => (t.agentId ? x.id === t.agentId : x.taskId === t.id));
      if (!a || !ALIVE.has(a.status)) continue;
      t.agentId = a.id;
      t.status = a.status === "waiting" ? "needs_input" : "running";
      delete t.reconnectingSince;
      const event: TaskEvent = { ts: Date.now(), type: "status", payload: "reconnected after HQ restart" };
      this.world.addEvent(t, event);
      t.updatedAt = event.ts;
      this.world.toUi({ type: "task.event", taskId: t.id, event });
      changed = true;
    }
    if (changed) this.world.changed();
  }

  /** Give up on a task that is still reconnecting: fail it and tell G.A.R.T.H. */
  private lose(taskId: string, error: string) {
    const task = this.world.tasks.get(taskId);
    if (!task || task.status !== "reconnecting") return;
    if (this.settleHeld(taskId)) return;
    task.status = "failed";
    task.error = error;
    delete task.reconnectingSince;
    task.updatedAt = Date.now();
    this.world.notify({ level: "error", title: `Lost: ${task.title}`, body: error, taskId: task.id });
    this.world.emit("task.finished", task);
  }

  private onEvent({ taskId, agentId, event }: { taskId: string; agentId: string; event: TaskEvent }) {
    const task = this.world.tasks.get(taskId);
    // a restarted task's previous agent can still report as it winds down; only its current agent counts
    if (!task || (task.agentId && agentId !== task.agentId)) return;
    // an outpost re-sends a result or error it can't be sure arrived (the link died around then): count it once
    if (this.world.isRepeatedTerminal(task, event)) return;
    if (event.type === "finishing" && task.events.some((e) => e.type === "finishing" && e.ts === event.ts)) return; // re-sent the same way
    // a reconnecting task stays so on ordinary and status events (they may be buffered from an agent that has since
    // ended); its agent's listing (reclaim), a result or error event, or the grace period settles it
    if (task.status === "reconnecting") task.agentId ??= agentId;
    this.world.addEvent(task, event);
    task.updatedAt = event.ts;
    this.world.toUi({ type: "task.event", taskId, event });

    // kept on record, but an ended task stays ended: a cancelled agent's dying "exit" isn't a failure, and a late
    // line of output isn't a second finish. (A late result or error can still settle a done or failed task, e.g.
    // one given up as lost while HQ was down; follow-ups and restarts reopen a task before their agent reports.)
    const terminal = event.type === "result" || event.type === "error";
    if (task.status === "cancelled" || ((task.status === "done" || task.status === "failed") && !terminal)) {
      this.world.changed();
      return;
    }
    // it already finished with what its agent was holding, and that agent turns out to be alive: this is the better text
    // for the same finish, not a second one
    const replacing = terminal && !!task.heldSettled;
    if (terminal) delete task.held, delete task.heldSettled;
    // the agent has spoken for itself: one that held a result is listed as done just before that result, which starts a timer
    if (terminal || event.type === "finishing") this.clearHeldTimer(taskId);

    switch (event.type) {
      case "result":
        task.status = "done";
        task.result = String(event.payload ?? "");
        if (replacing) delete task.error;
        break;
      case "error":
        task.status = "failed";
        task.error = String(event.payload ?? "");
        if (replacing) delete task.result;
        break;
      case "finishing":
        task.held = event.payload as HeldResult;
        break;
      case "status":
        if (task.status === "reconnecting") break; // buffered from before; reclaim decides whether it is still alive
        if (event.payload === "waiting") task.status = "needs_input";
        else if (event.payload === "running") task.status = "running";
        break;
    }
    if (task.status !== "reconnecting") delete task.reconnectingSince;
    this.world.changed();
    if (!replacing && (task.status === "done" || task.status === "failed")) this.world.emit("task.finished", task);
  }

  private must(id: string): StoredTask {
    const t = this.world.tasks.get(id);
    if (!t) throw new Error(`no task ${id}`);
    return t;
  }
}
