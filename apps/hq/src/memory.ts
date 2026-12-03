/**
 * Headquarters watching its own memory, so that a leak ends in a drained restart rather than an abort. An abort skips the
 * final save and cuts off whatever is running. See docs/memory.md.
 *
 * - Every 5 minutes, a line in <dataDir>/memory.jsonl: figures and counts only. It rotates to memory.jsonl.1 at 1 MB.
 * - From SNAPSHOT_AT of the heap limit, when nothing is running: one heap snapshot, the latest only, in
 *   <secrets>/heap-snapshots (mode 700, file mode 600). A snapshot holds every secret HQ has in memory.
 * - From RESTART_AT: a drained restart through the supervisor, never under a live call or a running turn.
 * - From WARN_AT: one warning to the operator per incident, saying plainly what is in the way.
 *
 * The level acted on is the heap as the last full collection left it, and never more than the heap now. Between
 * collections heapUsed is mostly garbage, which says nothing about a leak.
 *
 * What it has done is kept in <dataDir>/memory-guard.json, so a restart can't forget it and turn into a loop.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PerformanceObserver, constants as perf } from "node:perf_hooks";
import v8 from "node:v8";
import { ensureSecretsDir } from "./secrets.js";
import type { World } from "./world.js";

export const SNAPSHOT_AT = 0.6; // the leak already dominates the heap here, while there is still room to write it down
export const SNAPSHOT_TOO_LATE = 0.85; // writing one takes memory of its own: this close to the limit it could be the abort
export const RESTART_AT = 0.75;
export const WARN_AT = 0.9;
const INCIDENT_OVER = 0.55; // back below this, a later rise is a new incident

const MB = 1024 * 1024;
const ms = (name: string, fallback: number) => Number(process.env[name]) || fallback;
const CHECK_MS = ms("HQ_MEMORY_CHECK_MS", 30_000);
const LOG_MS = ms("HQ_MEMORY_LOG_MS", 5 * 60_000);
/** Just booted and already this full: restarting can't help, as whatever filled it is loaded again. */
const MIN_UPTIME_MS = ms("HQ_MEMORY_MIN_UPTIME_MS", 10 * 60_000);
/** After a memory restart the next waits this long, doubling for each one in the last day. */
const BACKOFF_MS = ms("HQ_MEMORY_BACKOFF_MS", 30 * 60_000);
/** Back at the restart level this soon after a memory restart: the operator hears that it is recurring. */
const RECUR_MS = BACKOFF_MS * 4;
/** How long turns may be held waiting for a restart that doesn't come. */
const HOLD_MS = ms("HQ_MEMORY_HOLD_MS", 5 * 60_000);
const HOLD_POLL_MS = Math.min(500, CHECK_MS);
const ACK_MS = 5_000;
const SNAPSHOT_EVERY_MS = 6 * 3_600_000; // the latest is what's kept, and each one stops HQ for a while
const RENOTIFY_MS = 6 * 3_600_000;
const MAX_LOG_BYTES = 1024 * 1024;
const DAY_MS = 24 * 3_600_000;

const SNAPSHOT_DIR = "heap-snapshots";
const SNAPSHOT_FILE = "latest.heapsnapshot";

export interface SnapshotRecord {
  state: "started" | "ok" | "failed" | "skipped";
  at: number;
  pid: number;
  ms?: number;
  bytes?: number;
  heapUsed?: number;
  reason?: string;
}

interface Guard {
  restarts: number[]; // when memory restarts were asked for, oldest first
  warnedAt?: number;
  recurToldAt?: number;
  snapshot?: SnapshotRecord;
}

export interface MemoryDeps {
  world: World;
  dataDir: string;
  /** Under a supervisor? Without one nothing can restart this process, so it only warns. */
  supervised: boolean;
  send(m: object): void;
  /** What must not be interrupted and may go on for long: a live call, agents that would die or are mid-edit. Null if none. */
  blockedBy(critical: boolean): string | null;
  midTurn(): boolean;
  /** Hold new turns (they stay queued and saved) and let them go again. */
  holdTurns(): void;
  releaseTurns(): void;
  /** What the busy report should say changed: restartWanted or the hold moved. */
  busyChanged(): void;
  /** A supervisor that doesn't know request_restart: drain and exit 75 ("restart me now"), which every supervisor honours. */
  drainAndExit(): Promise<void>;
  /** Figures for the log: nothing but counts. */
  probes(): object;
  /** The level as a fraction of the limit. Only unit tests pass this; everything else reads the real heap. */
  reading?(): number;
}

