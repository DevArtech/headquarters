import { newId, type Task } from "@hq/protocol";
import type { StoredTask } from "./task-log.js";
import type { World } from "./world.js";
import { detectUsageLimit, type LimitHit, type LimitService } from "./usage-limit.js";
import { localTime } from "./schedules.js";

/**
 * Resuming work a usage limit dropped. A task that fails at a limit is marked (Task.usageLimit, tasks.ts classifyFinish),
 * and so is a G.A.R.T.H. turn that does. Everything dropped for the same limit and reset time goes into one pending wake,
 * saved in hq.json (world.usageWakes), however many minutes apart it dropped. The operator gets one notification per wake,
 * a little after the first drop so the rest of the burst is in it (later drops update it in place). A minute after the
 * reset, G.A.R.T.H. is woken once in each channel the work came from, with the list, and decides what to resume:
 * Headquarters restarts nothing itself. Work restarted or retried meanwhile is left out; with nothing left, there is no wake.
 */

/** The first line of every wake: a wake turn that itself hits the limit carries its work over to the next one. */
export const WAKE_MARK = "[usage-limit wake]";
/** How long after the reset to wake: the limit has surely lifted by then. */
export const WAKE_AFTER_MS = 60_000;
/** Resets this close are the same one (Codex's "try again in 2 hours 13 minutes" moves with the clock). */
const SAME_RESET_MS = 5 * 60_000;
/** How long after the first drop the operator hears: the rest of a burst drops within seconds. */
const NOTIFY_DELAY_MS = 30_000;
/** A fired wake is kept this long, so its work can be carried over if its own turn hits the limit. */
const KEEP_FIRED_MS = 12 * 3600_000;
const TICK_MS = 15_000;
const MAX_WAKES = 50;

export interface DroppedWork {
  kind: "task" | "turn";
  /** Where it came from: the task's channel, or the turn's. */
  channelId: string;
  droppedAt: number;
  taskId?: string;
  /** A turn: what it was, clipped. */
  text?: string;
}

export interface UsageWake {
  id: string;
  service: LimitService;
  resetsAt: number;
  estimated?: boolean;
  window?: string;
  createdAt: number;
  notificationId?: string;
  firedAt?: number;
  items: DroppedWork[];
}

export type WakeFire = (channelId: string, text: string) => void;

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const serviceName = (s: LimitService) => (s === "claude" ? "Claude" : "Codex");
const limitName = (w: Pick<UsageWake, "service" | "window">) => `${serviceName(w.service)} ${w.window && w.window !== "usage" ? `${w.window} ` : ""}usage limit`;

/** A task's last sign of what it was doing before it stopped: its latest words or tool call. */
export function lastActivity(task: Pick<Task, "events">): string | undefined {
  for (let i = task.events.length - 1; i >= 0; i--) {
    const e = task.events[i];
    if (e.type === "text" && typeof e.payload === "string" && e.payload.trim() && !detectUsageLimit(e.payload)) return clip(e.payload, 160);
    if (e.type === "tool_use" && e.payload && typeof e.payload === "object") {
      const p = e.payload as { name?: unknown; input?: Record<string, unknown> };
      const input = p.input ?? {};
      const what = [input.description, input.command, input.file_path, input.path, input.pattern].find((v) => typeof v === "string" && v.trim());
      return clip(`${String(p.name ?? "tool")}${what ? `: ${what}` : ""}`, 160);
    }
  }
  return undefined;
}

export class UsageWakes {
  private notifyDelayMs: number;

  constructor(private world: World, private fire: WakeFire, opts: { notifyDelayMs?: number } = {}) {
    this.notifyDelayMs = opts.notifyDelayMs ?? NOTIFY_DELAY_MS;
  }

  /** Listen for dropped work and check the wakes every TICK_MS (the first check, for wakes due while HQ was down, soon after boot). */
  start(): () => void {
    const onTask = (t: StoredTask) => this.noteTask(t);
    const onTurn = (channelId: string, text: string, error: string, harness?: string) => void this.noteTurn(channelId, text, error, harness);
    this.world.on("task.finished", onTask);
    this.world.on("garth.turn_failed", onTurn);
    const run = () => {
      try {
        this.tick();
      } catch (e) {
        console.error("[usage-wakes] tick failed:", e);
      }
    };
    const first = setTimeout(run, 5_000);
    const every = setInterval(run, TICK_MS);
    first.unref(), every.unref();
    const pending = this.pending();
    if (pending.length) console.log(`[usage-wakes] ${pending.length} pending; next ${localTime(pending[0].resetsAt + WAKE_AFTER_MS)}`);
    return () => {
      clearTimeout(first), clearInterval(every);
      this.world.off("task.finished", onTask), this.world.off("garth.turn_failed", onTurn);
    };
  }

