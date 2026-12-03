import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { ResetOutcome } from "@hq/protocol";
import { cleanEnv, which } from "../harness/proc.js";
import { accountHash, parseCodexAuth, parseCodexRateLimitsRead, parseResetOutcome, type CodexAppServerReading } from "./parse.js";

/**
 * Codex's app-server, the one way to learn about reset credits and to burn one: newline-delimited JSON-RPC over stdio.
 * Experimental, so every field is optional and failure is soft. Nothing from it is logged, and the reasons here are
 * written by hand. Each use starts a child and always ends it.
 */
const STEP_MS = 10_000;
const CONSUME_MS = 30_000;
const KILL_AFTER_MS = 2_000;
const MAX_LINE = 4_000_000;
/** JSON-RPC's own "this never ran": no such method, a bad request, bad params. Any other error may have happened after the work. */
const NEVER_RAN = new Set([-32600, -32601, -32602]);

const READ = "account/rateLimits/read";
const CONSUME = "account/rateLimitResetCredit/consume";

/** The test suite, in any process: node's runner sets NODE_TEST_CONTEXT in test files, and a sandbox sets HQ_NO_DOTENV. */
export const underTest = () => process.env.HQ_NO_DOTENV === "1" || process.env.NODE_TEST_CONTEXT !== undefined;

/** The real codex, found by name. Under test there is none, whatever is on PATH: a test must pass in its own fake. */
export async function findCodex(): Promise<string | null> {
  return underTest() ? null : which("codex");
}

/** A second line of defence behind findCodex: under test only a program in the temp folder ever runs. */
function refuseRealBinary(bin: string) {
  if (underTest() && !path.resolve(bin).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("under test, only a fake app-server may run");
}

class RpcError extends Error {
  constructor(readonly code: number | undefined) {
    super("app-server error");
  }
}

type Call = (method: string, params: unknown, ms: number) => Promise<unknown>;

/** Start an app-server, introduce ourselves, do the work, end the child. Rejects on an error, a timeout or the child going away. */
async function withAppServer<T>(bin: string, work: (call: Call) => Promise<T>): Promise<T> {
  refuseRealBinary(bin);
  // its own process group: `codex` can be a launcher with the real server under it
  const child = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], cwd: os.tmpdir(), env: cleanEnv(), windowsHide: true, detached: process.platform !== "win32" });
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let gone: Error | undefined;
  const fail = (e: Error) => {
    gone ??= e;
    for (const w of waiting.values()) w.reject(gone);
    waiting.clear();
  };
  child.on("error", () => fail(new Error("couldn't start")));
  child.on("exit", () => fail(new Error("ended early")));
  child.stdin.on("error", () => fail(new Error("ended early")));
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.length > MAX_LINE) return;
    let m: { id?: unknown; method?: unknown; result?: unknown; error?: { code?: unknown } } | null;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    // its own notifications and requests aren't answers
    if (!m || typeof m.id !== "number" || m.method !== undefined) return;
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error !== undefined) w.reject(new RpcError(typeof m.error?.code === "number" ? m.error.code : undefined));
    else w.resolve(m.result);
  });

  let next = 1;
  const write = (message: unknown) => {
    if (!gone) child.stdin.write(JSON.stringify(message) + "\n");
  };
  const call: Call = (method, params, ms) =>
    new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      const id = next++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error("timed out"));
      }, ms);
      const settle = <V,>(fn: (v: V) => void) => (v: V) => {
        clearTimeout(timer);
        fn(v);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      write({ id, method, params });
    });

  try {
    await call("initialize", { clientInfo: { name: "hq-usage", title: "Headquarters usage", version: "1" }, capabilities: { experimentalApi: true } }, STEP_MS);
    write({ method: "initialized" });
    return await work(call);
  } finally {
    lines.close();
    const signal = (s: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, s);
        else child.kill(s);
      } catch {
        // already gone
      }
    };
    child.stdin.destroy();
    signal("SIGTERM");
    if (child.exitCode === null && child.signalCode === null) {
      const killer = setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS);
      killer.unref();
      child.once("exit", () => clearTimeout(killer));
    }
    child.unref();
  }
}

