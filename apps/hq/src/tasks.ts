import type { Agent, Harness, Lane, Task, TaskEvent } from "@hq/protocol";
import { inferTopic, newId, taskTerms, termSimilarity } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import { lostHeldText, type HeldResult, type StoredTask } from "./task-log.js";
import { PHONE_DEVICE_ID, type World } from "./world.js";
import type { ExpertRuntime } from "./experts/runtime.js";
import { detectUsageLimit, resultIsLimit } from "./usage-limit.js";
import { keptLine, mergedLine, parseVerdict, reviewFailedText, reviewReason, reviewerHarness, reviewerPrompt, sensitiveAreas, type MergeAnswer, type WorktreeChange } from "./landing.js";

/** After a reconnecting task's outpost says hello again: how long its agent has to show up alive or finish. */
const RECONNECT_GRACE = 60_000;
/**
 * After an outpost's list of agents leaves out a task's agent that was holding a result: how long before the task finishes
 * with what it has. The outpost sends what it buffered right after that list, so the real result would be here by then.
 */
const HELD_SETTLE = 5_000;
/**
 * After the first list of agents an outpost sends once it has said hello leaves out a running task's agent: how long before
 * the task fails as lost. What the outpost buffered comes right after that list, so a real finish would be here by then.
 */
const UNLISTED_SETTLE = 8_000;
/** How long a task stays reconnecting when its outpost never comes back. */
const RECONNECT_TIMEOUT = 10 * 60_000;
const ALIVE = new Set<Agent["status"]>(["starting", "running", "waiting"]);
/** How long an outpost may take to make a task's worktree, or to record and merge its work. */
const WORKTREE_MS = 180_000;
/** Harnesses whose tasks get a worktree of their own by default. */
const ISOLATED = new Set<Harness>(["claude", "codex"]);
type WorktreeInfo = { branch: string; path: string; base: string; cwd?: string };

