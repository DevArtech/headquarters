import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * The human-check gate (docs/pilot-human-check.md): the code that makes a pilot stop while a human check is open, rather than prose
 * asking it to. Every pilot starts through pilot-launch.sh, which runs `prepare` here. That puts the rules at the top of the goal and a
 * `claude` of ours first on the runner's PATH. Ours rewrites the runner's MCP config so the pilot's desktop tools are reached only
 * through `proxy`, and the proxy:
 *
 * - adds a `human_check` tool, the pilot's way to hand a check over and to wait for it in code;
 * - while a check is open, refuses every tool but screenshot, wait, list_credentials and human_check, without passing it on;
 * - keeps wait within the tool server's own 15 s cap;
 * - ends the check on time (10 minutes) whoever is looking.
 *
 * The open check lives in `<log dir>/<session>.gate.json`, beside the pilot's log, so HQ (pilot-human-check.ts) and the proxy share it:
 * HQ opens it when the pilot only wrote the marker line, and closes it when the operator says it's done or the run ends.
 *
 * Loaded by plain node with type stripping (`node pilot-gate.ts ...`) as well as by HQ under tsx, so: no relative imports, and only
 * erasable TypeScript, as censor-client.ts.
 */

export const HUMAN_CHECK_MINUTES = 10;
export const GATE_TIMEOUT_MS = HUMAN_CHECK_MINUTES * 60_000;
/** ~/cua-win/mcp.mjs caps one wait at this many seconds. */
export const WAIT_CAP_S = 15;
/** One human_check call waits at most this long, far inside the runner's MCP_TOOL_TIMEOUT of 200 s. */
export const HUMAN_CHECK_HOLD_MS = 60_000;
/** What a pilot may still call while a check is open: looking, and nothing that touches the screen. */
export const GATE_ALLOWED_WHILE_OPEN: ReadonlySet<string> = new Set(["screenshot", "wait", "list_credentials", "human_check"]);
const SESSION = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TEXT_MAX = 200;

/** What every pilot is told, before its goal. The gate holds it to the pause and the timeout; this tells it why and how. */
export const PILOT_HUMAN_CHECK_RULES =
  "Human checks: if a page shows a human-verification challenge (Cloudflare \"Verify you are human\" or Turnstile, a CAPTCHA, reCAPTCHA or hCaptcha, " +
  "\"press and hold\", picking images, or any other bot check), never try to solve it, click it, tick it, hold it or type into it, and don't look for a way round it. " +
  "Hand it to the operator: call human_check with action \"needed\", the page's address as url and one line saying what the challenge is as what. " +
  "Also write, on a line of its own, HUMAN CHECK NEEDED: <the page's address> | <the same line>. " +
  "While the check is open your click, drag, scroll, type, key and fill tools are refused; you can only take screenshots and wait. " +
  "human_check waits up to a minute and then says whether the check is still open: call it again with action \"wait\" until it isn't. " +
  "If a screenshot shows the challenge is gone, call human_check with action \"cleared\" and carry on with the goal. " +
  `If it says the check timed out (after ${HUMAN_CHECK_MINUTES} minutes), skip that page and anything that needs it, and say in your report that the human check timed out there: nothing that acts on that page will work any more, and the only way on is to another address (key "ctrl+l", type the address, key "enter").\n\n`;

export type GateHow = "cleared" | "timeout" | "ended";
export type GateBy = "pilot" | "operator" | "hq";

export interface GateState {
  v: 1;
  session: string;
  /** One more for each check opened in this session, so a close can name the check it means. */
  epoch: number;
  state: "open" | "closed";
  openedAt: number;
  deadline: number;
  openedBy: "pilot" | "hq";
  url?: string;
  text: string;
  /** A screenshot the pilot asked for since the check opened came back with a picture, so its "cleared" rests on something it saw. */
  looked?: boolean;
  closedAt?: number;
  how?: GateHow;
  closedBy?: GateBy;
  /**
   * A check timed out on this page, so the pilot skips it, in code: until it has gone to another address through the address bar
   * (focus it, type a different address, Enter), every tool that could act on the page is refused. Kept across a newer check; only the
   * operator's Done or the next run's prepare ends it.
   */
  skip?: GateSkip;
}

export interface GateSkip {
  url?: string;
  epoch: number;
  /**
   * How far through the one way out it is: start, the address bar focused, a new address typed, Enter pressed. Each step counts only
   * once the tool server has answered it with a success; after Enter the skip ends only when the browser shows another page.
   */
  step: "start" | "focused" | "typed" | "entered";
  /** The page the browser showed when the address bar was focused: the timed-out page, as the browser itself reports it. */
  from?: string;
}

const name = (session: string) => {
  const s = session.toLowerCase();
  return SESSION.test(s) && s !== "master" && !s.startsWith("hq-") ? s : undefined;
};

export const gateFile = (dir: string, session: string) => path.join(dir, `${name(session) ?? "_"}.gate.json`);

/** Control characters, zero-width ones, line and paragraph separators and bidi overrides: each becomes a space. */
const HIDDEN = (c: number) => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);