/** What the app-server says about limits and resets now. Null if it can't say; never throws. */
export async function readAppServer(bin: string): Promise<CodexAppServerReading | null> {
  try {
    return parseCodexRateLimitsRead(await withAppServer(bin, (call) => call(READ, {}, STEP_MS)));
  } catch {
    return null;
  }
}

export interface ResetResult {
  outcome: ResetOutcome;
  reason?: string;
}

interface ConsumeOptions {
  home: string;
  bin: string | null;
  account: string;
  idempotencyKey: string;
  consumeMs?: number;
}

/**
 * Burn one reset, once. Before anything is sent it checks that the account named is the one signed in here, by auth.json
 * and by the app-server's own word, so a sign-in that changed since the last reading can't spend another account's
 * credit. Until the consume request is written the result is a plain failed; from then on, anything but an answer
 * is unknown. Never throws.
 */
async function consumeNow(opts: ConsumeOptions): Promise<ResetResult> {
  const auth = await fs.readFile(path.join(opts.home, ".codex", "auth.json"), "utf8").then((t) => JSON.parse(t) as unknown, () => null);
  const signedIn = parseCodexAuth(auth).account;
  if (!signedIn || accountHash("codex", signedIn) !== opts.account) return { outcome: "failed", reason: "that account isn't the one signed in on this device" };
  if (!opts.bin) return { outcome: "failed", reason: "no codex program on this device" };
  let sent = false;
  try {
    return await withAppServer(opts.bin, async (call) => {
      const now = parseCodexRateLimitsRead(await call(READ, {}, STEP_MS));
      if (now?.accountId && accountHash("codex", now.accountId) !== opts.account) return { outcome: "failed", reason: "Codex answered for a different account" };
      sent = true;
      const outcome = parseResetOutcome(await call(CONSUME, { idempotencyKey: opts.idempotencyKey }, opts.consumeMs ?? CONSUME_MS));
      return outcome ? { outcome } : { outcome: "unknown", reason: "Codex gave an answer this doesn't recognise" };
    });
  } catch (e) {
    if (!sent) return { outcome: "failed", reason: "couldn't talk to Codex" };
    if (e instanceof RpcError) return e.code !== undefined && NEVER_RAN.has(e.code) ? { outcome: "failed", reason: "Codex refused the request" } : { outcome: "unknown", reason: "Codex answered with an error" };
    return { outcome: "unknown", reason: (e as Error).message === "timed out" ? "Codex didn't answer in time" : "Codex went away before answering" };
  }
}

const running = new Map<string, Promise<ResetResult>>();
const answered = new Map<string, ResetResult>();
let line: Promise<unknown> = Promise.resolve();

/**
 * One at a time. A repeat of a key that is running joins it, and a repeat of one the backend has answered gets that
 * answer again without a second request: HQ may ask again after a socket drop, not knowing this already ran.
 */
export function oneAtATime(key: string, work: () => Promise<ResetResult>): Promise<ResetResult> {
  const known = answered.get(key);
  if (known) return Promise.resolve(known);
  const joined = running.get(key);
  if (joined) return joined;
  const p = line
    .then(work)
    .then((r) => {
      if (r.outcome !== "unknown" && r.outcome !== "failed") {
        answered.set(key, r);
        if (answered.size > 50) answered.delete(answered.keys().next().value!);
      }
      return r;
    })
    .finally(() => running.delete(key));
  running.set(key, p);
  line = p;
  return p;
}

export function consumeResetCredit(opts: ConsumeOptions): Promise<ResetResult> {
  return oneAtATime(opts.idempotencyKey, () => consumeNow(opts));
}
