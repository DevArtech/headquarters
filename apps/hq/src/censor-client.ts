import { spawn, type ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * What every consumer of the censor shares: the daemon's socket (censor-daemon.ts), merging rectangles, and the pilot's screenshot.
 *
 * The pilot's path is here on purpose, with nothing it could ask about the operator's toggle. That toggle lives in DesktopViews
 * (desktop-view.ts) and goes no further than the operator's capture: this file doesn't import it, and the daemon's protocol has no
 * word for it. The test in censor.test.ts checks both.
 *
 * It's loaded by ~/cua-win/mcp.mjs with Node's own type stripping as well as by HQ under tsx, so: no relative imports, and only
 * erasable TypeScript.
 */

export interface CensorRect {
  /** Stable while a field lives, so a field that moved between two samples can be covered along the way. */
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CensorSample {
  seq: number;
  /** Date.now() when the sample began. */
  at: number;
  /** Rectangles can be trusted: the browser answered in full, or there's no Edge at all. */
  ok: boolean;
  rects: CensorRect[];
  /** A sensitive field has been seen in this session, ever. */
  seen: boolean;
  browser: "up" | "absent" | "unknown";
  /** Why ok is false. */
  reason?: string;
}

/** A sample older than this says nothing about the screen now. */
export const CENSOR_STALE_MS = 1500;

export const censorDir = () => process.env.HQ_CENSOR_DIR || path.join(os.homedir(), ".hq-censor");
export const censorSocket = (session: string) => path.join(censorDir(), `${session.toLowerCase()}.sock`);
export const censorSeenFile = (session: string) => path.join(censorDir(), `${session.toLowerCase()}.seen`);

/** Survives the daemon, as "the finder is down" has to mean more once a sensitive field has been seen. */
export function censorSeenBefore(session: string): boolean {
  try {
    return fs.existsSync(censorSeenFile(session));
  } catch {
    // can't tell, so the careful answer
    return true;
  }
}

export const isFreshSample = (s: CensorSample | undefined, now: number, staleMs = CENSOR_STALE_MS): boolean => !!s && s.ok && now - s.at <= staleMs;

/** One rectangle per field, big enough for everywhere it was in these samples: a field caught moving between them is covered along the way. */
export function mergeRects(...samples: Array<readonly CensorRect[]>): CensorRect[] {
  const merged = new Map<string, CensorRect>();
  for (const rects of samples) {
    for (const r of rects) {
      const had = merged.get(r.id);
      if (!had) {
        merged.set(r.id, { ...r });
        continue;
      }
      const x = Math.min(had.x, r.x), y = Math.min(had.y, r.y);
      had.w = Math.max(had.x + had.w, r.x + r.w) - x;
      had.h = Math.max(had.y + had.h, r.y + r.h) - y;
      had.x = x;
      had.y = y;
    }
  }
  return [...merged.values()];
}

/** The form rectangles take to a capture script. Whole pixels, and only ever rounded outwards. */
export const rectsToWire = (rects: readonly CensorRect[]) =>
  rects.map((r) => {
    const x = Math.floor(r.x), y = Math.floor(r.y);
    return `${x},${y},${Math.ceil(r.x + r.w) - x},${Math.ceil(r.y + r.h) - y}`;
  }).join(";");

// ── the daemon's socket ──

export type CensorFillField = { id: string } | { name: string; origin?: string };
export type CensorFillResult = { ok: true; holds: "exact" | "digits"; method: "insertText" | "keyEvents"; length: number } | { ok: false; error: string };
export interface CensorFieldInfo {
  id: string;
  kind: string;
  name: string;
  origin: string;
  rect: CensorRect | null;
  switched: boolean;
  filled: boolean;
}

/** What a credential holds, part by part. */
export type CredentialPart = "username" | "password" | "number" | "expiry" | "code" | "postal" | "cardholder";
export type CredentialValues = Partial<Record<CredentialPart, string>>;
/** Where a credential may go and what it holds. The hosts are compared with what the debugging protocol reports for each frame. */
export interface FillRule {
  topHosts: string[];
  /** Any frame below the top. */
  frameHosts: string[];
  parts: CredentialPart[];
  /** Just this part of the set. */
  only?: CredentialPart;
}
/** One line of an order as the page shows it (order-items.ts). For the operator to read, and nothing else. */
export interface OrderItem {
  name: string;
  qty?: number;
  price?: string;
  options?: string[];
}
export interface OrderReading {
  items: OrderItem[];
  subtotal?: string;
  tax?: string;
  tip?: string;
  total?: string;
}
/** The items, where they were read, and the page's own figures. */
export interface OrderSurvey extends OrderReading {
  /** Where the items came from. Absent when there are none. */
  itemsFrom?: { where: "page" | "earlier"; host: string; at: number };
}
export type FillSurvey = { ok: true; topHost: string; topPage: string; frames: string[]; found: CredentialPart[]; missing: CredentialPart[]; amount?: string; order?: OrderSurvey } | { ok: false; error: string };
export type FillSetResult = { ok: true; filled: CredentialPart[]; missing: CredentialPart[]; topHost: string; frames: string[] } | { ok: false; error: string };

/** Newline-delimited JSON over a Unix socket. Each request gets one reply; a subscriber is also sent every sample. */
export class CensorClient {
  private socket?: net.Socket;
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private onSample?: (s: CensorSample) => void;
  private onClose?: () => void;
  private session: string;

  constructor(session: string) {
    this.session = session;
  }

  connect(handlers: { sample?: (s: CensorSample) => void; close?: () => void } = {}): Promise<void> {
    this.onSample = handlers.sample;
    this.onClose = handlers.close;
    return new Promise((resolve, reject) => {
      const socket = net.connect(censorSocket(this.session));
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.removeListener("error", reject);
        socket.on("error", () => {});
        this.socket = socket;
        readline.createInterface({ input: socket }).on("line", (l) => this.heard(l));
        socket.once("close", () => this.closed());
        if (handlers.sample) socket.write('{"op":"subscribe"}\n');
        resolve();
      });
    });
  }

  close() {
    this.socket?.destroy();
    this.closed();
  }

  private closed() {
    this.socket = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("the censor daemon went away"));
    }
    this.pending.clear();
    const close = this.onClose;
    this.onClose = undefined;
    close?.();
  }

  private heard(line: string) {
    let m: { id?: number; sample?: CensorSample; result?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.sample && m.id === undefined) return this.onSample?.(m.sample);
    const p = m.id === undefined ? undefined : this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id!);
    clearTimeout(p.timer);
    p.resolve(m.result);
  }

  private ask<T>(request: object, timeoutMs: number): Promise<T> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new Error("the censor daemon isn't connected"));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("the censor daemon didn't answer in time"));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      socket.write(JSON.stringify({ ...request, id }) + "\n");
    });
  }

  /** A sample that began after this was asked for. */
  sample(timeoutMs = 3000): Promise<CensorSample> {
    return this.ask({ op: "sample" }, timeoutMs);
  }

  fields(timeoutMs = 3000): Promise<CensorFieldInfo[]> {
    return this.ask({ op: "fields" }, timeoutMs);
  }

  fill(field: CensorFillField, value: string, timeoutMs = 15_000): Promise<CensorFillResult> {
    return this.ask({ op: "fill", field, value }, timeoutMs);
  }

  /** What a fill would do on the page showing now, with no value involved. */
  surveyFill(rule: FillRule, timeoutMs = 15_000): Promise<FillSurvey> {
    return this.ask({ op: "survey", rule }, timeoutMs);
  }

  fillSet(rule: FillRule, values: CredentialValues, timeoutMs = 60_000): Promise<FillSetResult> {
    return this.ask({ op: "fillset", rule, values }, timeoutMs);
  }
}