/** One line of plain text, capped: it came from the pilot, which read it off a web page. */
export function gateText(raw: unknown, max = TEXT_MAX): string {
  if (typeof raw !== "string") return "";
  const s = [...raw].map((ch) => (HIDDEN(ch.codePointAt(0)!) ? " " : ch)).join("").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Only a plain http(s) address with no login in it. */
export function gateUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw || raw.length > 2000) return undefined;
  try {
    const u = new URL(raw.trim().replace(/^<|>$/g, ""));
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return undefined;
    return u.href.length <= TEXT_MAX + 100 ? u.href : `${u.origin}${u.pathname}`.slice(0, TEXT_MAX + 100);
  } catch {
    return undefined;
  }
}

/** The gate as written. strict: a file that is there but can't be read or makes no sense throws, for the proxy to refuse on. */
export function readGate(dir: string, session: string, strict = false): GateState | undefined {
  if (!name(session)) return undefined;
  let g: GateState | undefined;
  try {
    g = JSON.parse(fs.readFileSync(gateFile(dir, session), "utf8")) as GateState;
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`the gate file can't be read: ${(e as Error).message.slice(0, 120)}`);
    return undefined;
  }
  if (g && g.v === 1 && (g.state === "open" || g.state === "closed") && Number.isFinite(g.epoch) && Number.isFinite(g.deadline)) return g;
  if (strict) throw new Error("the gate file makes no sense");
  return undefined;
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The session's gate lock held around fn. A lock older than 5 s is a writer that died, and is taken. */
function withGateLock<T>(dir: string, s: string, fn: () => T): T {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, `${s}.gate.lock`);
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 5000 || i > 400) fs.rmSync(lock, { recursive: true, force: true });
      else sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Read, change and write the gate under a lock, so HQ and the proxy never lose each other's word. The write is a rename, so a reader
 * sees the old state or the new one, never half of one. A check that stops being open here revokes the operator's control token
 * (handoff-input.ps1) first, in the same lock, whoever closes it: the proxy, HQ, prepare or the runner's end. If the token can't be
 * revoked, the gate isn't changed either, and this throws.
 */
