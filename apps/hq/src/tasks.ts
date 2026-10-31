import type { Harness, Lane, Task, TaskEvent } from "@hq/protocol";
import { inferTopic, newId, taskTerms, termSimilarity } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import type { World } from "./world.js";

const MAX_EVENTS = 500;

export interface NewTask {
  title: string;
  instruction: string;
  outpostId: string;
  harness: Harness;
  lane?: Lane;
  cwd?: string;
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

/** Task lifecycle: create → dispatch to an Outpost → ingest agent events → finish → notify. */
export class Tasks {
  constructor(private world: World, private fleet: Fleet) {
    world.on("agent.event", (m: { taskId: string; agentId: string; event: TaskEvent }) => this.onEvent(m));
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
      status: "queued",
      createdBy: input.createdBy,
      channelId: input.channelId,
      topic: this.topicFor(input, parents[0]),
      parentIds: parents.map((p) => p.id),
      ...(input.fromOperator !== undefined ? { fromOperator: input.fromOperator } : {}),
      createdAt: now,
      updatedAt: now,
      events: [],
    };
    this.world.tasks.set(task.id, task);
    this.world.changed();
    return task;
  }

  /**
   * Connect a task to more parents, or disconnect it from some. A parent must be older than the task,
   * so links always run forward in time and can never loop.
   */
  link(taskId: string, add: string[] = [], remove: string[] = []): Task {
    const task = this.must(taskId);
    for (const id of add) {
      const p = this.must(id);
      if (p.createdAt >= task.createdAt) throw new Error(`${id} is not older than ${taskId}, so it can't be its parent`);
    }
    task.parentIds = [...new Set([...(task.parentIds ?? []), ...add])].filter((id) => !remove.includes(id));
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
    delete task.agentId, delete task.result, delete task.error;
    task.status = "queued";
    task.events.push({ ts: Date.now(), type: "status", payload: "restarted" });
    task.updatedAt = Date.now();
    this.world.changed();
    return this.dispatch(task);
  }

  async send(taskId: string, text: string) {
    const task = this.must(taskId);
    if (!task.agentId) throw new Error("task has no agent");
    task.status = "running";
    task.updatedAt = Date.now();
    this.world.changed();
    await this.fleet.request(task.outpostId, "agent.send", { agentId: task.agentId, text });
  }

  private onEvent({ taskId, agentId, event }: { taskId: string; agentId: string; event: TaskEvent }) {
    const task = this.world.tasks.get(taskId);
    // a restarted task's previous agent can still report as it winds down; only its current agent counts
    if (!task || (task.agentId && agentId !== task.agentId)) return;
    task.events.push(event);
    if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
    task.updatedAt = event.ts;
    this.world.toUi({ type: "task.event", taskId, event });

    switch (event.type) {
      case "result":
        task.status = "done";
        task.result = String(event.payload ?? "");
        break;
      case "error":
        task.status = "failed";
        task.error = String(event.payload ?? "");
        break;
      case "status":
        if (event.payload === "waiting") task.status = "needs_input";
        else if (event.payload === "running") task.status = "running";
        break;
    }
    this.world.changed();
    if (task.status === "done" || task.status === "failed") this.world.emit("task.finished", task);
  }

  private must(id: string): Task {
    const t = this.world.tasks.get(id);
    if (!t) throw new Error(`no task ${id}`);
    return t;
  }
}
