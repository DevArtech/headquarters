import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PrinterConfig } from "./printer.js";

/**
 * The printer's camera as MJPEG: one ffmpeg (RTSPS in, JPEGs out) shared by every viewer, started by the first and
 * stopped a while after the last has gone. The RTSPS URL carries the access code, so it exists only in ffmpeg's
 * arguments: never in a log (ffmpeg's own messages are scrubbed of it), never in a response.
 */

export const CAMERA_MAX_VIEWERS = 8;
const CAMERA_TIMINGS = { idleMs: 30_000, firstFrameMs: 20_000, restartMs: 3_000, maxRestarts: 5, killGraceMs: 3_000 };

export type CameraSpawn = () => ChildProcess | { error: string };

const FFMPEG_CANDIDATES = () => [process.env.HQ_FFMPEG?.trim(), path.join(os.homedir(), ".local/share/hq-exp/video-watch/bin/ffmpeg")].filter((p): p is string => !!p);

/** ffmpeg's arguments: RTSP over TCP, about 1280 wide, 12 fps, middling JPEG quality, to stdout. */
export function cameraArgs(url: string): string[] {
  return ["-hide_banner", "-loglevel", "error", "-nostdin", "-rtsp_transport", "tcp", "-i", url, "-an", "-vf", "fps=12,scale=1280:-2", "-c:v", "mjpeg", "-q:v", "8", "-f", "mjpeg", "pipe:1"];
}

export function printerFfmpegSpawn(config: () => PrinterConfig | undefined): CameraSpawn {
  return () => {
    const cfg = config();
    if (!cfg) return { error: "no printer settings" };
    const bin = FFMPEG_CANDIDATES().find((p) => fs.existsSync(p)) ?? "ffmpeg";
    const url = `rtsps://bblp:${encodeURIComponent(cfg.accessCode)}@${cfg.host}:322/streaming/live/1`;
    const child = spawn(bin, cameraArgs(url), { stdio: ["ignore", "pipe", "pipe"] });
    try {
      if (child.pid) os.setPriority(child.pid, 15); // the camera is a nicety: it must never slow HQ or a print job's slicing
    } catch {
      /* not allowed: run at normal priority */
    }
    // ffmpeg can quote its input in an error; keep only a scrubbed tail
    let tail = "";
    child.stderr?.on("data", (c: Buffer) => {
      tail = (tail + c.toString("utf8")).slice(-600);
    });
    child.once("close", (code) => {
      if (code && tail) console.warn(`[printer] camera ffmpeg exited ${code}: ${tail.split(cfg.accessCode).join("***").split(encodeURIComponent(cfg.accessCode)).join("***").replace(/rtsps?:\/\/\S+/g, "<camera>").trim().slice(-300)}`);
    });
    return child;
  };
}

/** Splits a stream of concatenated JPEGs (ffmpeg's -f mjpeg) into frames, by their start and end markers. */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private maxBytes = 8 * 1024 * 1024) {}
  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Buffer[] = [];
    for (;;) {
      const start = this.buf.indexOf(SOI);
      if (start < 0) {
        this.buf = this.buf.subarray(Math.max(0, this.buf.length - 1));
        break;
      }
      const end = this.buf.indexOf(EOI, start + 2);
      if (end < 0) {
        this.buf = this.buf.subarray(start);
        if (this.buf.length > this.maxBytes) this.buf = Buffer.alloc(0);
        break;
      }
      out.push(Buffer.from(this.buf.subarray(start, end + 2)));
      this.buf = this.buf.subarray(end + 2);
    }
    return out;
  }
}
const SOI = Buffer.from([0xff, 0xd8, 0xff]);
const EOI = Buffer.from([0xff, 0xd9]);

const partHead = (boundary: string) => Buffer.from(`--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`);

interface Viewer { controller: ReadableStreamDefaultController<Uint8Array>; gone: boolean }

export type CameraOpen = { ok: true; stream: ReadableStream<Uint8Array>; boundary: string; leave: () => void } | { ok: false; error: string };

export class CameraHub {
  private child?: ChildProcess;
  private viewers = new Set<Viewer>();
  private latest?: { jpeg: Buffer; at: number };
  private frameWaiters = new Set<{ resolve: (b: Buffer) => void; reject: (e: Error) => void }>();
  private idleTimer?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  private restarts = 0;
  private lastError?: string;
  private boundary = `hqcam-${crypto.randomBytes(8).toString("hex")}`;
  private t: typeof CAMERA_TIMINGS;
  /** How many ffmpegs this hub has started, for the tests. */
  spawned = 0;