export function updateGate(dir: string, session: string, change: (g: GateState | undefined) => GateState | undefined): GateState | undefined {
  const s = name(session);
  if (!s) return undefined;
  return withGateLock(dir, s, () => {
    const was = readGate(dir, s);
    const next = change(was);
    if (next && next !== was) {
      if (was?.state === "open" && (next.state !== "open" || next.epoch !== was.epoch)) writeControlToken(controlFile(dir, s), undefined);
      const tmp = path.join(dir, `.${s}.gate.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, gateFile(dir, s));
    }
    return next;
  });
}

// ── the operator's control token, which the input worker reads before every step (handoff-input.ps1) ──

/** Where a session's control token lives: beside the gate files, so whoever closes a gate can revoke it. */
export const controlFile = (dir: string, session: string) => path.join(dir, "_handoff-control", name(session) ?? "_");

/**
 * Where a session's runner says it's alive: pilot-launch.sh writes its PID there before it becomes the runner and deletes it the moment
 * the runner exits, so the input worker, which reads it before every step, stops with the runner and not a Node start later.
 */
export const aliveFile = (dir: string, session: string) => path.join(dir, "_handoff-control", `${name(session) ?? "_"}.alive`);

/**
 * The token, written whole and renamed into place, so the worker reads the old one or the new one, never half: "on <epoch> <deadline>"
 * while that control epoch may act, until that time (ms since 1970, which the worker checks against its own clock), and "off" otherwise.
 */
export function writeControlToken(file: string, on: { epoch: number; deadline: number } | undefined) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, on ? `on ${on.epoch} ${Math.floor(on.deadline)}\n` : "off\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Turn the operator's control on for this control epoch, or off. On is written only while the gate is open with the check's epoch and
 * before both deadlines, checked under the gate lock, so a gate closed elsewhere a moment ago can't be undone by a late "on": anything
 * else writes "off". Says whether control is on. Throws if the token couldn't be written.
 */
export function setControl(dir: string, session: string, on: { epoch: number; check: number; deadline: number } | undefined, now: number): boolean {
  const s = name(session);
  if (!s) return false;
  return withGateLock(dir, s, () => {
    const g = on ? readGate(dir, s) : undefined;
    const ok = !!on && g?.state === "open" && g.epoch === on.check && now < g.deadline && now < on.deadline;
    writeControlToken(controlFile(dir, s), ok ? { epoch: on!.epoch, deadline: Math.min(on!.deadline, g!.deadline) } : undefined);
    return ok;
  });
}

/** Open a check, or give back the one already open. */
export function openGate(dir: string, session: string, o: { url?: unknown; text?: unknown; by: "pilot" | "hq"; now: number; timeoutMs?: number }): GateState | undefined {
  const s = name(session);
  if (!s) return undefined;
  return updateGate(dir, s, (g) => {
    if (g?.state === "open" && o.now < g.deadline) return g;
    const url = gateUrl(o.url);
    // a page being skipped stays skipped: a new check on it doesn't let the pilot out
    return { v: 1, session: s, epoch: (g?.epoch ?? 0) + 1, state: "open", openedAt: o.now, deadline: o.now + (o.timeoutMs ?? GATE_TIMEOUT_MS), openedBy: o.by, ...(url ? { url } : {}), text: gateText(o.text) || "A human check", ...(g?.skip ? { skip: g.skip } : {}) };
  });
}

/**
 * Close the open check: the one with this epoch, or whichever is open when no epoch is given. A timeout starts the skip of its page; the
 * operator's own Done ends one.
 */
export function closeGate(dir: string, session: string, o: { how: GateHow; by: GateBy; now: number; epoch?: number }): GateState | undefined {
  return updateGate(dir, session, (g) => {
    if (!g || g.state !== "open" || (o.epoch !== undefined && g.epoch !== o.epoch)) return g;
    const { skip: was, ...rest } = g;
    const skip: GateSkip | undefined = o.how === "timeout" ? { ...(g.url ? { url: g.url } : {}), epoch: g.epoch, step: "start" } : o.how === "cleared" && o.by === "operator" ? undefined : was;
    return { ...rest, state: "closed", closedAt: o.now, how: o.how, closedBy: o.by, ...(skip ? { skip } : {}) };
  });
}

/** A key combination as one spelling: lower case, "ctrl", "enter". */
const keyName = (raw: unknown) =>
  typeof raw === "string" ? raw.toLowerCase().replace(/\s+/g, "").replace(/control/g, "ctrl").replace(/return/g, "enter") : "";
/** The keys that put the browser's focus in its address bar. */
const ADDRESS_BAR_KEYS = new Set(["ctrl+l", "alt+d", "f6"]);

/** What the pilot typed into the address bar, as the address it goes to, if it is one. */
export function typedAddress(raw: string): string | undefined {
  const t = raw.trim();
  if (!t || /\s/.test(t)) return undefined;
  return gateUrl(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`);
}

export const samePage = (a: string, b: string | undefined) => {
  if (!b) return false;
  try {
    const x = new URL(a), y = new URL(b);
    return x.host === y.host && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
};

/**
 * Whether a tool call may go while a page is skipped, and where that leaves the skip once the tool server says it worked. Only the way
 * out of the page goes: the address bar's key, Ctrl+A in it, a different address typed, Enter (or a newline at the end of the typing).
 * Anything else that could act on the page is refused. Nothing here ends the skip: after Enter it waits, in "entered", for the browser
 * to show another page (leftPage); the address bar's key starts the way out again, should the address not have gone.
 */
export function skipStep(skip: GateSkip, tool: string, args: Record<string, unknown>): { ok: false; why: string } | { ok: true; next: GateSkip } {
  if (tool === "key") {
    const k = keyName(args.keys);
    if (ADDRESS_BAR_KEYS.has(k)) return { ok: true, next: { ...skip, step: "focused" } };
    if (k === "ctrl+a" && (skip.step === "focused" || skip.step === "typed")) return { ok: true, next: skip };
    if (k === "enter" && skip.step === "typed") return { ok: true, next: { ...skip, step: "entered" } };
    return { ok: false, why: skip.step === "start" ? "focus the address bar first (key \"ctrl+l\")" : skip.step === "focused" ? "type the new address first" : skip.step === "typed" ? "press key \"enter\" to go there" : ENTERED_WHY };
  }
  if (tool === "type" && (skip.step === "focused" || skip.step === "typed")) {
    const text = typeof args.text === "string" ? args.text : "";
    const enter = /[\r\n]+$/.test(text);
    const to = typedAddress(text.replace(/[\r\n]+$/, ""));
    if (!to) return { ok: false, why: "type a web address, and nothing else, into the address bar" };
    if (samePage(to, skip.url) || samePage(to, skip.from)) return { ok: false, why: "that is the page that is being skipped: go somewhere else" };
    return { ok: true, next: { ...skip, step: enter ? "entered" : "typed" } };
  }
  return { ok: false, why: skip.step === "start" ? "the only way on is to another address: key \"ctrl+l\", type the address, key \"enter\"" : skip.step === "entered" ? ENTERED_WHY : "only typing the new address and Enter go now" };
}

const ENTERED_WHY = "the browser hasn't shown another page yet: take a screenshot or wait, and if the address didn't go, key \"ctrl+l\" and try again";

/** Whether the page the browser shows now is another one than the skipped page: known, and neither the timed-out address nor the page it showed then. */
export function leftPage(skip: GateSkip, page: string | undefined): boolean {
  if (!page || !gateUrl(page) || (!skip.url && !skip.from)) return false;
  return !samePage(page, skip.url) && !samePage(page, skip.from);
}

/** The page the session's browser shows, from its censor daemon (censor-daemon.ts, op "page"), or undefined if that can't be told. */
export function censorPage(socketFile: string, timeoutMs = 3000): Promise<string | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const sock = net.connect(socketFile);
    sock.on("error", () => finish(undefined));
    sock.on("connect", () => sock.write(JSON.stringify({ op: "page", id: 1 }) + "\n"));
    readline.createInterface({ input: sock }).on("line", (l) => {
      try {
        const m = JSON.parse(l) as { id?: unknown; result?: { ok?: unknown; page?: unknown } };
        if (m.id !== 1) return;
        finish(m.result?.ok === true && typeof m.result.page === "string" ? m.result.page : undefined);
      } catch {
        finish(undefined);
      }
    });
  });
}

/** The gate as it stands now: an open check past its deadline is closed as timed out, by whoever looks first. */
export function gateNow(dir: string, session: string, now: number, strict = false): GateState | undefined {
  const g = readGate(dir, session, strict);
  if (g?.state === "open" && now >= g.deadline) return closeGate(dir, session, { how: "timeout", by: "hq", now, epoch: g.epoch });
  return g;
}

/** The proxy says it's up for a session, so HQ can tell a pilot started without its gate. */
export function markProxy(dir: string, session: string, now: number) {
  const s = name(session);
  if (!s) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${s}.gate-proxy`), JSON.stringify({ pid: process.pid, at: now }), { mode: 0o600 });
}

/** Whether a proxy came up for the session at or after this time. */
export function proxyMarkedSince(dir: string, session: string, since: number): boolean {
  const s = name(session);
  if (!s) return false;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, `${s}.gate-proxy`), "utf8")) as { at?: unknown };
    return typeof m.at === "number" && m.at >= since;
  } catch {
    return false;
  }
}

// ── the proxy between the pilot and its desktop tools ──

type Json = Record<string, unknown>;
type Id = string | number;

export const HUMAN_CHECK_TOOL = {
  name: "human_check",
  description:
    "Hand a human-verification challenge (CAPTCHA, Cloudflare/Turnstile, press and hold, any bot check) to the operator, and wait for it. Never solve one yourself. " +
    "action \"needed\" opens the check (give url and what); while it is open every tool but screenshot, wait and list_credentials is refused. " +
    "Each call waits up to a minute and says whether the check is still open; call again with \"wait\" until it isn't. " +
    "\"cleared\": a screenshot you took since the check opened shows the challenge gone. A check open 10 minutes times out: then skip that page.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["needed", "wait", "cleared"] },
      url: { type: "string", description: "The page's address" },
      what: { type: "string", description: "One line saying what the challenge is" },
    },
    required: ["action"],
  },
};

export interface GateOptions {
  dir: string;
  session: string;
  now?: () => number;
  timeoutMs?: number;
  holdMs?: number;
  pollMs?: number;
  /** A line to the tool server. */
  toTools: (line: string) => void;
  /** A line to the pilot (claude). */
  toPilot: (line: string) => void;
  /** What happened, for stderr. */
  say?: (line: string) => void;
  /** The page the browser shows now, as the browser reports it (censorPage), for the end of a skip. Undefined: it can't be told. */
  page?: () => Promise<string | undefined>;
  /** After Enter on the way out of a skipped page, how many times to look for another page, and how far apart. */
  pageTries?: number;
  pageEveryMs?: number;
}

const reply = (id: Id, text: string, isError = false) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } });
const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * One pilot's tools, gated. Lines go both ways untouched except: tools/list gains human_check; a tools/call is refused here while a
 * check is open unless it only looks; wait is held to the cap; human_check is answered here and never reaches the tool server.
 */
export class PilotToolGate {
  private lists = new Set<Id>();
  /** Screenshots asked for while a check was open, by call, with that check's epoch: they count once they come back with a picture. */
  private shots = new Map<Id, number>();
  /**
   * A step on the way out of a skipped page, sent on to the tool server and not yet answered: it counts, and moves the skip on, only
   * when the answer is a success. Until then nothing else that acts goes.
   */
  private skipCalls = new Map<Id, { epoch: number; from: GateSkip["step"]; next: GateSkip }>();
  private looking?: Promise<void>;
  private o: Required<Omit<GateOptions, "say" | "page">> & { say: (line: string) => void; page: () => Promise<string | undefined> };
  /** Calls answered here that are still running, so the tool server's stream can end only after them. */
  pending = new Set<Promise<void>>();

  constructor(o: GateOptions) {
    const given = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as unknown as GateOptions;
    this.o = { now: Date.now, timeoutMs: GATE_TIMEOUT_MS, holdMs: HUMAN_CHECK_HOLD_MS, pollMs: 1000, say: () => {}, page: async () => undefined, pageTries: 10, pageEveryMs: 500, ...given };
  }

  /**
   * After Enter on the way out of a skipped page: the skip ends once the browser shows another page, and not before. Looks a few times,
   * a little apart; the pilot's next screenshot or wait looks again. Resolves when it has stopped looking.
   */
  lookForAnotherPage(): Promise<void> {
    this.looking ??= (async () => {
      try {
        for (let i = 0; i < this.o.pageTries; i++) {
          const g = readGate(this.o.dir, this.o.session);
          if (g?.skip?.step !== "entered") return;
          const page = await this.o.page().catch(() => undefined);
          if (leftPage(g.skip, page)) {
            let ended = false;
            updateGate(this.o.dir, this.o.session, (s) => {
              if (!s?.skip || s.skip.epoch !== g.skip!.epoch || s.skip.step !== "entered") return s;
              ended = true;
              const { skip: _gone, ...rest } = s;
              return rest;
            });
            if (ended) this.o.say(`left the skipped page ${g.skip.url ?? g.skip.from ?? ""} for ${page}`.trim());
            return;
          }
          await new Promise((r) => setTimeout(r, this.o.pageEveryMs));
        }
      } catch (e) {
        this.o.say(`couldn't end the skip: ${(e as Error).message}`);
      } finally {
        this.looking = undefined;
      }
    })();
    return this.looking;
  }

  /** The page showing when the address bar was focused, kept as the skipped page too (its address may not have been known). */
  private async noteFrom(epoch: number) {
    const page = await this.o.page().catch(() => undefined);
    if (!page || !gateUrl(page)) return;
    try {
      // before Enter only: typing into the address bar doesn't leave the page, Enter may
      updateGate(this.o.dir, this.o.session, (s) => (s?.skip && s.skip.epoch === epoch && !s.skip.from && (s.skip.step === "focused" || s.skip.step === "typed") ?{ ...s, skip: { ...s.skip, from: page } } : s));
    } catch (e) {
      this.o.say(`couldn't note the skipped page: ${(e as Error).message}`);
    }
  }

  private track(p: Promise<void>) {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  // strict: a gate file that's there but unreadable is a closed door, not an open one
  private gate = () => gateNow(this.o.dir, this.o.session, this.o.now(), true);

  fromPilot(line: string) {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return this.o.toTools(line);
    }
    if (m.method === "tools/list" && m.id !== undefined) this.lists.add(m.id as Id);
    if (m.method !== "tools/call" || m.id === undefined) return this.o.toTools(line);
    const id = m.id as Id;
    const params = (m.params ?? {}) as Json;
    const tool = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Json;
    if (tool === HUMAN_CHECK_TOOL.name) {
      this.track(this.humanCheck(args).then((text) => this.o.toPilot(reply(id, text)), (e) => this.o.toPilot(reply(id, `human_check failed: ${(e as Error).message}`, true))));
      return;
    }
    let g: GateState | undefined;
    try {
      g = this.gate();
    } catch (e) {
      this.o.say(`gate unreadable, refusing ${tool}: ${(e as Error).message}`);
      return this.o.toPilot(reply(id, `Refused: the human-check gate couldn't be read (${(e as Error).message}). Take a screenshot and try again.`, true));
    }
    const open = g?.state === "open";
    if (open && !GATE_ALLOWED_WHILE_OPEN.has(tool)) {
      this.o.say(`refused ${tool}: human check ${g!.epoch} open`);
      return this.o.toPilot(
        reply(id, `Refused: a human check is open on this session (${g!.text}), so ${tool} is off until the operator has done it (${clock(g!.deadline - this.o.now())} left). Don't try to pass it. Call human_check with action "wait", take screenshots, or call human_check with action "cleared" once a screenshot shows it gone.`, true),
      );
    }
    // a page whose check timed out is skipped in code: nothing acts on it, and the one way on is to another address. Each step goes on
    // to the tool server but counts only once it answers with a success (fromTools); the skip ends only once another page shows
    if (g?.skip && GATE_ALLOWED_WHILE_OPEN.has(tool) && g.skip.step === "entered") this.track(this.lookForAnotherPage());
    if (g?.skip && !GATE_ALLOWED_WHILE_OPEN.has(tool)) {
      const skipped = g.skip.url ?? g.skip.from ?? "this page";
      const refuse = (why: string) => {
        this.o.say(`refused ${tool}: ${skipped} is skipped`);
        return this.o.toPilot(
          reply(id, `Refused: the human check on ${skipped} timed out, so that page is skipped and ${tool} is off on it: ${why}. To go on elsewhere: key "ctrl+l", type a different address, key "enter". Or finish, and say in your report that the human check timed out there.`, true),
        );
      };
      if (this.skipCalls.size) return refuse("the last step on the way out hasn't been answered yet: take a screenshot, then go on");
      const step = skipStep(g.skip, tool, args);
      if (g.skip.step === "entered") this.track(this.lookForAnotherPage());
      if (!step.ok) return refuse(step.why);
      this.skipCalls.set(id, { epoch: g.skip.epoch, from: g.skip.step, next: step.next });
    }
    // the screenshot counts as having looked only once it comes back with a picture (fromTools)
    if (open && tool === "screenshot") this.shots.set(id, g!.epoch);
    if (tool === "wait" && typeof args.seconds === "number" && args.seconds > WAIT_CAP_S) {
      return this.o.toTools(JSON.stringify({ ...m, params: { ...params, arguments: { ...args, seconds: WAIT_CAP_S } } }));
    }
    this.o.toTools(line);
  }

  fromTools(line: string) {
    try {
      const m = JSON.parse(line) as Json;
      const step = m.id !== undefined ? this.skipCalls.get(m.id as Id) : undefined;
      if (step) {
        this.skipCalls.delete(m.id as Id);
        const result = m.result as { isError?: unknown } | undefined;
        if (!m.error && result && result.isError !== true) {
          // it worked: the skip moves on, if it is still the one, at the step, this was allowed under
          try {
            updateGate(this.o.dir, this.o.session, (s) => (s?.skip && s.skip.epoch === step.epoch && s.skip.step === step.from ? { ...s, skip: { ...step.next, ...(s.skip.from ? { from: s.skip.from } : {}) } } : s));
          } catch (e) {
            this.o.say(`couldn't move the skip on: ${(e as Error).message}`);
          }
          if (step.from === "start" && step.next.step === "focused") this.track(this.noteFrom(step.epoch));
          if (step.next.step === "entered") this.track(this.lookForAnotherPage());
        } else this.o.say(`a step on the way out of the skipped page failed, so the skip stays at ${step.from}`);
      }
      if (m.id !== undefined && this.shots.has(m.id as Id)) {
        const epoch = this.shots.get(m.id as Id)!;
        this.shots.delete(m.id as Id);
        const result = m.result as { isError?: unknown; content?: Array<{ type?: unknown; data?: unknown }> } | undefined;
        const picture = !m.error && result?.isError !== true && Array.isArray(result?.content) && result.content.some((c) => c?.type === "image" && typeof c.data === "string" && c.data.length > 0);
        if (picture) {
          try {
            updateGate(this.o.dir, this.o.session, (s) => (s?.state === "open" && s.epoch === epoch && !s.looked ? { ...s, looked: true } : s));
          } catch (e) {
            this.o.say(`couldn't note the screenshot: ${(e as Error).message}`);
          }
        }
      }
      if (m.id !== undefined && this.lists.has(m.id as Id)) {
        this.lists.delete(m.id as Id);
        const result = m.result as { tools?: Json[] } | undefined;
        if (Array.isArray(result?.tools) && !result.tools.some((t) => t.name === HUMAN_CHECK_TOOL.name)) {
          return this.o.toPilot(JSON.stringify({ ...m, result: { ...result, tools: [...result.tools, HUMAN_CHECK_TOOL] } }));
        }
      }
    } catch { /* not ours to read: it goes on as it came */ }
    this.o.toPilot(line);
  }

  /** The pilot's handover, and its wait, in code. Says what to do next. */
  async humanCheck(args: Json): Promise<string> {
    const action = args.action;
    const now = this.o.now();
    let g = this.gate();
    if (action === "cleared") {
      if (g?.state !== "open") return "No human check is open. Carry on with the goal.";
      if (!g.looked) return "The check is still open: take a screenshot first. Call human_check with \"cleared\" only if that screenshot shows the challenge gone, and \"wait\" if not.";
      closeGate(this.o.dir, this.o.session, { how: "cleared", by: "pilot", now, epoch: g.epoch });
      this.o.say(`human check ${g.epoch} cleared by the pilot`);
      return "HUMAN CHECK CLEARED. Your tools work again: carry on with the goal.";
    }
    if (action === "needed") {
      const was = g;
      g = openGate(this.o.dir, this.o.session, { url: args.url, text: args.what, by: "pilot", now, timeoutMs: this.o.timeoutMs });
      if (g && (was?.state !== "open" || was.epoch !== g.epoch)) this.o.say(`human check ${g.epoch} opened by the pilot`);
    } else if (action !== "wait") {
      return "action must be needed, wait or cleared";
    }
    if (g?.state !== "open") return this.closedWords(g, undefined);
    const epoch = g.epoch;
    const until = Math.min(now + this.o.holdMs, g.deadline);
    for (;;) {
      await new Promise((r) => setTimeout(r, this.o.pollMs));
      const t = this.o.now();
      const cur = this.gate();
      if (cur?.state !== "open" || cur.epoch !== epoch) return this.closedWords(cur, epoch);
      if (t >= until) return `HUMAN CHECK STILL OPEN: the operator has been told and hasn't finished it yet (${clock(cur.deadline - t)} left). Your input tools stay refused. Take a screenshot if you like, then call human_check with action "wait" again; if the screenshot shows the challenge gone, call it with "cleared".`;
    }
  }

  private closedWords(g: GateState | undefined, epoch: number | undefined): string {
    if (g && epoch !== undefined && g.epoch !== epoch && g.state === "open") return "That check was replaced by a newer one, which is open. Call human_check with action \"wait\".";
    if (g?.how === "timeout") return `HUMAN CHECK TIMED OUT: nobody did it within ${HUMAN_CHECK_MINUTES} minutes, so ${g.url ?? "that page"} is skipped. Nothing that acts on it will work: the only way on is to another address (key "ctrl+l", type it, key "enter"). Skip anything that needs that page, and say in your report that the human check timed out there.`;
    if (g?.how === "ended") return "The human check was closed by Headquarters. Take a screenshot and carry on with the goal if you can.";
    if (g?.closedBy === "operator") return "HUMAN CHECK CLEARED: the operator has done it. Your tools work again: take a screenshot and carry on with the goal.";
    return "HUMAN CHECK CLEARED. Your tools work again: take a screenshot and carry on with the goal.";
  }
}

