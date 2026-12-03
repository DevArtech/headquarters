import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CensorWatch, censorCommand, commandLine, type CaptureMode, type CensorViewState, type CensorWatchFactory, type CensorWatchLike } from "./desktop-censor.js";

/**
 * A live view of a Windows session VM, for a "desktop" canvas window. It only reads: nothing here, in the route or in
 * desktop-capture.ps1 can send a VM any input.
 *
 * One capture process per session, however many are watching. It starts with the first viewer and stops a few seconds
 * after the last. Only the latest frame is kept per session. A viewer takes a frame only when its socket is ready, so one
 * that falls behind skips frames instead of queueing them. That leaves at most one older frame per viewer still being
 * written. A viewer that stops taking frames altogether is cut off.
 *
 * Nothing here calls world.changed() or goes near a snapshot: frames arrive several times a second, and a snapshot goes to
 * every page on every change (docs/memory.md).
 *
 * Each capture is told what to censor over its stdin (desktop-censor.ts). The operator's toggle stops here: it changes what this
 * capture is told, and nothing else reads it. A held frame could have been made before the toggle went on, so turning it on forgets
 * the frame kept for new viewers and ignores any frame until the script says it has seen the change.
 */

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const SCRIPT = fileURLToPath(new URL("./desktop-capture.ps1", import.meta.url));
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

export const DESKTOP_MAX_VIEWERS = 6;
/** About as many VMs as this host fits at once (D:\HQ-VMs\README.md). */
export const DESKTOP_MAX_SESSIONS = 6;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_RETRIES = 3;
/** A length of this much means "from here on, frames follow command generation n", with n in the next four bytes. */
const GENERATION_MARK = 0xffffffff;

/** desktop-capture.ps1's exit codes. */
const EXIT_NO_VM = 3, EXIT_NOT_RUNNING = 4, EXIT_NO_HYPERV = 5;

const TIMINGS = {
  /** How long a capture outlives its last viewer, so a pan off screen and back doesn't restart it. */
  lingerMs: 3000,
  /** After stdin closes, how long before the capture is forced. */
  forceMs: 3000,
  /** Longer than this with no output, not even a heartbeat, and the capture has hung. */
  silentMs: 20_000,
  /** Longer than this without taking a waiting frame, and a viewer is cut off. */
  stallMs: 20_000,
  /** The script's lease on stdin runs out at 10 s. */
  leaseMs: 2000,
  sweepMs: 1000,
  /** How often rectangles are checked for having gone stale, between the samples that arrive by themselves. */
  censorCheckMs: 250,
  retryMs: 1000,
  /** A retry count goes back to nothing after this long running. */
  stableMs: 30_000,
  /** How long a bad result stands before another capture may try: reconnecting pages shouldn't start one each time. */
  goneMs: 15_000,
  failedMs: 30_000,
  unavailableMs: 60_000,
};

/** The short name x of HQ-Session-x, or undefined. A full VM name isn't one, so HQ-Master and HQ-Session-x are both refused. */
export function desktopSessionName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !SESSION_NAME.test(raw)) return undefined;
  const lower = raw.toLowerCase();
  return lower === "master" || lower.startsWith("hq-") ? undefined : raw;
}

/** Hyper-V's names ignore case, so x and X are one VM and one capture. */
export const sameDesktopSession = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type DesktopCaptureSpawn = (session: string) => ChildProcess;

let windowsScript: string | undefined;
function realCapture(session: string): ChildProcess {
  if (!fs.existsSync(POWERSHELL)) throw new Error("no powershell.exe on this machine");
  // the repo is on the Linux side, so PowerShell needs its \\wsl.localhost path. Bypass applies to this process alone
  windowsScript ??= execFileSync("wslpath", ["-w", SCRIPT], { encoding: "utf8", timeout: 5000 }).trim();
  return spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsScript, "-Session", session], { stdio: ["pipe", "pipe", "pipe"], cwd: "/mnt/c" });
}

/** The tests' stand-in, with the session name as its one argument. */
function configuredCapture(session: string): ChildProcess {
  const fake = process.env.HQ_DESKTOP_CAPTURE_CMD;
  return fake ? spawn(fake, [session], { stdio: ["pipe", "pipe", "pipe"] }) : realCapture(session);
}

export type DesktopState = "idle" | "starting" | "live" | "gone" | "failed" | "unavailable";