  pending(): UsageWake[] {
    return this.world.usageWakes.filter((w) => !w.firedAt).sort((a, b) => a.resetsAt - b.resetsAt);
  }

  /** A task just finished: if a usage limit stopped it, it joins its reset's wake. */
  noteTask(task: Task, now = Date.now()): UsageWake | undefined {
    if (task.status !== "failed" || !task.usageLimit || task.reviewOf) return undefined; // a reviewer's task carries its failure
    if (this.pending().some((w) => w.items.some((i) => i.taskId === task.id))) return undefined; // already waiting
    return this.add(task.usageLimit, { kind: "task", taskId: task.id, channelId: this.channelOf(task.channelId), droppedAt: now }, now);
  }

  /**
   * One of G.A.R.T.H.'s turns failed. If a usage limit did it, the turn joins its reset's wake, and so does whatever the turn
   * was waking it for, if it was itself a wake. harness: the brain's ("claude" or "codex"), when known. Returns the wake.
   */
  noteTurn(channelId: string, turnText: string, error: string, harness?: string, now = Date.now()): UsageWake | undefined {
    const hit = detectUsageLimit(error, { now, harness });
    if (!hit) return undefined;
    const channel = this.channelOf(channelId);
    if (!turnText.includes(WAKE_MARK)) {
      const wake = this.add(hit, { kind: "turn", channelId: channel, droppedAt: now, text: clip(turnText, 400) }, now);
      this.world.say(channel, "system", `That was the ${limitName(wake)}. G.A.R.T.H. picks this up again at ${localTime(wake.resetsAt + WAKE_AFTER_MS)}.`);
      return wake;
    }
    // a wake that hit the limit again: what it was for waits for the next reset
    let wake: UsageWake | undefined;
    for (const w of this.world.usageWakes.filter((x) => x.firedAt)) {
      for (const item of w.items) {
        if (item.channelId !== channel || (item.kind === "task" && !this.stillDropped(item, now))) continue;
        wake = this.add(hit, { ...item, droppedAt: now }, now);
      }
    }
    if (wake) this.world.say(channel, "system", `The limit hadn't lifted after all. G.A.R.T.H. tries again at ${localTime(wake.resetsAt + WAKE_AFTER_MS)}.`);
    return wake;
  }

  /** Notify, fire what is due, forget old fired wakes. */
  tick(now = Date.now()) {
    let changed = false;
    for (const w of this.pending()) {
      if (now >= w.resetsAt + WAKE_AFTER_MS) changed = this.wake(w, now) || changed;
      else if (!w.notificationId && now >= w.createdAt + this.notifyDelayMs) (this.tellOperator(w), (changed = true));
    }
    const before = this.world.usageWakes.length;
    this.world.usageWakes = this.world.usageWakes.filter((w) => !w.firedAt || now - w.firedAt < KEEP_FIRED_MS);
    if (changed || this.world.usageWakes.length !== before) this.world.changed();
  }

  private channelOf(id?: string) {
    return this.world.channel(id ?? this.world.lastTurnChannel).id;
  }

  private add(hit: LimitHit, item: DroppedWork, now: number): UsageWake {
    let wake = this.pending().find((w) => w.service === hit.service && (Math.abs(w.resetsAt - hit.resetsAt) <= SAME_RESET_MS || !!hit.estimated || !!w.estimated));
    if (wake) {
      // a real reset time beats a guess
      if (wake.estimated && !hit.estimated) (wake.resetsAt = hit.resetsAt), delete wake.estimated;
      if (!wake.window && hit.window) wake.window = hit.window;
    } else {
      wake = { id: newId("uw_"), service: hit.service, resetsAt: hit.resetsAt, ...(hit.estimated ? { estimated: true } : {}), ...(hit.window ? { window: hit.window } : {}), createdAt: now, items: [] };
      this.world.usageWakes.push(wake);
      if (this.world.usageWakes.length > MAX_WAKES) this.world.usageWakes.splice(0, this.world.usageWakes.length - MAX_WAKES);
      console.log(`[usage-wakes] ${limitName(wake)} hit; wake ${wake.id} at ${localTime(wake.resetsAt + WAKE_AFTER_MS)}${wake.estimated ? " (estimated)" : ""}`);
    }
    if (!item.taskId || !wake.items.some((i) => i.taskId === item.taskId)) wake.items.push(item);
    if (wake.notificationId) this.tellOperator(wake); // told already: the same notification, brought up to date
    this.world.changed();
    this.world.saveNow(); // a restart a moment from now must still wake for it
    return wake;
  }