// ── the pilot's screenshot ──

export type PilotVerdict = { ok: true; rects: CensorRect[] } | { ok: false; reason: string };

const seenWords = (seen: boolean) => (seen ? " A sensitive field has been seen in this session." : "");

/** Whether a frame caught between these two samples may leave, and with what blacked out. There's no way here to ask for less than that. */
export function pilotVerdict(before: CensorSample | undefined, after: CensorSample | undefined, now: number, staleMs = CENSOR_STALE_MS): PilotVerdict {
  for (const s of [before, after]) {
    if (!s) return { ok: false, reason: "Screenshot withheld: the censor did not answer, so sensitive fields can't be blacked out." };
    if (!s.ok) return { ok: false, reason: `Screenshot withheld: ${s.reason ?? "the censor can't see the browser"}.${seenWords(s.seen)}` };
  }
  if (!isFreshSample(after, now, staleMs)) return { ok: false, reason: `Screenshot withheld: the censor's rectangles are out of date.${seenWords(after!.seen)}` };
  return { ok: true, rects: mergeRects(before!.rects, after!.rects) };
}

export interface PilotFrames {
  /** Takes a frame and holds it, unencoded. */
  capture(): Promise<void>;
  /** Blacks these out of the held frame, then encodes it. */
  emit(rects: CensorRect[]): Promise<Buffer>;
  /** Forgets the held frame. */
  discard(): Promise<void>;
}