interface Viewer {
  token?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  /** The newest frame this one has been given. */
  sent: number;
  started: boolean;
  /** A read is waiting, so a new frame can go straight to it. */
  waiting: boolean;
  lastPull: number;
  /** Ends the connection itself: closing the stream can't reach a socket stuck writing. */
  kill?: () => void;
}

interface Capture {
  name: string;
  boundary: string;
  child?: ChildProcess;
  windowsPid?: number;
  /** The latest frame with its multipart framing, ready for any number of viewers. */
  part?: Uint8Array;
  seq: number;
  viewers: Set<Viewer>;
  /** When the current process started, and when it last said anything. */
  startedAt: number;
  lastOutput: number;
  retries: number;
  retryTimer?: NodeJS.Timeout;
  lingerTimer?: NodeJS.Timeout;
  leaseTimer?: NodeJS.Timeout;
  /** Bytes read towards the next message. */
  input: Buffer;
  stderrTail: string;
  watch?: CensorWatchLike;
  censorTimer?: NodeJS.Timeout;
  /** What the script was last told. */
  mode?: CaptureMode;
  state: CensorViewState;
  reason?: string;
  rectCount: number;
  /** Goes up each time the mode changes. */
  gen: number;
  /** Goes up with each sample passed on. */
  tick: number;
  lastSeq: number;
  lastLine: string;
  /** Generation the script has said it's on, and the one a frame must come from to be shown. */
  ackGen: number;
  dropUntil: number;
}

export type DesktopOpen =
  | { ok: true; stream: ReadableStream<Uint8Array>; boundary: string }
  | { ok: false; status: 404 | 429 | 503; error: string };

const live = new Set<DesktopViews>();

/** On HQ's way down. Synchronous, as it runs on process exit. */
export function stopAllDesktopViews() {
  for (const v of live) v.shutdown();
}

export class DesktopViews {
  private captures = new Map<string, Capture>();
  /** What the last capture of a session ended in, for a moment. Only names on a canvas get here, and old ones are pruned. */
  private recent = new Map<string, { state: DesktopState; until: number }>();
  /** Told to stop, not yet seen to exit. */
  private stopping = new Map<ChildProcess, NodeJS.Timeout>();
  private sweepTimer?: NodeJS.Timeout;
  private closed = false;
  private t: typeof TIMINGS;
  private spawnCapture: DesktopCaptureSpawn;
  private allowed: (session: string) => boolean;
  private watchCensor: CensorWatchFactory;
  /** Sessions the operator has turned the censor off for. Everything else, and everything after a restart, is on. */
  private censorOff = new Set<string>();

  constructor(opts: { allowed: (session: string) => boolean; spawn?: DesktopCaptureSpawn; timings?: Partial<typeof TIMINGS>; watchCensor?: CensorWatchFactory }) {
    this.allowed = opts.allowed;
    this.spawnCapture = opts.spawn ?? configuredCapture;
    this.t = { ...TIMINGS, ...opts.timings };
    this.watchCensor = opts.watchCensor ?? ((session, changed) => new CensorWatch(session, changed));
    live.add(this);
  }

  /** The operator's toggle, for the live view of this session only. */
  setCensor(name: string, on: boolean) {
    const key = name.toLowerCase();
    if (on) this.censorOff.delete(key);
    else this.censorOff.add(key);
    const capture = this.captures.get(key);
    if (capture) this.tellCapture(capture);
  }

  censorOn(name: string) {
    return !this.censorOff.has(name.toLowerCase());
  }

  /** What the page shows in its strip. Starts nothing. */
  censorStatus(name: string): { on: boolean; state: CensorViewState | "idle"; fields: number; reason?: string } {
    const capture = this.captures.get(name.toLowerCase());
    const on = this.censorOn(name);
    if (!capture) return { on, state: on ? "idle" : "off", fields: 0 };
    return { on, state: capture.state, fields: capture.rectCount, ...(capture.reason ? { reason: capture.reason } : {}) };
  }

  /** Works out what the capture should be doing now, and tells it if that's changed. */
  private tellCapture(capture: Capture) {
    const watch = capture.watch;
    const samples = watch?.samples() ?? [];
    const command = censorCommand({ on: this.censorOn(capture.name), samples, seen: watch?.seen() ?? false, now: Date.now() });
    capture.state = command.state;
    capture.reason = command.reason;
    capture.rectCount = command.rects.length;
    if (command.mode !== capture.mode) {
      // from showing everything to not: nothing made before this may be shown any more
      if (capture.mode === "pass") {
        capture.part = undefined;
        capture.dropUntil = capture.gen + 1;
      }
      capture.mode = command.mode;
      capture.gen++;
    }
    const seq = samples.at(-1)?.seq ?? 0;
    if (seq !== capture.lastSeq) {
      capture.lastSeq = seq;
      capture.tick++;
    }
    const line = commandLine(command, capture.gen, capture.tick);
    if (line === capture.lastLine) return;
    capture.lastLine = line;
    if (capture.child?.stdin?.writable) capture.child.stdin.write(line);
  }

