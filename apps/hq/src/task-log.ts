import fs from "node:fs";
import path from "node:path";
import type { Task, TaskEvent } from "@hq/protocol";

/**
 * Task events on disk: one append-only `<dataDir>/tasks/<taskId>.jsonl` per task. Memory and hq.json keep only the last
 * TAIL_EVENTS of each task and `eventCount`, the number of events it has ever had. Each line is {n, e}: n is the event's
 * position in the task, so the file and hq.json can be compared after a crash, and a repeated line is harmless.
 */
export const TAIL_EVENTS = 15;
export const MAX_EVENTS = 500; // kept per task; the file may hold up to COMPACT_EVERY more until it is next rewritten
const COMPACT_EVERY = 100;
const FLUSH_MS = 150; // appends are batched this long
const RETRY_MS = 1000;
const MAX_TERMINALS = 50;
const TAIL_CHUNK = 64 * 1024;

/**
 * A task as saved. terminals: "type:ts" of its latest results and errors, so a re-sent one is still recognised after the
 * original has left the in-memory tail. Never sent to a UI.
 * held: the result its agent is holding until the process closes, so the task can still finish with it if that agent is
 * lost. heldSettled: it did finish that way, so the agent's real result, should one still come, isn't a second finish.
 * lost: when it failed only for want of news of its agent, so it comes back if that agent turns out to be alive.
 * outcome: while its work is landing (Task.landing), how its agent finished: the task finishes with it once landed.
 */
export type StoredTask = Task & { terminals?: string[]; held?: HeldResult; heldSettled?: boolean; lost?: number; outcome?: HeldResult };

export interface HeldResult {
  kind: "result" | "error";
  text: string;
}

/** What a task finishes with when its agent is lost while holding a result: that result, and why it may not be the last word. */
export const lostHeldText = (held: HeldResult) => `${held.text}\n\nWarning: this agent was lost while it was finishing, so its background work may not have ended.`;

interface Rec {
  n: number;
  e: TaskEvent;
}

export const isTerminal = (e: TaskEvent) => e.type === "result" || e.type === "error";
export const terminalKey = (e: TaskEvent) => `${e.type}:${e.ts}`;

export function rememberTerminal(t: StoredTask, key: string) {
  const list = (t.terminals ??= []);
  if (!list.includes(key)) list.push(key);
  if (list.length > MAX_TERMINALS) list.splice(0, list.length - MAX_TERMINALS);
}

const line = (r: Rec) => JSON.stringify({ n: r.n, e: r.e }) + "\n";

/** Whatever parses, in order, once each. Anything else (a line a crash cut short) is skipped. */
function parse(text: string): { recs: Rec[]; clean: boolean } {
  const byN = new Map<number, Rec>();
  let clean = text === "" || text.endsWith("\n");
  let last = -1;
  for (const l of text.split("\n")) {
    if (!l) continue;
    try {
      const r = JSON.parse(l) as Rec;
      if (!Number.isInteger(r?.n) || typeof r.e !== "object" || !r.e) throw new Error("not an event");
      if (r.n <= last) clean = false;
      last = Math.max(last, r.n);
      byN.set(r.n, { n: r.n, e: r.e });
    } catch {
      clean = false;
    }
  }
  return { recs: [...byN.values()].sort((a, b) => a.n - b.n), clean };
}