export class MemoryWatch {
  /** A restart for memory has been asked for: queued turns no longer count as busy, as they survive it. */
  restartWanted = false;
  /** At or above WARN_AT: an agent working in the repo, which survives a restart, no longer holds it. */
  critical = false;

  private guard: Guard;
  private guardFile: string;
  private logFile: string;
  private bootedAt = Date.now();
  private afterGc = 0;
  private gcMajors = 0;
  private lastLogged = 0;
  private acting = false;
  private warned = false;
  private holding = false;
  private holdSince = 0;
  private holdPoll?: NodeJS.Timeout;
  private said = new Set<string>(); // what the log has already been told in this incident
  private acks = new Map<string, () => void>();
  private refusedAt = 0;

  constructor(private deps: MemoryDeps) {
    this.guardFile = path.join(deps.dataDir, "memory-guard.json");
    this.logFile = path.join(deps.dataDir, "memory.jsonl");
    this.guard = this.readGuard();
  }

  start() {
    const interrupted = this.guard.snapshot;
    if (interrupted?.state === "started") {
      // the last process died writing it: that is an answer, and the next attempt waits its turn like any other
      this.guard.snapshot = { ...interrupted, state: "failed", reason: "the process died while writing it" };
      this.saveGuard();
      this.event("snapshot_failed", { reason: this.guard.snapshot.reason });
      this.sweepPartial();
    }
    new PerformanceObserver((list) => {
      if (list.getEntries().some((e) => (e as unknown as { detail?: { kind?: number } }).detail?.kind === perf.NODE_PERFORMANCE_GC_MAJOR)) {
        this.afterGc = process.memoryUsage().heapUsed;
        this.gcMajors++;
      }
    }).observe({ entryTypes: ["gc"] });
    const limit = v8.getHeapStatistics().heap_size_limit;
    console.log(`[memory] heap limit ${Math.round(limit / MB)} MB; logging to ${this.logFile}; snapshots, if ever, in ${path.join("<secrets>", SNAPSHOT_DIR)}`);
    this.record();
    setInterval(() => void this.check(), CHECK_MS).unref();
  }

  /** What a check does; unit tests call it directly. */
  check() {
    if (Date.now() - this.lastLogged >= LOG_MS) this.record();
    return this.advance();
  }

  /** The supervisor's answers (index.ts passes on what isn't its own). */
  onMessage(m: { type: string; reason?: string }) {
    if (m.type === "restart_accepted" || m.type === "blocking_ok") this.acks.get(m.type)?.();
    else if (m.type === "restart_refused") {
      // it stays on this code, on purpose (a typecheck or a trial boot failed): turns go on, and the back-off paces the next try
      this.event("restart_refused", { reason: m.reason });
      this.refusedAt = Date.now();
      this.callOff();
    }
  }

  private level() {
    return this.deps.reading?.() ?? Math.min(process.memoryUsage().heapUsed, this.afterGc) / v8.getHeapStatistics().heap_size_limit;
  }