  /** A viewer's multipart stream. Takes the session's name as already checked against the canvas. */
  open(name: string, opts: { token?: string; kill?: () => void } = {}): DesktopOpen {
    const key = name.toLowerCase();
    if (this.closed) return { ok: false, status: 503, error: "Headquarters is stopping" };
    let capture = this.captures.get(key);
    if (!capture) {
      const recent = this.recentState(key);
      if (recent) return { ok: false, status: recent === "gone" ? 404 : 503, error: recent === "gone" ? "that session has ended" : "that session can't be shown" };
      if (this.captures.size >= DESKTOP_MAX_SESSIONS) return { ok: false, status: 503, error: "too many sessions are being watched" };
      capture = this.begin(key, name);
    }
    if (capture.viewers.size >= DESKTOP_MAX_VIEWERS) return { ok: false, status: 429, error: "too many are watching that session" };
    const held = capture;
    clearTimeout(held.lingerTimer);
    held.lingerTimer = undefined;
    let viewer: Viewer;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        viewer = { token: opts.token, controller, sent: 0, started: false, waiting: false, lastPull: Date.now(), kill: opts.kill };
        held.viewers.add(viewer);
      },
      pull: () => {
        viewer.lastPull = Date.now();
        if (!viewer.started) {
          viewer.started = true;
          viewer.controller.enqueue(partHead(held.boundary));
        } else if (held.part && viewer.sent < held.seq) {
          viewer.sent = held.seq;
          viewer.controller.enqueue(held.part);
        } else {
          viewer.waiting = true;
        }
      },
      cancel: () => this.leave(held, viewer),
    }, { highWaterMark: 0 });
    return { ok: true, stream, boundary: held.boundary };
  }

  /** What a page needs to know about a session, and whether its own stream (by the token it chose) is still up. Starts nothing. */
  status(name: string, token?: string): { state: DesktopState; attached: boolean; frames: number } {
    const key = name.toLowerCase();
    const capture = this.captures.get(key);
    if (!capture) return { state: this.recentState(key) ?? "idle", attached: false, frames: 0 };
    return { state: capture.seq > 0 ? "live" : "starting", attached: !!token && [...capture.viewers].some((v) => v.token === token), frames: capture.seq };
  }

  /** For the tests and any later diagnostics: what's in memory right now. */
  stats() {
    return [...this.captures.values()].map((c) => ({ session: c.name, viewers: c.viewers.size, seq: c.seq, partBytes: c.part?.byteLength ?? 0, inputBytes: c.input.length, running: !!c.child }));
  }

  /** Every viewer ended and every capture told to stop, now. */
  shutdown() {
    this.closed = true;
    live.delete(this);
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const c of [...this.captures.values()]) this.finish(c);
    // HQ may be gone in a moment, so nothing waits on the timers. Stdin closing ends the script, and its lease covers the rest
    for (const child of [...this.stopping.keys()]) child.kill("SIGTERM");
  }

  private recentState(key: string): DesktopState | undefined {
    const r = this.recent.get(key);
    if (!r) return undefined;
    if (Date.now() < r.until) return r.state;
    this.recent.delete(key);
    return undefined;
  }

  private remember(key: string, state: DesktopState, forMs: number) {
    for (const [k, r] of this.recent) if (Date.now() >= r.until) this.recent.delete(k);
    this.recent.set(key, { state, until: Date.now() + forMs });
  }

  private begin(key: string, name: string): Capture {
    const capture: Capture = { name, boundary: `hqframe-${crypto.randomBytes(12).toString("hex")}`, seq: 0, viewers: new Set(), startedAt: 0, lastOutput: 0, retries: 0, input: Buffer.alloc(0), stderrTail: "", state: "unwatched", rectCount: 0, gen: 0, tick: 0, lastSeq: 0, lastLine: "", ackGen: 0, dropUntil: 0 };
    this.captures.set(key, capture);
    this.sweepTimer ??= setInterval(() => this.sweep(), this.t.sweepMs);
    this.sweepTimer.unref();
    capture.watch = this.watchCensor(name, () => this.tellCapture(capture));
    capture.censorTimer = setInterval(() => this.tellCapture(capture), this.t.censorCheckMs);
    capture.censorTimer.unref();
    this.launch(capture);
    return capture;
  }

  private launch(capture: Capture) {
    capture.retryTimer = undefined;
    capture.input = Buffer.alloc(0);
    capture.windowsPid = undefined;
    capture.startedAt = capture.lastOutput = Date.now();
    let child: ChildProcess;
    try {
      child = this.spawnCapture(capture.name);
    } catch (e) {
      console.warn(`[desktop] can't capture ${capture.name}:`, (e as Error).message);
      // a timer, so a viewer opening this very moment still gets its stream, which then ends
      capture.retryTimer = setTimeout(() => this.end(capture, "unavailable"), 0);
      capture.retryTimer.unref();
      return;
    }
    capture.child = child;
    // the script sends nothing until it has heard this, and a new process hasn't heard anything yet
    capture.lastLine = "";
    this.tellCapture(capture);
    // a failure to start arrives here, and on a pipe an EPIPE would otherwise be an uncaught error
    let failedToStart = false;
    child.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "EACCES") failedToStart = true;
      console.warn(`[desktop] capture of ${capture.name}:`, e.message);
    });
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.on("error", () => {});
    child.stdout?.on("data", (d: Buffer) => {
      if (capture.child === child) this.read(capture, child, d);
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (capture.child !== child) return;
      capture.stderrTail = (capture.stderrTail + d.toString()).slice(-2000);
      capture.windowsPid ??= Number(capture.stderrTail.match(/^pid=(\d+)/m)?.[1]) || undefined;
    });
    child.once("close", (code) => this.exited(capture, child, failedToStart ? EXIT_NO_HYPERV : code));
    // the script ends itself when these stop, however HQ goes away
    capture.leaseTimer = setInterval(() => {
      if (child.stdin?.writable) child.stdin.write("\n");
    }, this.t.leaseMs);
    capture.leaseTimer.unref();
  }

  /** Length-prefixed messages. Only the newest frame is kept, and a length that makes no sense ends the process. */
  private read(capture: Capture, child: ChildProcess, chunk: Buffer) {
    capture.lastOutput = Date.now();
    let input = capture.input.length ? Buffer.concat([capture.input, chunk]) : chunk;
    for (;;) {
      if (input.length < 4) break;
      const length = input.readUInt32LE(0);
      if (length === GENERATION_MARK) {
        if (input.length < 8) break;
        capture.ackGen = input.readUInt32LE(4);
        input = input.subarray(8);
        continue;
      }
      if (length > MAX_FRAME_BYTES) return this.broken(capture, child, `a frame of ${length} bytes`);
      if (input.length < 4 + length) break;
      if (length > 0) {
        const jpeg = input.subarray(4, 4 + length);
        if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return this.broken(capture, child, "a frame that isn't a JPEG");
        if (capture.ackGen >= capture.dropUntil) this.publish(capture, jpeg);
      }
      input = input.subarray(4 + length);
    }
    // a copy only of what's left over, so it can't pin the chunk it came from
    capture.input = input.length ? Buffer.from(input) : Buffer.alloc(0);
  }

  private broken(capture: Capture, child: ChildProcess, what: string) {
    console.warn(`[desktop] capture of ${capture.name} sent ${what}`);
    capture.input = Buffer.alloc(0);
    child.kill("SIGKILL");
    this.killWindowsSide(capture.windowsPid);
  }

  private publish(capture: Capture, jpeg: Buffer) {
    // Chromium shows a frame only once it has the next part's headers, not just its boundary. On a screen that isn't changing
    // there may be no next frame for a long time, so they go straight after each frame. That leaves no way to give a length
    const tail = partHead(capture.boundary);
    const part = Buffer.allocUnsafeSlow(jpeg.length + 2 + tail.length);
    jpeg.copy(part);
    part.write("\r\n", jpeg.length, "latin1");
    tail.copy(part, jpeg.length + 2);
    capture.part = part;
    capture.seq++;
    for (const v of capture.viewers) {
      if (!v.waiting) continue;
      v.waiting = false;
      v.sent = capture.seq;
      v.controller.enqueue(part);
    }
  }

  private exited(capture: Capture, child: ChildProcess, code: number | null) {
    this.forget(child);
    clearInterval(capture.leaseTimer);
    if (capture.child !== child) return;
    capture.child = undefined;
    if (code === EXIT_NO_VM || code === EXIT_NOT_RUNNING) return this.end(capture, "gone");
    if (code === EXIT_NO_HYPERV) return this.end(capture, "unavailable");
    if (!capture.viewers.size) return this.end(capture, "idle");
    if (Date.now() - capture.startedAt > this.t.stableMs) capture.retries = 0;
    if (capture.retries >= MAX_RETRIES) {
      console.warn(`[desktop] capture of ${capture.name} keeps stopping (${code}): ${capture.stderrTail.replace(/^pid=\d+\s*/gm, "").slice(-400)}`);
      return this.end(capture, "failed");
    }
    capture.retryTimer = setTimeout(() => this.launch(capture), this.t.retryMs * 2 ** capture.retries++);
    capture.retryTimer.unref();
  }

  private leave(capture: Capture, viewer: Viewer) {
    capture.viewers.delete(viewer);
    if (capture.viewers.size || capture.lingerTimer || this.closed || this.captures.get(capture.name.toLowerCase()) !== capture) return;
    capture.lingerTimer = setTimeout(() => this.finish(capture), this.t.lingerMs);
    capture.lingerTimer.unref();
  }

  /** The capture is over: every viewer ended, and its process told to stop if it hasn't. */
  private end(capture: Capture, state: DesktopState) {
    if (state === "gone") this.remember(capture.name.toLowerCase(), state, this.t.goneMs);
    if (state === "failed") this.remember(capture.name.toLowerCase(), state, this.t.failedMs);
    if (state === "unavailable") this.remember(capture.name.toLowerCase(), state, this.t.unavailableMs);
    this.finish(capture);
  }

  private finish(capture: Capture) {
    const key = capture.name.toLowerCase();
    if (this.captures.get(key) === capture) this.captures.delete(key);
    clearTimeout(capture.retryTimer);
    clearTimeout(capture.lingerTimer);
    clearInterval(capture.leaseTimer);
    clearInterval(capture.censorTimer);
    capture.watch?.stop();
    for (const v of [...capture.viewers]) this.cut(capture, v);
    capture.part = undefined;
    const child = capture.child;
    capture.child = undefined;
    if (child) this.stop(child, capture.windowsPid);
    if (!this.captures.size && !this.stopping.size) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private cut(capture: Capture, v: Viewer) {
    try {
      v.controller.close();
    } catch { /* already over */ }
    // caught up, it ends cleanly with the close above; stuck in a write, only this reaches the socket
    if (!v.waiting) v.kill?.();
    this.leave(capture, v);
  }

  /** Ask, by closing stdin. The Windows process outlives the Linux side's being killed, so a force goes to both. */
  private stop(child: ChildProcess, windowsPid?: number) {
    child.stdin?.destroy();
    const force = setTimeout(() => {
      // the Linux side hasn't exited, so the Windows side hasn't, so this id can't have been reused yet
      this.killWindowsSide(windowsPid);
      child.kill("SIGKILL");
      this.forget(child);
    }, this.t.forceMs);
    force.unref();
    this.stopping.set(child, force);
    child.once("close", () => this.forget(child));
  }

  private forget(child: ChildProcess) {
    clearTimeout(this.stopping.get(child));
    this.stopping.delete(child);
  }

  private killWindowsSide(pid?: number) {
    if (!pid) return;
    try {
      spawn("/mnt/c/Windows/System32/taskkill.exe", ["/PID", String(pid), "/F"], { stdio: "ignore" }).on("error", () => {}).unref();
    } catch { /* it has its own lease */ }
  }

  private sweep() {
    const now = Date.now();
    for (const capture of [...this.captures.values()]) {
      // a window can go from the canvas without a page saying so: cleared, closed, or a page that never lets go
      if (!this.allowed(capture.name)) {
        this.finish(capture);
        continue;
      }
      for (const v of [...capture.viewers]) {
        if (!v.waiting && viewerBehind(capture, v) && now - v.lastPull > this.t.stallMs) this.cut(capture, v);
      }
      if (capture.child && now - capture.lastOutput > this.t.silentMs) {
        // a hang looks the same as a crash from here on. The retry limit in exited() applies to it
        const child = capture.child;
        console.warn(`[desktop] capture of ${capture.name} has said nothing for ${this.t.silentMs / 1000} s`);
        this.killWindowsSide(capture.windowsPid);
        child.kill("SIGKILL");
      }
    }
  }
}

const viewerBehind = (capture: Capture, v: Viewer) => v.sent < capture.seq;
const partHead = (boundary: string) => Buffer.from(`--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`);