// ── the command line: proxy, claude and prepare ──

function flag(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(key);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function rest(argv: string[]): string[] {
  const i = argv.indexOf("--");
  return i >= 0 ? argv.slice(i + 1) : [];
}

const numberEnv = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

/** `proxy --dir D --session S -- <tool server command...>`: the pilot's MCP server, as claude sees it. */
function proxyMain(argv: string[]) {
  const dir = flag(argv, "--dir"), session = flag(argv, "--session"), cmd = rest(argv);
  if (!dir || !session || !name(session) || !cmd.length) {
    process.stderr.write("pilot-gate proxy: needs --dir, --session and -- <command>\n");
    process.exit(2);
  }
  const say = (l: string) => process.stderr.write(`[pilot-gate] ${l}\n`);
  try {
    markProxy(dir, session, Date.now());
  } catch (e) {
    say(`couldn't say the gate is up: ${(e as Error).message}`);
  }
  const child = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  const gate = new PilotToolGate({
    dir,
    session,
    timeoutMs: numberEnv(process.env.HQ_PILOT_GATE_TIMEOUT_MS),
    holdMs: numberEnv(process.env.HQ_PILOT_GATE_HOLD_MS),
    pollMs: numberEnv(process.env.HQ_PILOT_GATE_POLL_MS),
    // the browser's own word on which page shows, through the session's censor daemon
    page: () => censorPage(path.join(process.env.HQ_CENSOR_DIR || path.join(os.homedir(), ".hq-censor"), `${name(session)}.sock`)),
    toTools: (l) => child.stdin.write(l + "\n"),
    toPilot: (l) => process.stdout.write(l + "\n"),
    say,
  });
  child.stdin.on("error", () => {});
  readline.createInterface({ input: process.stdin }).on("line", (l) => gate.fromPilot(l)).on("close", () => child.stdin.end());
  readline.createInterface({ input: child.stdout }).on("line", (l) => gate.fromTools(l));
  child.on("exit", (code, signal) => {
    void Promise.allSettled([...gate.pending]).then(() => process.exit(code ?? (signal ? 1 : 0)));
  });
  child.on("error", (e) => {
    say(`the tool server didn't start: ${e.message}`);
    process.exit(1);
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
}

/** The MCP config, with the desktop server reached only through the proxy. Throws if there's no desktop server to gate. */
export function gatedMcpConfig(config: unknown, o: { node: string; script: string; dir: string; session: string; env?: Record<string, string> }): Json {
  const c = config as { mcpServers?: Record<string, Json> };
  const desktop = c?.mcpServers?.desktop;
  if (!desktop || typeof desktop.command !== "string") throw new Error("the pilot's MCP config has no desktop server to gate");
  const args = Array.isArray(desktop.args) ? desktop.args.map(String) : [];
  if (desktop.command === o.node && args[0] === o.script && args[1] === "proxy") return c as Json;
  return {
    ...c,
    mcpServers: {
      ...c.mcpServers,
      desktop: { ...desktop, command: o.node, args: [o.script, "proxy", "--dir", o.dir, "--session", o.session, "--", desktop.command, ...args], env: { ...((desktop.env as Record<string, string>) ?? {}), ...(o.env ?? {}) } },
    },
  };
}

/** `claude --dir D --session S --real <claude> -- <claude's arguments>`: what the runner starts as claude. */
function claudeMain(argv: string[]) {
  const dir = flag(argv, "--dir"), session = flag(argv, "--session"), real = flag(argv, "--real"), args = rest(argv);
  const fail = (why: string): never => {
    process.stderr.write(`pilot-gate: ${why}; the pilot doesn't start without its gate\n`);
    process.exit(1);
  };
  if (!dir || !session || !name(session) || !real) return fail("needs --dir, --session and --real");
  const at = args.indexOf("--mcp-config");
  if (at < 0 || at + 1 >= args.length) return fail("claude was started without --mcp-config");
  const given = args[at + 1];
  let config: unknown;
  try {
    config = JSON.parse(fs.existsSync(given) ? fs.readFileSync(given, "utf8") : given);
  } catch (e) {
    return fail(`the MCP config couldn't be read: ${(e as Error).message}`);
  }
  const env: Record<string, string> = {};
  for (const k of ["HQ_PILOT_GATE_TIMEOUT_MS", "HQ_PILOT_GATE_HOLD_MS", "HQ_PILOT_GATE_POLL_MS"]) if (process.env[k]) env[k] = process.env[k]!;
  // where the proxy asks the censor daemon which page shows, whatever environment the runner gives the tool server
  env.HQ_CENSOR_DIR = process.env.HQ_CENSOR_DIR || path.join(os.homedir(), ".hq-censor");
  let gated: Json;
  try {
    gated = gatedMcpConfig(config, { node: process.execPath, script: fileURLToPath(import.meta.url), dir, session: name(session)!, env });
  } catch (e) {
    return fail((e as Error).message);
  }
  const file = path.join(dir, `.${name(session)}.mcp-${process.pid}.json`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(gated), { mode: 0o600 });
  const next = [...args];
  next[at + 1] = file;
  const child = spawn(real, next, { stdio: "inherit" });
  const cleanup = () => fs.rmSync(file, { force: true });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  child.on("error", (e) => {
    cleanup();
    fail(`the real claude didn't start: ${e.message}`);
  });
  child.on("exit", (code, signal) => {
    cleanup();
    if (signal) {
      // end the way it ended, so the runner sees what it would have seen: our own handler mustn't catch it again
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else process.exit(code ?? 1);
  });
}

/** The real claude on this PATH, leaving out the folder ours lives in. */
export function findClaude(pathVar: string, skip: string): string | undefined {
  for (const d of pathVar.split(":")) {
    if (!d || path.resolve(d) === path.resolve(skip)) continue;
    const f = path.join(d, "claude");
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch { /* not here */ }
  }
  return undefined;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `prepare --session S --goal F --log-dir D --run-dir R`: the rules go at the top of the goal (once), any check a last run left open is
 * closed, and a folder with our claude in it is made. Prints that folder, for the launcher to put first on PATH.
 */
export function prepare(o: { session: string; goal: string; logDir: string; runDir: string; pathVar: string; node: string; script: string; now: number }): string {
  const s = name(o.session);
  if (!s) throw new Error("not a session name");
  const goal = fs.readFileSync(o.goal, "utf8");
  // once, on top: a goal that was added to (lunch.sh's --resume puts a correction first) has its old copy taken out
  const rest = goal.split(PILOT_HUMAN_CHECK_RULES).join("");
  if (!goal.startsWith(PILOT_HUMAN_CHECK_RULES) || rest.length !== goal.length - PILOT_HUMAN_CHECK_RULES.length) fs.writeFileSync(o.goal, PILOT_HUMAN_CHECK_RULES + rest, { mode: 0o600 });
  closeGate(o.logDir, s, { how: "ended", by: "hq", now: o.now });
  // a page the last run skipped is that run's business
  updateGate(o.logDir, s, (g) => {
    if (!g?.skip) return g;
    const { skip: _gone, ...rest } = g;
    return rest;
  });
  const bin = path.join(o.runDir, `${s}-gate-bin`);
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const real = findClaude(o.pathVar, bin);
  if (!real) throw new Error("no claude on PATH");
  const wrapper = `#!/bin/sh\n# the pilot's claude, with its desktop tools behind the human-check gate (apps/hq/src/pilot-gate.ts)\nexec ${shq(o.node)} ${shq(o.script)} claude --dir ${shq(o.logDir)} --session ${shq(s)} --real ${shq(real)} -- "$@"\n`;
  const file = path.join(bin, "claude");
  fs.writeFileSync(`${file}.tmp`, wrapper, { mode: 0o700 });
  fs.renameSync(`${file}.tmp`, file);
  return bin;
}

function prepareMain(argv: string[]) {
  const session = flag(argv, "--session"), goal = flag(argv, "--goal"), logDir = flag(argv, "--log-dir"), runDir = flag(argv, "--run-dir");
  if (!session || !goal || !logDir || !runDir) {
    process.stderr.write("pilot-gate prepare: needs --session, --goal, --log-dir and --run-dir\n");
    process.exit(2);
  }
  try {
    process.stdout.write(prepare({ session, goal, logDir, runDir, pathVar: process.env.PATH ?? "", node: process.execPath, script: fileURLToPath(import.meta.url), now: Date.now() }) + "\n");
  } catch (e) {
    process.stderr.write(`pilot-gate prepare: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

/**
 * The runner has gone (pilot-launch.sh watches for it): its check, if one is open, ends, and the operator's control token is revoked
 * with it, at once rather than at HQ's next look.
 */
export function runnerEnded(dir: string, session: string, now: number) {
  const s = name(session);
  if (!s) throw new Error("not a session name");
  closeGate(dir, s, { how: "ended", by: "hq", now });
  writeControlToken(controlFile(dir, s), undefined);
}

function endedMain(argv: string[]) {
  const dir = flag(argv, "--dir"), session = flag(argv, "--session");
  if (!dir || !session) {
    process.stderr.write("pilot-gate ended: needs --dir and --session\n");
    process.exit(2);
  }
  try {
    runnerEnded(dir, session, Date.now());
  } catch (e) {
    process.stderr.write(`pilot-gate ended: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, ...argv] = process.argv.slice(2);
  if (verb === "proxy") proxyMain(argv);
  else if (verb === "claude") claudeMain(argv);
  else if (verb === "prepare") prepareMain(argv);
  else if (verb === "ended") endedMain(argv);
  else {
    process.stderr.write("pilot-gate: proxy | claude | prepare | ended\n");
    process.exit(2);
  }
}