  private async advance() {
    if (this.acting) return;
    this.acting = true;
    try {
      const level = this.level();
      this.critical = level >= WARN_AT;
      // it fell back while turns were waiting behind a running one: nothing to hold them for now
      if (level < RESTART_AT && this.holding && !this.restartWanted) this.callOff();
      if (level < INCIDENT_OVER) {
        if (this.said.size || this.warned) this.event("incident_over", { level: round(level) });
        this.said.clear();
        this.warned = false;
        return;
      }
      if (level < SNAPSHOT_AT) return;
      this.once("pressure", () => this.record());

      const hard = this.deps.blockedBy(this.critical);
      const mid = this.deps.midTurn();
      const backoff = this.backoffLeft();
      if (level >= WARN_AT) this.warn(level, hard ?? (mid ? "a G.A.R.T.H. turn is running" : null), backoff);
      if (!hard && !mid) await this.snapshotIfDue(level);
      if (level < RESTART_AT) return;

      this.tellIfRecurring(level);
      if (!this.deps.supervised) return this.once("no_supervisor", () => this.event("restart_impossible", { reason: "no supervisor" }));
      if (hard) {
        this.callOff();
        return this.once(`blocked:${hard}`, () => this.event("restart_blocked", { reason: hard }));
      }
      // already asked: the supervisor's gates can take a minute, and the request itself is what the back-off now counts
      if (this.restartWanted) return;
      if (backoff > 0) {
        this.callOff();
        return this.once("backoff", () => this.event("restart_backed_off", { waitMs: backoff, restartsToday: this.recent().length }));
      }
      if (!this.holding) this.hold();
      if (mid) return this.once("mid_turn", () => this.event("restart_blocked", { reason: "a G.A.R.T.H. turn is running; new turns are held until it ends" }));
      await this.request(level);
    } catch (e) {
      console.error("[memory] check failed:", (e as Error).message);
    } finally {
      this.acting = false;
    }
  }

  /** Time still to wait before another memory restart, in ms. */
  private backoffLeft(now = Date.now()) {
    const first = MIN_UPTIME_MS - (now - this.bootedAt);
    const recent = this.recent(now);
    const since = recent.length ? now - recent[recent.length - 1] : Infinity;
    const after = recent.length ? BACKOFF_MS * 2 ** (recent.length - 1) - since : 0;
    return Math.max(first, after, 0);
  }

  private recent(now = Date.now()) {
    return this.guard.restarts.filter((t) => now - t < DAY_MS);
  }

  /** Turns stay queued from here on. Only ever for a few minutes, and never into a call: the poll lets them go. */
  private hold() {
    this.holding = true;
    this.holdSince = Date.now();
    this.deps.holdTurns();
    clearInterval(this.holdPoll);
    this.holdPoll = setInterval(() => {
      if (Date.now() - this.holdSince >= HOLD_MS) {
        this.event("hold_expired", { heldMs: Date.now() - this.holdSince });
        return this.callOff();
      }
      // a call started while they were held, or whatever the turn was waiting on ended
      void this.advance();
    }, HOLD_POLL_MS);
    this.holdPoll.unref();
  }

  /** The restart isn't happening for now: everything goes back to normal, and a later check may try again. */
  callOff() {
    clearInterval(this.holdPoll);
    const was = this.holding || this.restartWanted;
    this.holding = false;
    this.restartWanted = false;
    if (!was) return;
    this.deps.releaseTurns();
    this.deps.busyChanged();
  }

  private async request(level: number) {
    const reason = `its heap reached ${Math.round(level * 100)}% of the limit`;
    this.guard.restarts = [...this.recent(), Date.now()];
    this.saveGuard();
    this.event("restart_requested", { level: round(level), restartsToday: this.guard.restarts.length });
    this.restartWanted = true;
    this.deps.busyChanged();
    const accepted = await this.ask({ type: "request_restart", reason, memory: true }, "restart_accepted");
    if (accepted) return;
    // a supervisor from before this existed. It has been running since before this code: the service restart that would
    // update it hasn't happened yet
    this.event("restart_self_drain", { reason: "the supervisor didn't answer request_restart" });
    await this.deps.drainAndExit();
    this.callOff();
  }