function readRecs(file: string): { recs: Rec[]; clean: boolean; exists: boolean } {
  try {
    return { ...parse(fs.readFileSync(file, "utf8")), exists: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { recs: [], clean: true, exists: false };
  }
}

/** Replace a file so that a crash leaves the old one or the new one, and the new one really is on disk. */
export function writeAtomic(file: string, content: string | Buffer, mode?: number) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeFileSync(fd, content); // unlike writeSync, it doesn't stop at a partial write
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function fsyncDir(dir: string) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The n of the file's last complete line (-1 if it has none), cheaply: only the end of the file is read. A partial last
 * line would swallow the next append, so it goes. null: no such file.
 */
function lastN(file: string): number | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r+");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    for (let chunk = TAIL_CHUNK; ; chunk *= 4) {
      const start = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const end = buf.lastIndexOf(10);
      if (end < 0 && start > 0) continue;
      const before = end > 0 ? buf.lastIndexOf(10, end - 1) : -1;
      if (end >= 0 && before < 0 && start > 0) continue;
      if (start + end + 1 < size) fs.ftruncateSync(fd, start + end + 1);
      if (end < 0) return -1;
      try {
        const n = (JSON.parse(buf.subarray(before + 1, end).toString("utf8")) as Rec).n;
        return Number.isInteger(n) ? n : -2;
      } catch {
        return -2; // not a line we can read: the full read sorts it out
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export class TaskLog {
  readonly dir: string;
  private queue = new Map<string, Rec[]>();
  private inflight = new Map<string, { recs: Rec[]; done: Promise<void>; synced: boolean }>();
  private broken = new Set<string>(); // a failed append may have left half a line: the next one starts on a new line
  private timer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "tasks");
    fs.mkdirSync(this.dir, { recursive: true });
  }

  file(taskId: string) {
    return path.join(this.dir, `${encodeURIComponent(taskId)}.jsonl`);
  }

  /** Queue one event. Written in order, in a batch, within about FLUSH_MS. */
  append(taskId: string, n: number, e: TaskEvent) {
    const q = this.queue.get(taskId);
    if (q) q.push({ n, e });
    else this.queue.set(taskId, [{ n, e }]);
    this.schedule(FLUSH_MS);
  }

  /** Whether anything of this task's hasn't reached its file yet. */
  busy(taskId: string) {
    return this.queue.has(taskId) || this.inflight.has(taskId);
  }

  private schedule(ms: number) {
    if (this.timer) return;
    this.timer = setTimeout(() => this.run(), ms);
    this.timer.unref();
  }

  private run() {
    this.timer = null;
    for (const id of [...this.queue.keys()]) if (!this.inflight.has(id)) this.pump(id);
  }

  /** One write at a time per task: that is what keeps a task's lines in order. */
  private pump(id: string) {
    const recs = this.queue.get(id)!;
    this.queue.delete(id);
    const prefix = this.broken.delete(id) ? "\n" : "";
    const entry = { recs, synced: false, done: Promise.resolve() };
    entry.done = fs.promises
      .appendFile(this.file(id), prefix + recs.map(line).join(""))
      .then(
        () => this.maybeCompact(id, recs),
        (err) => {
          if (entry.synced) return; // flushSync already wrote these
          console.error(`[task-log] could not append to ${path.basename(this.file(id))}, will retry:`, (err as Error).message);
          this.broken.add(id);
          this.queue.set(id, [...recs, ...(this.queue.get(id) ?? [])]);
          try {
            fs.mkdirSync(this.dir); // removed under us; not recursive, so a data dir that is gone stays gone
          } catch {}
        },
      )
      .finally(() => {
        this.inflight.delete(id);
        if (this.queue.has(id)) this.schedule(this.broken.has(id) ? RETRY_MS : 0);
      });
    this.inflight.set(id, entry);
  }

  /**
   * Keep the cap: rewrite the file when its events cross a multiple of COMPACT_EVERY past the cap. Synchronous, in one
   * tick and only between appends, so a flushSync can't land in the old file just before the rename replaces it.
   */
  private maybeCompact(id: string, recs: Rec[]) {
    const last = recs.at(-1)!.n + 1;
    const first = recs[0].n;
    if (last < MAX_EVENTS + COMPACT_EVERY || Math.floor(last / COMPACT_EVERY) === Math.floor(first / COMPACT_EVERY)) return;
    try {
      this.rewrite(id, readRecs(this.file(id)).recs);
    } catch (e) {
      console.error(`[task-log] could not trim ${path.basename(this.file(id))}:`, (e as Error).message);
    }
  }

  private rewrite(id: string, recs: Rec[]) {
    writeAtomic(this.file(id), recs.slice(-MAX_EVENTS).map(line).join(""));
  }

  /**
   * Write everything still waiting, now (shutdown). A write already under way may or may not complete before the process
   * ends, so it is written again: a repeated line is ignored on read.
   */
  flushSync() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const id of new Set([...this.inflight.keys(), ...this.queue.keys()])) {
      const entry = this.inflight.get(id);
      const again = entry && !entry.synced ? entry.recs : [];
      const recs = [...again, ...(this.queue.get(id) ?? [])];
      if (!recs.length) continue;
      try {
        // a write under way may have stopped mid-line
        fs.appendFileSync(this.file(id), (again.length || this.broken.has(id) ? "\n" : "") + recs.map(line).join(""));
        if (entry) entry.synced = true;
        this.queue.delete(id);
        this.broken.delete(id);
      } catch (e) {
        console.error(`[task-log] could not write ${path.basename(this.file(id))} on the way out:`, (e as Error).message);
      }
    }
  }

  /** Everything known of a task's events, on disk or on its way there, oldest first. */
  async read(taskId: string): Promise<Rec[]> {
    let text = "";
    try {
      text = await fs.promises.readFile(this.file(taskId), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[task-log] could not read ${path.basename(this.file(taskId))}:`, (e as Error).message);
    }
    const byN = new Map(parse(text).recs.map((r) => [r.n, r]));
    for (const r of this.inflight.get(taskId)?.recs ?? []) byN.set(r.n, r);
    for (const r of this.queue.get(taskId) ?? []) byN.set(r.n, r);
    return [...byN.values()].sort((a, b) => a.n - b.n);
  }

  /**
   * Boot, a task in the old format (no eventCount), or one the old code has added to since (a rollback leaves its tail
   * over the limit): put what it holds on file, without touching the task yet. By content, not position, so running it
   * again after a crash finds the events already there and adds nothing. Returns what the task should become.
   */
  adopt(task: StoredTask): { events: TaskEvent[]; eventCount: number; terminals: string[] } {
    const file = this.file(task.id);
    const { recs, clean, exists } = readRecs(file);
    const have = new Map<string, number>();
    for (const r of recs) have.set(JSON.stringify(r.e), (have.get(JSON.stringify(r.e)) ?? 0) + 1);
    let next = (recs.at(-1)?.n ?? -1) + 1;
    const added: Rec[] = [];
    for (const e of task.events) {
      const k = JSON.stringify(e);
      const left = have.get(k) ?? 0;
      if (left > 0) have.set(k, left - 1);
      else added.push({ n: next++, e });
    }
    const all = [...recs, ...added];
    if (added.length || !clean || (!exists && task.events.length)) writeAtomic(file, all.slice(-MAX_EVENTS).map(line).join(""));
    return {
      events: all.slice(-TAIL_EVENTS).map((r) => r.e),
      eventCount: next,
      terminals: [...(task.terminals ?? []), ...all.filter((r) => isTerminal(r.e)).map((r) => terminalKey(r.e))],
    };
  }

  /**
   * Boot, a task in the current format: make its file and hq.json agree after whatever ended the last run.
   * - In step (nearly always): the end of the file is all that is read.
   * - hq.json is ahead (a kill before the batch was written; or no file at all, as in a boot check's copy): its tail goes
   *   on file. Anything older than the tail is then simply not available.
   * - The file is ahead (a kill before the save, or an older hq.json restored): the task takes them in. Returns the
   *   results and errors among them: hq.json never saw them settle the task, so a re-send must still count.
   */
  reconcile(task: StoredTask): string[] {
    const count = task.eventCount ?? 0;
    const file = this.file(task.id);
    const last = lastN(file);
    if (last === count - 1 || (last === null && !task.events.length)) return [];
    const { recs, clean } = readRecs(file);
    const max = recs.at(-1)?.n ?? -1;
    if (max > count - 1) {
      if (!clean) this.rewrite(task.id, recs);
      const extras = recs.filter((r) => r.n >= count && isTerminal(r.e));
      task.events = recs.slice(-TAIL_EVENTS).map((r) => r.e);
      task.eventCount = max + 1;
      return extras.map((r) => terminalKey(r.e));
    }
    const first = count - task.events.length;
    const missing = task.events.map((e, i) => ({ n: first + i, e })).filter((r) => r.n > max);
    if (!clean) this.rewrite(task.id, [...recs, ...missing]);
    else if (missing.length) fs.appendFileSync(file, missing.map(line).join(""));
    return [];
  }
}