  /** Still dropped: failed at the limit, and not restarted, followed up or retried since. */
  private stillDropped(item: DroppedWork, _now: number): boolean {
    if (item.kind !== "task" || !item.taskId) return true;
    const t = this.world.tasks.get(item.taskId);
    if (!t || t.status !== "failed" || !t.usageLimit) return false;
    return ![...this.world.tasks.values()].some((x) => x.id !== t.id && x.parentIds?.includes(t.id) && x.createdAt >= item.droppedAt - 1000);
  }

  private describe(item: DroppedWork): string {
    if (item.kind === "turn") return `- your own turn, cut off by the limit: "${item.text ?? ""}"`;
    const t = this.world.tasks.get(item.taskId!);
    if (!t) return `- ${item.taskId}`;
    const where = this.world.outposts.get(t.outpostId)?.name ?? t.outpostId;
    const last = lastActivity(t);
    const branch = t.worktree ? `; its earlier work is kept on branch ${t.worktree.branch}` : "";
    return `- ${t.id} "${t.title}" on ${where} (${t.harness})${last ? `; last doing: ${last}` : ""}; stopped with: ${clip(t.error ?? "", 200)}${branch}`;
  }

  private tellOperator(w: UsageWake) {
    const tasks = w.items.filter((i) => i.kind === "task").map((i) => this.world.tasks.get(i.taskId!)).filter((t): t is StoredTask => !!t);
    const turns = w.items.filter((i) => i.kind === "turn").length;
    const what = [
      ...tasks.slice(0, 6).map((t) => `"${clip(t.title, 60)}"`),
      ...(tasks.length > 6 ? [`${tasks.length - 6} more`] : []),
      ...(turns ? [`${turns === 1 ? "a G.A.R.T.H. reply" : `${turns} G.A.R.T.H. replies`}`] : []),
    ].join(", ");
    const when = localTime(w.resetsAt + WAKE_AFTER_MS);
    const body = `Dropped: ${what}. ${w.estimated ? `The reset time couldn't be read, so G.A.R.T.H. tries again at ${when}` : `It resets at ${localTime(w.resetsAt)}, and G.A.R.T.H. resumes the work at ${when}`}.`;
    const title = `${limitName(w)} hit: ${tasks.length || turns} ${tasks.length ? (tasks.length === 1 ? "task" : "tasks") : turns === 1 ? "reply" : "replies"} paused`;
    const existing = w.notificationId ? this.world.notifications.find((n) => n.id === w.notificationId) : undefined;
    if (existing) {
      existing.title = title;
      existing.body = body;
      return;
    }
    if (w.notificationId) return; // capped away since: not told twice
    w.notificationId = this.world.notify({ level: "warn", title, body }).id;
  }

  /** Wake G.A.R.T.H. in each channel with what is still dropped there. Returns whether anything changed. */
  private wake(w: UsageWake, now: number): boolean {
    w.firedAt = now;
    const live = w.items.filter((i) => this.stillDropped(i, now));
    if (!live.length) {
      console.log(`[usage-wakes] ${w.id}: everything it held was resumed already, so no wake`);
      return true;
    }
    const byChannel = new Map<string, DroppedWork[]>();
    for (const i of live) {
      const id = this.world.channel(i.channelId).id; // a channel deleted since: the default one
      byChannel.set(id, [...(byChannel.get(id) ?? []), i]);
    }
    for (const [channelId, items] of byChannel) {
      const tasks = items.filter((i) => i.kind === "task");
      const late = now - (w.resetsAt + WAKE_AFTER_MS) > 5 * 60_000 ? ` (late: Headquarters was down or asleep at ${localTime(w.resetsAt + WAKE_AFTER_MS)})` : "";
      const text =
        `${WAKE_MARK} The ${limitName(w)} that stopped this work ${w.estimated ? "had no readable reset time, and an hour has passed" : `reset at ${localTime(w.resetsAt)}`}${late}. Resume what it dropped:\n` +
        items.map((i) => this.describe(i)).join("\n") +
        (tasks.length
          ? "\n\nFor each task: restart_task, or for one whose earlier work is kept on a branch, send_to_task asking it to carry on from where it stopped (it resumes its session and builds on that branch) rather than starting over."
          : "") +
        (items.some((i) => i.kind === "turn") ? "\n\nFor your own cut-off turn: do what it asked, if it still makes sense now." : "") +
        " Then tell the operator briefly what you resumed. If the limit turns out not to have lifted, say so and stop: Headquarters wakes you again at the next reset.";
      try {
        this.fire(channelId, text);
      } catch (e) {
        console.error(`[usage-wakes] could not wake ${channelId} for ${w.id}:`, e);
      }
    }
    console.log(`[usage-wakes] ${w.id}: woke ${byChannel.size} channel(s) for ${live.length} dropped item(s)`);
    return true;
  }
}