  /** Send, and wait for the answer. False if it doesn't come. */
  private ask(m: object, answer: string) {
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.acks.delete(answer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), ACK_MS);
      this.acks.set(answer, () => done(true));
      this.deps.send(m);
    });
  }

  private warn(level: number, inTheWay: string | null, backoff: number) {
    if (this.warned) return;
    this.warned = true;
    const now = Date.now();
    if (now - (this.guard.warnedAt ?? 0) < RECUR_MS) return void this.event("warning_suppressed", { level: round(level) });
    this.guard.warnedAt = now;
    this.saveGuard();
    const { heapUsed } = process.memoryUsage();
    const limit = v8.getHeapStatistics().heap_size_limit;
    const next = !this.deps.supervised
      ? "Nothing supervises this process, so it can't restart itself: please restart it."
      : inTheWay
        ? `It can't restart yet because ${inTheWay}. Please let that finish, or end it, and it restarts by itself.`
        : backoff > 0
          ? `It has only just started, or already restarted for this recently, and won't restart itself for another ${Math.ceil(backoff / 60_000)} minutes. Please restart it when you can.`
          : this.refusedAt
            ? "Its restart was refused because the code on disk failed a check. Please fix that or restart it by hand."
            : "It is restarting itself now, keeping its queue.";
    this.event("warned", { level: round(level), inTheWay });
    this.deps.world.notify(
      { level: "warn", title: "Headquarters is running out of memory", body: `Its heap is at ${Math.round(level * 100)}% of the limit (${Math.round(heapUsed / MB)} of ${Math.round(limit / MB)} MB). At 100% it aborts, losing anything unsaved. ${next}` },
      { push: true },
    );
  }

  private tellIfRecurring(level: number) {
    const now = Date.now();
    const last = this.recent(now).at(-1);
    if (!last || now - last >= RECUR_MS || now - (this.guard.recurToldAt ?? 0) < RENOTIFY_MS) return;
    this.guard.recurToldAt = now;
    this.saveGuard();
    const minutes = Math.max(1, Math.round((now - last) / 60_000));
    const left = this.backoffLeft(now);
    this.event("recurring", { level: round(level), minutesSinceRestart: minutes });
    this.deps.world.notify(
      {
        level: "warn",
        title: "Headquarters' memory problem is recurring",
        body: `Its heap is back at ${Math.round(level * 100)}% of the limit ${minutes} minute${minutes === 1 ? "" : "s"} after a restart for the same reason. ${left > 0 ? `It won't restart again for ${Math.ceil(left / 60_000)} minutes, so this can't become a loop.` : "The wait between restarts doubles each time, so this can't become a loop."} Something is still growing: data/memory.jsonl has the figures, and the heap snapshot is in the secrets directory.`,
      },
      { push: true },
    );
  }

  // ── the snapshot ──

  /** One at most every few hours, at a level that leaves room, with the machine able to take it and the watchdog told. */
  private async snapshotIfDue(level: number) {
    const last = this.guard.snapshot;
    if (last && last.state !== "skipped" && Date.now() - last.at < SNAPSHOT_EVERY_MS) return;
    const { heapUsed } = process.memoryUsage();
    // V8 documents a snapshot as needing about twice the heap, outside the heap
    const needed = heapUsed * 2;
    const skip = (reason: string) => this.once(`snapshot_skip:${reason}`, () => this.noteSnapshot({ state: "skipped", at: Date.now(), pid: process.pid, reason }));
    if (level >= SNAPSHOT_TOO_LATE) return skip("too close to the heap limit to risk it");
    if (process.availableMemory() < needed) return skip(`the machine has too little memory free (needs ${Math.round(needed / MB)} MB)`);

    let dir: string;
    try {
      dir = this.privateDir();
      const st = fs.statfsSync(dir);
      if (st.bavail * st.bsize < needed) return skip(`too little disk free (needs ${Math.round(needed / MB)} MB)`);
    } catch (e) {
      return skip(`no private directory: ${(e as Error).message}`);
    }

    // it blocks the event loop for longer than the hang watchdog allows, so without the supervisor's word it doesn't happen.
    const graceMs = Math.max(5 * 60_000, Math.ceil((heapUsed / (1024 * MB)) * 150_000));
    if (this.deps.supervised && !(await this.ask({ type: "blocking", ms: graceMs, reason: "writing a heap snapshot" }, "blocking_ok"))) {
      return skip("the supervisor can't hold its hang watchdog: it predates this and needs the service restarted");
    }
    // the wait above yielded: anything may have started
    if (this.deps.blockedBy(this.critical) || this.deps.midTurn()) return;
    this.write(dir, heapUsed);
  }

  private privateDir() {
    const dir = ensureSecretsDir(SNAPSHOT_DIR);
    const rel = path.relative(path.resolve(this.deps.dataDir), dir);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error("the secrets directory is inside the data directory");
    return dir;
  }

  private write(dir: string, heapUsed: number) {
    this.sweepPartial(dir);
    const tmp = path.join(dir, `${SNAPSHOT_FILE}.${process.pid}.tmp`);
    const started = Date.now();
    // on record before it starts: an abort in here can't record anything afterwards
    this.noteSnapshot({ state: "started", at: started, pid: process.pid, heapUsed });
    this.deps.world.flush();
    const oldMask = process.umask(0o177);
    try {
      v8.writeHeapSnapshot(tmp);
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, path.join(dir, SNAPSHOT_FILE)); // the latest replaces the last
      this.noteSnapshot({ state: "ok", at: Date.now(), pid: process.pid, heapUsed, ms: Date.now() - started, bytes: fs.statSync(path.join(dir, SNAPSHOT_FILE)).size });
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      this.noteSnapshot({ state: "failed", at: Date.now(), pid: process.pid, heapUsed, ms: Date.now() - started, reason: (e as Error).message });
    } finally {
      process.umask(oldMask);
    }
  }

  /** Anything a process left behind mid-write: as private as a finished one, and possibly very large. */
  private sweepPartial(dir?: string) {
    try {
      const d = dir ?? this.privateDir();
      for (const f of fs.readdirSync(d)) if (f.endsWith(".tmp")) fs.rmSync(path.join(d, f), { force: true });
    } catch {
      /* nothing there */
    }
  }

  private noteSnapshot(r: SnapshotRecord) {
    this.guard.snapshot = r;
    this.saveGuard();
    if (r.state !== "started") console.log(`[memory] heap snapshot ${r.state}${r.reason ? `: ${r.reason}` : ""}${r.ms ? ` (${Math.round(r.ms / 1000)} s, ${Math.round((r.bytes ?? 0) / MB)} MB)` : ""}`);
    const { state, ...rest } = r;
    this.event(`snapshot_${state}`, rest);
  }

  // ── the record ──

  private once(key: string, fn: () => void) {
    if (this.said.has(key)) return;
    this.said.add(key);
    fn();
  }

  private record() {
    this.lastLogged = Date.now();
    const m = process.memoryUsage();
    this.append({
      ts: this.lastLogged,
      pid: process.pid,
      up: Math.round(process.uptime()),
      heapUsed: m.heapUsed,
      heapTotal: m.heapTotal,
      external: m.external,
      arrayBuffers: m.arrayBuffers,
      rss: m.rss,
      limit: v8.getHeapStatistics().heap_size_limit,
      afterGc: this.afterGc,
      gcMajors: this.gcMajors,
      free: os.freemem(),
      handles: process.getActiveResourcesInfo().length,
      ...this.deps.probes(),
    });
  }

  private event(event: string, detail: object = {}) {
    console.log(`[memory] ${event} ${JSON.stringify(detail)}`);
    this.append({ ts: Date.now(), pid: process.pid, event, ...detail });
  }

  private append(line: object) {
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size >= MAX_LOG_BYTES) fs.renameSync(this.logFile, `${this.logFile}.1`);
      fs.appendFileSync(this.logFile, JSON.stringify(line) + "\n", { mode: 0o600 });
    } catch (e) {
      console.error("[memory] could not write its log:", (e as Error).message);
    }
  }

  private readGuard(): Guard {
    try {
      const g = JSON.parse(fs.readFileSync(this.guardFile, "utf8")) as Partial<Guard>;
      return { ...g, restarts: Array.isArray(g.restarts) ? g.restarts.filter((t) => Number.isFinite(t)) : [] };
    } catch {
      return { restarts: [] };
    }
  }

  private saveGuard() {
    try {
      const tmp = `${this.guardFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.guard), { mode: 0o600 });
      fs.renameSync(tmp, this.guardFile);
    } catch (e) {
      console.error("[memory] could not save its record:", (e as Error).message);
    }
  }
}

const round = (n: number) => Math.round(n * 1000) / 1000;