export interface NewTask {
  title: string;
  instruction: string;
  outpostId: string;
  harness: Harness;
  lane?: Lane;
  cwd?: string;
  allowedTools?: string[]; // extra tools / permission rules for its agent, on top of the harness defaults
  model?: string; // the model its agent runs on (claude harness only)
  advisor?: string; // an advisor model its agent can consult (claude harness only)
  expert?: string; // an Expert to run with (experts/runtime.ts)
  createdBy: "user" | "garth";
  channelId?: string;
  topic?: string; // cloud of related work; the first parent's, or inferred from earlier tasks, when not given
  parentIds?: string[]; // earlier tasks it came from or builds on; a retry or follow-up is looked for when none are given
  fromOperator?: boolean; // the operator asked for it (false: a task's result led G.A.R.T.H. to it)
  isolate?: boolean; // false: run in place, in the live checkout (unset: a worktree of its own when its cwd is in a git repo)
  review?: boolean; // true: reviewed before merging back (set only with the operator's approval); false or unset: never
  readOnly?: boolean; // read and test only (a reviewer)
  reviewOf?: string; // a reviewer: the task it reviews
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

/** Harnesses whose finish can be a subscription's usage limit. A shell task's output is its command's, so it never counts. */
const LIMITED = new Set<Harness>(["claude", "codex"]);

/**
 * A task has just finished, done or failed: mark it if a usage limit is what stopped it (usage-limit.ts), so it reads as
 * that and not as a real failure, and usage-wakes.ts can resume it. A "result" that is nothing but the limit message is a
 * failure too. agentText: the agent's own result, when the task's result has more on the end (a line on its merge-back).
 */
export function classifyFinish(task: StoredTask, agentText = task.result, now = Date.now()) {
  delete task.usageLimit;
  if (!LIMITED.has(task.harness)) return;
  if (task.status === "done" && resultIsLimit(agentText)) {
    task.status = "failed";
    task.error = task.result ?? agentText ?? "";
    delete task.result;
  }
  if (task.status !== "failed" || task.lost) return;
  const hit = detectUsageLimit(task.error, { now, harness: task.harness });
  if (hit) task.usageLimit = hit;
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
  private reconnectTimeout = Number(process.env.HQ_RECONNECT_TIMEOUT_MS) || RECONNECT_TIMEOUT; // read here: index.ts loads .env after its imports
  /** Outposts that have said hello and not listed their agents since: that first list is the one to go by. */
  private awaitingList = new Set<string>();
  /** Running tasks an outpost's first list left out, about to be failed as lost unless something changes. */
  private unlistedTimers = new Map<string, NodeJS.Timeout>();
  /** Follow-ups on their way, per task, and what to put back if none of them gets there. */
  private sending = new Map<string, { count: number; delivered: boolean; stamp: number; before: Pick<StoredTask, "status" | "heldSettled" | "lost"> }>();

  /** Experts (index.ts sets it): what a task with one runs with. Unset, a task's expert is refused. */
  experts?: ExpertRuntime;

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
    // a reviewer has finished: the task it reviewed lands (merged on a pass, kept on its branch otherwise)
    world.on("task.finished", (t: Task) => {
      if (t.reviewOf) void this.land(t.reviewOf);
    });
    for (const t of world.tasks.values()) {
      if (t.status !== "reconnecting") continue;
      const deadline = (t.reconnectingSince ?? t.updatedAt) + this.reconnectTimeout;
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
    const expert = input.expert?.trim() || undefined;
    if (expert && !this.experts?.exists(expert)) throw new Error(`no Expert ${expert}`);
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
      ...(input.model && input.harness === "claude" ? { model: input.model } : {}),
      ...(input.advisor && input.harness === "claude" ? { advisor: input.advisor } : {}),
      ...(expert ? { expert } : {}),
      ...(input.isolate === false ? { isolate: false } : {}),
      ...(input.review !== undefined ? { review: input.review } : {}),
      ...(input.readOnly ? { readOnly: true } : {}),
      ...(input.reviewOf ? { reviewOf: input.reviewOf } : {}),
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
  link(taskId: string, add: string[] = [], remove: string[] = [], fromGarth?: boolean, topic?: string): Task {
    const task = this.must(taskId);
    const cloud = topic?.trim();
    if (topic !== undefined && !cloud) throw new Error("a topic can't be empty");
    for (const id of add) {
      if (task.parentIds?.includes(id)) continue; // linked already, and it may have been archived since
      const p = this.must(id);
      if (p.createdAt >= task.createdAt) throw new Error(`${id} is not older than ${taskId}, so it can't be its parent`);
    }
    task.parentIds = [...new Set([...(task.parentIds ?? []), ...add])].filter((id) => !remove.includes(id));
    // whether it also hangs off G.A.R.T.H. (a task with no parents always does)
    if (fromGarth !== undefined) task.fromOperator = fromGarth;
    if (cloud) task.topic = cloud;
    this.world.changed();
    return task;
  }

  async dispatch(task: Task): Promise<Task> {
    try {
      // a task with an Expert gets its soul, map and tools ahead of the instruction (never saved in the task)
      if (task.expert && !this.experts) throw new Error(`no Expert ${task.expert}`);
      const run = this.experts ? await this.experts.prepare(task) : { instruction: task.instruction, allowedTools: task.allowedTools };
      const isolate = this.isolates(task);
      const res = (await this.fleet.request(task.outpostId, "agent.run", {
        taskId: task.id,
        harness: task.harness,
        lane: task.lane,
        instruction: run.instruction,
        cwd: task.cwd,
        ...(run.allowedTools?.length ? { allowedTools: run.allowedTools } : {}),
        ...(task.model ? { model: task.model } : {}),
        ...(task.advisor ? { advisor: task.advisor } : {}),
        ...(isolate ? { isolate: true } : {}),
        ...(task.readOnly ? { readOnly: true } : {}),
      }, isolate ? WORKTREE_MS : undefined)) as { agentId: string; worktree?: WorktreeInfo };
      task.agentId = res.agentId;
      this.noteWorktree(task, res.worktree);
      // only if nothing has settled it meanwhile: a quick agent's result or error can be read in the same socket read as this
      // reply, before this line runs, and "running" over it would leave a finished task running for good (its finish
      // already announced, and a re-sent copy dropped as a repeat). A cancel in the meantime stands the same way.
      if (task.status === "queued") task.status = "running";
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
    // its work was being reviewed: the review goes too, and nothing is merged (the worktree and branch stay)
    const reviewer = task.landing?.reviewTaskId;
    task.status = "cancelled";
    delete task.reconnectingSince, delete task.held, delete task.lost, delete task.landing, delete task.outcome;
    task.updatedAt = Date.now();
    this.world.changed();
    if (reviewer && this.world.tasks.get(reviewer)?.status === "running") await this.cancel(reviewer).catch(() => {});
    // a cancelled review lets its task land: it then keeps its work on its branch, unmerged
    if (task.reviewOf) void this.land(task.reviewOf);
  }

  /** Whether a task runs in a worktree of its own: claude and codex tasks, unless told not to (a reviewer never does). */
  private isolates(task: Task) {
    return task.isolate !== false && !task.readOnly && ISOLATED.has(task.harness) && task.lane !== "cloud";
  }

  private noteWorktree(task: Task, wt: WorktreeInfo | undefined) {
    if (!wt) return;
    task.worktree = { branch: wt.branch, path: wt.path, base: wt.base };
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
    delete task.agentId, delete task.sessionId, delete task.result, delete task.error, delete task.reconnectingSince, delete task.held, delete task.heldSettled, delete task.lost;
    delete task.worktree, delete task.landing, delete task.outcome; // a fresh worktree; the old one's branch is put aside, not lost
    delete task.usageLimit;
    task.status = "queued";
    this.world.addEvent(task, { ts: Date.now(), type: "status", payload: "restarted" });
    task.updatedAt = Date.now();
    this.world.changed();
    return this.dispatch(task);
  }

  /**
   * A follow-up to a task's agent. The outpost runs it now, or once the agent's current process closes ({ queued: true }).
   * The task reads as running from here on; if the message doesn't get there, it goes back to what it was, unless
   * something has happened to it meanwhile. The session and the rest go along for an outpost that has dropped the agent.
   */
  async send(taskId: string, text: string): Promise<{ queued?: boolean }> {
    const task = this.must(taskId);
    if (!task.agentId) throw new Error("task has no agent");
    if (task.landing) throw new Error(`task ${taskId}'s work is being ${task.landing.stage === "reviewing" ? "reviewed" : "merged back"}: wait for it to finish`);
    const going = this.sending.get(taskId) ?? { count: 0, delivered: false, stamp: 0, before: { status: task.status, heldSettled: task.heldSettled, lost: task.lost } };
    going.count++;
    this.sending.set(taskId, going);
    task.status = "running";
    delete task.heldSettled, delete task.lost; // a new run: its result is a finish of its own
    const usageLimit = task.usageLimit; // put back with the rest if the follow-up never gets there
    delete task.usageLimit;
    going.stamp = task.updatedAt = Date.now();
    this.world.changed();
    try {
      const res = (await this.fleet.request(task.outpostId, "agent.send", {
        agentId: task.agentId,
        text,
        taskId,
        harness: task.harness,
        lane: task.lane,
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        ...(task.model ? { model: task.model } : {}),
        ...(task.advisor ? { advisor: task.advisor } : {}),
        ...((this.experts?.allowedTools(task) ?? task.allowedTools)?.length ? { allowedTools: this.experts?.allowedTools(task) ?? task.allowedTools } : {}),
        // only a task that did run in a worktree: one that ran in place (no repo, or from before worktrees) resumes there,
        // where its harness keeps its session
        ...(task.worktree && this.isolates(task) ? { isolate: true } : {}),
        ...(task.readOnly ? { readOnly: true } : {}),
      }, task.worktree ? WORKTREE_MS : undefined)) as { queued?: boolean; worktree?: WorktreeInfo } | undefined;
      going.delivered = true;
      if (res?.worktree) this.noteWorktree(task, res.worktree), this.world.changed();
      return { ...(res?.queued ? { queued: true } : {}) };
    } finally {
      if (--going.count === 0) {
        this.sending.delete(taskId);
        if (!going.delivered && task.status === "running" && task.updatedAt === going.stamp) {
          const { status, heldSettled, lost } = going.before;
          task.status = status;
          if (heldSettled) task.heldSettled = heldSettled;
          if (lost) task.lost = lost;
          if (usageLimit && status === "failed") task.usageLimit = usageLimit;
          task.updatedAt = Date.now();
          this.world.changed();
        }
      }
    }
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
      if (now - since >= this.reconnectTimeout) this.settleHeld(t.id);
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
      if (t.status !== "running" || t.landing) continue; // landing: its agent is done, and its reviewer has a watch of its own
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
    this.awaitingList.add(outpostId);
    // work that was landing when HQ (or this outpost) went down carries on, once the outpost has settled in
    for (const t of this.world.tasks.values()) if (t.outpostId === outpostId && t.landing) setTimeout(() => void this.land(t.id), 2_000).unref();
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
   *
   * The first list after a hello is the whole truth about that outpost, whatever HQ last believed. A running task it leaves
   * out has lost its agent (the outpost restarted, while HQ stayed up) and fails, after a moment for any finish sent right
   * behind the list. A task given up as lost whose agent is on any list, later or sooner, comes back: being wrong about a
   * live agent can be undone, so failing one early costs a notification and not the work.
   */
  private reclaim(outpostId: string, agents: Agent[]) {
    const first = this.awaitingList.delete(outpostId);
    let changed = false;
    for (const t of this.world.tasks.values()) {
      if (t.outpostId !== outpostId) continue;
      const listed = agents.find((x) => (t.agentId ? x.id === t.agentId : x.taskId === t.id));
      if (listed && ALIVE.has(listed.status)) {
        this.clearUnlisted(t.id);
        if ((t.lost && t.status === "failed") || (t.heldSettled && (t.status === "done" || t.status === "failed"))) {
          this.revive(t, listed);
          changed = true;
          continue;
        }
      } else if (first && t.agentId && !t.held && !t.landing && (t.status === "running" || t.status === "needs_input") && !this.unlistedTimers.has(t.id)) {
        this.unlistedTimers.set(t.id, setTimeout(() => this.settleUnlisted(t.id), UNLISTED_SETTLE).unref());
      }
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

  private clearUnlisted(taskId: string) {
    clearTimeout(this.unlistedTimers.get(taskId));
    this.unlistedTimers.delete(taskId);
  }

  /** The wait after a list that left this running task out is over: unless its agent has shown up or spoken since, it is lost. */
  private settleUnlisted(taskId: string) {
    this.unlistedTimers.delete(taskId);
    const t = this.world.tasks.get(taskId);
    if (!t || !t.agentId || t.held || t.landing || (t.status !== "running" && t.status !== "needs_input")) return;
    // offline again: nothing has been learned since, and its next hello brings a new list
    if (this.world.outposts.get(t.outpostId)?.status !== "online") return;
    // a follow-up on its way may be starting that agent: look again once it has had its answer
    if (this.sending.has(taskId)) return void this.unlistedTimers.set(taskId, setTimeout(() => this.settleUnlisted(taskId), UNLISTED_SETTLE).unref());
    const a = this.world.agents.get(t.agentId);
    if (a && ALIVE.has(a.status)) return;
    this.fail(t, "agent lost: its outpost restarted without it, and any process it left was stopped. A follow-up resumes its session.");
  }

  /** Give up on a task that is still reconnecting: fail it and tell G.A.R.T.H. */
  private lose(taskId: string, error: string) {
    const task = this.world.tasks.get(taskId);
    if (!task || task.status !== "reconnecting") return;
    if (this.settleHeld(taskId)) return;
    this.fail(task, error);
  }

  private fail(task: StoredTask, error: string) {
    task.status = "failed";
    task.error = error;
    task.lost = Date.now();
    delete task.reconnectingSince;
    task.updatedAt = Date.now();
    this.world.changed();
    this.world.notify({ level: "error", title: `Lost: ${task.title}`, body: error, taskId: task.id });
    this.world.emit("task.finished", task);
  }

  /** It was finished for want of news of its agent, and here is that agent, alive: the task isn't over. */
  private revive(t: StoredTask, a: Agent) {
    const wasLost = !!t.lost;
    t.agentId = a.id;
    t.status = a.status === "waiting" ? "needs_input" : "running";
    delete t.error, delete t.lost, delete t.usageLimit;
    const event: TaskEvent = { ts: Date.now(), type: "status", payload: "its agent turned out to be alive, so this task is running again" };
    this.world.addEvent(t, event);
    t.updatedAt = event.ts;
    this.world.toUi({ type: "task.event", taskId: t.id, event });
    if (!wasLost) return; // it finished with a warning and no alarm: the real result replaces that (onEvent)
    this.world.notify({ level: "info", title: `Back: ${t.title}`, body: "It was reported lost, but its agent is alive and it is running again.", taskId: t.id });
    this.world.emit("task.revived", t);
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
    if (event.type === "session") {
      const sessionId = (event.payload as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sessionId === "string" && sessionId) task.sessionId = sessionId;
    }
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
    if (terminal) delete task.held, delete task.heldSettled, delete task.lost, this.clearUnlisted(taskId);
    // the agent has spoken for itself: one that held a result is listed as done just before that result, which starts a timer
    if (terminal || event.type === "finishing") this.clearHeldTimer(taskId);

    // an isolated task's finish waits for its work to land: checked, maybe reviewed, merged back or kept on its branch
    if (terminal && task.landing) {
      if (task.outcome && replacing) task.outcome = { kind: event.type as "result" | "error", text: String(event.payload ?? "") };
      this.world.changed();
      return;
    }
    if (terminal && !replacing && task.worktree && !task.readOnly) {
      task.outcome = { kind: event.type as "result" | "error", text: String(event.payload ?? "") };
      task.landing = { stage: "checking" };
      task.status = "running";
      delete task.reconnectingSince;
      this.world.changed();
      void this.land(taskId);
      return;
    }

    switch (event.type) {
      case "result":
        task.status = "done";
        task.result = String(event.payload ?? "");
        delete task.error; // from an earlier run, or a failure that this result shows was wrong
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
    if (task.status === "done" || task.status === "failed") classifyFinish(task);
    this.world.changed();
    if (!replacing && (task.status === "done" || task.status === "failed")) this.world.emit("task.finished", task);
  }

  /** Tasks whose landing is under way right now, and those to look at again once it is (something changed meanwhile). */
  private landingNow = new Set<string>();
  private landAgain = new Set<string>();

  /**
   * Land an isolated task's work (docs/isolation.md), one step at a time, each one safe to repeat after a restart:
   * checking (the outpost records the work on its branch and says what changed), then reviewing (a major change only:
   * a fresh read-only reviewer), then merging (applied to the main tree, all or nothing). The task then finishes with
   * its agent's outcome plus a line saying what happened to its work.
   */
  async land(taskId: string): Promise<void> {
    if (this.landingNow.has(taskId)) return void this.landAgain.add(taskId);
    this.landingNow.add(taskId);
    try {
      await this.landStep(taskId);
    } catch (e) {
      const task = this.world.tasks.get(taskId);
      if (task?.landing) {
        const why = `merging back failed: ${(e as Error).message}`;
        this.landed(task, task.worktree ? keptLine(task.worktree.branch, why, task.worktree.path) : why);
      }
    } finally {
      this.landingNow.delete(taskId);
      if (this.landAgain.delete(taskId)) void this.land(taskId);
    }
  }

  private async landStep(taskId: string) {
    const task = this.world.tasks.get(taskId);
    if (!task?.landing || !task.worktree) return;
    const outcome = task.outcome ?? { kind: "result" as const, text: task.result ?? "" };
    const { branch } = task.worktree;
    const ask = <T>(op: "worktree.status" | "worktree.merge") => this.fleet.request(task.outpostId, op, { taskId }, WORKTREE_MS) as Promise<T>;
    const change = await ask<WorktreeChange>("worktree.status");
    task.worktree = { branch: change.branch, path: change.path, base: change.base };
    // merged already (HQ went down right after): it finishes as it would have
    if (change.merged) return this.landed(task, mergedLine({ branch, files: change.merged }));
    if (outcome.kind === "error") {
      if (!change.files.length) {
        await this.fleet.request(task.outpostId, "worktree.remove", { taskId, dropBranch: true }).catch(() => {});
        return this.landed(task);
      }
      return this.landed(task, keptLine(branch, `the task failed, so its ${change.files.length} changed file(s) were not merged`, change.path));
    }
    if (!change.files.length) {
      await this.fleet.request(task.outpostId, "worktree.remove", { taskId, dropBranch: true }).catch(() => {});
      return this.landed(task, "No files were changed, so there was nothing to merge back.");
    }

    let reviewed: string | undefined;
    if (task.landing.stage === "checking") {
      const reason = reviewReason(task.review, change);
      if (!reason) task.landing = { stage: "merging" };
      else {
        const outpost = this.world.outposts.get(task.outpostId);
        const available = new Set((outpost?.harnesses ?? []).filter((h) => h.available).map((h) => h.id as string));
        const reviewer_harness = reviewerHarness(task.harness, available);
        const reviewer = this.create({
          title: `Review: ${task.title}`.slice(0, 80),
          instruction: reviewerPrompt({ instruction: task.instruction, result: outcome.text, change, reason }),
          outpostId: task.outpostId,
          harness: reviewer_harness,
          cwd: change.path,
          createdBy: "garth",
          channelId: task.channelId,
          topic: task.topic,
          parentIds: [task.id],
          fromOperator: false,
          isolate: false,
          review: false,
          readOnly: true,
          reviewOf: task.id,
          // a different model reviews: so a Claude writer's own model choice never carries over
          ...(reviewer_harness === "claude" && task.harness === "claude" && task.model ? { model: task.model } : {}),
        });
        task.landing = { stage: "reviewing", reviewTaskId: reviewer.id };
        this.world.addEvent(task, { ts: Date.now(), type: "status", payload: `under review by ${reviewer.id}: ${reason}` });
        this.world.changed();
        await this.dispatch(reviewer);
      }
    }
    if (task.landing.stage === "reviewing") {
      const reviewer = this.world.tasks.get(task.landing.reviewTaskId ?? "");
      if (!reviewer) return this.landed(task, keptLine(branch, "its reviewer task is gone, so it was not merged", change.path));
      if (reviewer.status === "cancelled") return this.landed(task, keptLine(branch, `the review (${reviewer.id}) was cancelled, so it was not merged`, change.path));
      if (reviewer.status !== "done" && reviewer.status !== "failed") return; // still reviewing: its finish brings us back
      const verdict = reviewer.status === "done" ? parseVerdict(reviewer.result) : undefined;
      if (!verdict) {
        const why = reviewer.status === "failed" ? `the review (${reviewer.id}) failed: ${(reviewer.error ?? "").slice(0, 300)}` : `the review (${reviewer.id}) gave no verdict`;
        return this.landed(task, keptLine(branch, `${why}, so it was not merged`, change.path), { failed: true });
      }
      if (!verdict.pass) return this.landed(task, `${reviewFailedText(verdict.findings, reviewer.id)}\n\n${keptLine(branch, "the review failed", change.path)}`, { failed: true });
      reviewed = `passed by ${reviewer.id}`;
      task.landing = { stage: "merging", reviewTaskId: reviewer.id };
      this.world.changed();
    }
    if (task.landing.stage === "merging") {
      if (task.landing.reviewTaskId && !reviewed) reviewed = `passed by ${task.landing.reviewTaskId}`;
      const m = await ask<MergeAnswer>("worktree.merge");
      if (m.ok) {
        const areas = reviewed ? [] : sensitiveAreas(change);
        const note = areas.length ? ` It touches ${areas.join(", ")} and was not reviewed: a review runs only with the operator's approval.` : "";
        return this.landed(task, mergedLine(m, reviewed) + note);
      }
      return this.landed(task, keptLine(m.branch, m.reason, m.path));
    }
  }

  /**
   * Its work has landed (or been kept back): the task finishes with its agent's outcome and the line saying what became of
   * the work. failed: the work was turned down (a failed review), so the task fails, its agent's summary still kept.
   */
  private landed(task: StoredTask, line?: string, opts: { failed?: boolean } = {}) {
    const outcome = task.outcome ?? { kind: "result" as const, text: task.result ?? "" };
    const text = [outcome.text, line].filter(Boolean).join("\n\n");
    delete task.landing, delete task.outcome;
    if (outcome.kind === "error" || opts.failed) {
      task.status = "failed";
      task.error = outcome.kind === "error" ? text : line ?? "";
      if (outcome.kind === "result") task.result = outcome.text;
    } else {
      task.status = "done";
      task.result = text;
      delete task.error;
    }
    classifyFinish(task, outcome.kind === "result" ? outcome.text : undefined);
    const event: TaskEvent = { ts: Date.now(), type: "status", payload: line ? line.split("\n").at(-1) : "landed" };
    this.world.addEvent(task, event);
    task.updatedAt = event.ts;
    this.world.toUi({ type: "task.event", taskId: task.id, event });
    this.world.changed();
    this.world.emit("task.finished", task);
  }

  private must(id: string): StoredTask {
    const t = this.world.tasks.get(id);
    if (!t) throw new Error(`no task ${id}`);
    return t;
  }
}