export interface PilotShotDeps {
  /** A sample that began after this was called. Throws or returns nothing if there's no censor. */
  sample: () => Promise<CensorSample | undefined>;
  frames: PilotFrames;
  now?: () => number;
}

export type PilotShot = { ok: true; png: Buffer; rects: number } | { ok: false; error: string };

/**
 * Sample, capture, sample again, and only then let the frame out, with every place a field was in those samples blacked out.
 * So a field that moves can't slip past: the frame's moment lies between two samples, whichever one is slow.
 */
export async function pilotScreenshot(deps: PilotShotDeps): Promise<PilotShot> {
  const now = deps.now ?? Date.now;
  const sample = () => deps.sample().catch(() => undefined);
  const before = await sample();
  const early = pilotVerdict(before, before, now());
  if (!early.ok) return { ok: false, error: early.reason };
  try {
    await deps.frames.capture();
  } catch (e) {
    return { ok: false, error: `Screenshot failed: ${(e as Error).message}` };
  }
  const verdict = pilotVerdict(before, await sample(), now());
  if (!verdict.ok) {
    await deps.frames.discard().catch(() => {});
    return { ok: false, error: verdict.reason };
  }
  try {
    return { ok: true, png: await deps.frames.emit(verdict.rects), rects: verdict.rects.length };
  } catch (e) {
    await deps.frames.discard().catch(() => {});
    return { ok: false, error: `Screenshot failed: ${(e as Error).message}` };
  }
}

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

/** pilot-frames.ps1, kept running: a new powershell.exe takes about 1.3 s, which is far too long between two samples. */
export class PowerShellPilotFrames implements PilotFrames {
  private session: string;
  private child?: ChildProcess;
  private waiting?: { resolve: (line: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

  constructor(session: string) {
    this.session = session;
  }

  private ensure(): ChildProcess {
    if (this.child && this.child.exitCode === null) return this.child;
    const script = execFileSync("wslpath", ["-w", fileURLToPath(new URL("./pilot-frames.ps1", import.meta.url))], { encoding: "utf8", timeout: 5000 }).trim();
    const child = spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Session", this.session], { stdio: ["pipe", "pipe", "ignore"], cwd: "/mnt/c" });
    this.child = child;
    child.on("error", () => {});
    child.stdin!.on("error", () => {});
    readline.createInterface({ input: child.stdout! }).on("line", (line) => {
      const w = this.waiting;
      if (!w) return;
      this.waiting = undefined;
      clearTimeout(w.timer);
      w.resolve(line);
    });
    child.once("close", () => {
      this.child = undefined;
      const w = this.waiting;
      this.waiting = undefined;
      if (w) {
        clearTimeout(w.timer);
        w.reject(new Error("the capture process stopped"));
      }
    });
    return child;
  }

  private say(line: string, timeoutMs: number): Promise<string> {
    const child = this.ensure();
    return new Promise<string>((resolve, reject) => {
      if (this.waiting) return reject(new Error("another screenshot is under way"));
      const timer = setTimeout(() => {
        this.waiting = undefined;
        reject(new Error("the capture process didn't answer"));
        child.kill("SIGKILL");
      }, timeoutMs);
      this.waiting = { resolve, reject, timer };
      child.stdin!.write(line + "\n");
    }).then((reply) => {
      if (reply.startsWith("error ")) throw new Error(reply.slice(6));
      return reply;
    });
  }

  async capture() {
    await this.say("capture", 20_000);
  }

  async emit(rects: CensorRect[]) {
    const reply = await this.say(`emit ${rectsToWire(rects)}`, 10_000);
    if (!reply.startsWith("png ")) throw new Error("the capture process gave no picture");
    return Buffer.from(reply.slice(4), "base64");
  }

  async discard() {
    await this.say("discard", 5000);
  }

  stop() {
    this.child?.stdin?.end();
  }
}

/** The whole of the pilot's screenshot for a real session, for ~/cua-win/mcp.mjs. */
export async function realPilotScreenshot(session: string, frames: PilotFrames): Promise<PilotShot> {
  const client = new CensorClient(session);
  try {
    await client.connect();
  } catch {
    return { ok: false, error: `Screenshot withheld: the censor for session ${session} isn't running, so sensitive fields can't be blacked out.${seenWords(censorSeenBefore(session))} Nothing can be seen until it is.` };
  }
  try {
    return await pilotScreenshot({ sample: () => client.sample(), frames });
  } finally {
    client.close();
  }
}