  constructor(private opts: { spawn: CameraSpawn; timings?: Partial<typeof CAMERA_TIMINGS>; now?: () => number }) {
    this.t = { ...CAMERA_TIMINGS, ...opts.timings };
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  get running() {
    return !!this.child;
  }

  get viewerCount() {
    return this.viewers.size;
  }

  private ensure(): string | undefined {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.child || this.restartTimer) return undefined;
    const made = this.opts.spawn();
    const refused = (made as { error?: unknown }).error;
    if (typeof refused === "string") {
      this.lastError = refused;
      return refused;
    }
    const child = made as ChildProcess;
    this.spawned++;
    this.child = child;
    const split = new JpegSplitter();
    child.stdout?.on("data", (c: Buffer) => {
      for (const jpeg of split.push(c)) this.onFrame(jpeg);
    });
    child.on("error", () => this.ended(child, "the camera couldn't start (ffmpeg)"));
    child.on("close", () => this.ended(child, "the camera stream ended"));
    return undefined;
  }

  private onFrame(jpeg: Buffer) {
    this.restarts = 0;
    this.lastError = undefined;
    this.latest = { jpeg, at: this.now() };
    for (const w of this.frameWaiters) w.resolve(jpeg);
    this.frameWaiters.clear();
    // the frame, then the next part's head: Chromium paints a part only once the next one starts
    const data = Buffer.concat([jpeg, Buffer.from("\r\n"), partHead(this.boundary)]);
    for (const v of this.viewers) {
      if (v.gone) continue;
      // a viewer that can't keep up skips frames rather than piling them up
      if ((v.controller.desiredSize ?? 1) < -2 * 1024 * 1024) continue;
      try {
        v.controller.enqueue(new Uint8Array(data));
      } catch {
        this.leave(v);
      }
    }
  }

  private ended(child: ChildProcess, why: string) {
    if (this.child !== child) return;
    this.child = undefined;
    this.lastError = why;
    for (const w of this.frameWaiters) w.reject(new Error(why));
    this.frameWaiters.clear();
    // someone is still watching: try again a few times
    if (this.viewers.size && this.restarts < this.t.maxRestarts) {
      this.restarts++;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (this.viewers.size) this.ensure();
      }, this.t.restartMs);
      this.restartTimer.unref?.();
    } else {
      for (const v of [...this.viewers]) {
        try {
          v.controller.close();
        } catch {
          /* already closed */
        }
        this.leave(v);
      }
    }
  }

  /** A live stream for one viewer. */
  open(): CameraOpen {
    if (this.viewers.size >= CAMERA_MAX_VIEWERS) return { ok: false, error: "too many people are watching the camera" };
    const error = this.ensure();
    if (error) return { ok: false, error };
    let viewer!: Viewer;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        viewer = { controller, gone: false };
        this.viewers.add(viewer);
        controller.enqueue(new Uint8Array(partHead(this.boundary)));
        // a frame from the last second shows straight away
        if (this.latest && this.now() - this.latest.at < 1_000) controller.enqueue(new Uint8Array(Buffer.concat([this.latest.jpeg, Buffer.from("\r\n"), partHead(this.boundary)])));
      },
      cancel: () => this.leave(viewer),
    });
    return { ok: true, stream, boundary: this.boundary, leave: () => this.leave(viewer) };
  }

  private leave(v: Viewer | undefined) {
    if (!v || v.gone) return;
    v.gone = true;
    this.viewers.delete(v);
    this.idleCheck();
  }

  private idleCheck() {
    if (this.viewers.size || this.frameWaiters.size || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.viewers.size && !this.frameWaiters.size) this.stop();
    }, this.t.idleMs);
    this.idleTimer.unref?.();
  }

  /** One frame: the latest if it's fresh, else the next. Starts the camera if need be; it stops again once idle. */
  async frame(): Promise<Buffer> {
    if (this.child && this.latest && this.now() - this.latest.at < 2_000) {
      this.idleCheckAfterUse();
      return this.latest.jpeg;
    }
    const error = this.ensure();
    if (error) throw new Error(error);
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const w = {
          resolve: (b: Buffer) => {
            clearTimeout(timer);
            resolve(b);
          },
          reject: (e: Error) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        const timer = setTimeout(() => {
          this.frameWaiters.delete(w);
          reject(new Error(this.lastError ?? "the camera sent no picture in time"));
        }, this.t.firstFrameMs);
        this.frameWaiters.add(w);
      });
    } finally {
      this.idleCheckAfterUse();
    }
  }

  private idleCheckAfterUse() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.idleCheck();
  }

  stop() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    this.child = undefined;
    this.latest = undefined;
    if (child) {
      child.kill("SIGTERM");
      const hard = setTimeout(() => child.kill("SIGKILL"), this.t.killGraceMs);
      hard.unref?.();
      child.once("close", () => clearTimeout(hard));
    }
  }
}
