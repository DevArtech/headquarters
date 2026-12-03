import os from "node:os";
import { UsageReading, UsageService, scrubUsageText, type UsageReport } from "@hq/protocol";
import { consumeResetCredit, findCodex, underTest, type ResetResult } from "./app-server.js";
import { consumeClaudeReset, freshClaudeResets } from "./claude-resets.js";
import { parseClaudeRateLimit } from "./parse.js";
import { PROBES, ProbeProblem, claudeIdentity, localPost, windowsSide, type ProbeDeps } from "./probes.js";

/** Between surveys, and how much later one may start: network and local-server probes stay well under one every 5 minutes. */
const EVERY_MS = 10 * 60_000;
const JITTER_MS = 2 * 60_000;
const FIRST_MS = 20_000;
/** No probe may take longer than this. It is abandoned; a late answer is ignored. */
const PROBE_LIMIT_MS = 60_000;
/** A Claude run reports its limits at every turn: the same figures again aren't worth a message for this long. */
const SAME_FIGURES_MS = 60_000;

type Report = Omit<UsageReport, "type">;

/**
 * Under the test suite a probe sees only $HOME: no processes, no Windows side and no claude CLI, which
 * would all be the real machine's. A throwaway boot-check HQ and OUTPOST_USAGE=0 don't survey at all.
 */
const isolated = underTest;
const surveysOff = () => process.env.HQ_BOOT_CHECK === "1" || process.env.OUTPOST_USAGE === "0";

async function probeDeps(): Promise<ProbeDeps> {
  const off = isolated();
  const windows = off ? { homes: [] } : await windowsSide();
  return {
    home: os.homedir(),
    now: () => Date.now(),
    windowsHomes: windows.homes,
    ...(windows.powershell ? { powershell: windows.powershell } : {}),
    platform: process.platform,
    processes: !off,
    claudeCli: !off,
    codexBin: off ? null : await findCodex(),
    localPost,
  };
}

/** HQ asks right after burning a reset: this account's reading, read now. For Claude that is the count alone, with no figures to disturb. */
export async function resetsReading(service: UsageService, account: string): Promise<{ reading?: UsageReading }> {
  if (service === "claude") {
    const id = await claudeIdentity(os.homedir());
    if (id?.account !== account) return {};
    const resets = await freshClaudeResets({ home: os.homedir() });
    const ok = UsageReading.safeParse({ service, account, source: "claude reset read", readAt: Date.now(), windows: [], ...(resets ? { resets } : {}) });
    return ok.success && resets ? { reading: ok.data } : {};
  }
  if (service !== "codex") return {};
  const found = (await bounded(PROBES.codex(await probeDeps()), PROBE_LIMIT_MS)).filter((r) => r.account === account);
  const ok = UsageReading.safeParse(found.find((r) => r.resets) ?? found[0]);
  return ok.success ? { reading: ok.data } : {};
}

/** Burn one reset, as HQ's operator-only route asks (apps/hq/src/usage-resets.ts). Codex and Claude have them. */
export async function burnReset(service: UsageService, account: string, idempotencyKey: string): Promise<ResetResult> {
  if (service === "claude") return consumeClaudeReset({ home: os.homedir(), account, idempotencyKey });
  if (service !== "codex") return { outcome: "failed", reason: "this service has no resets" };
  return consumeResetCredit({ home: os.homedir(), bin: await findCodex(), account, idempotencyKey });
}

function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new ProbeProblem("timed out")), ms)))]).finally(() => clearTimeout(timer));
}

/** Run every probe once. Never rejects: whatever fails is a short reason, with nothing from the failure itself but ProbeProblem's own words. */
export async function survey(deps?: ProbeDeps, limitMs = PROBE_LIMIT_MS): Promise<Report> {
  const d = deps ?? (await probeDeps());
  const readings: unknown[] = [];
  const scanned: UsageService[] = [];
  const problems: Array<{ service: UsageService; reason: string }> = [];
  await Promise.all(
    UsageService.options.map(async (service) => {
      try {
        const found = await bounded(PROBES[service](d), limitMs);
        // nothing but the protocol's fields leaves here, and each is checked
        for (const r of found) {
          const ok = UsageReading.safeParse({ ...r, ...(r.reason ? { reason: scrubUsageText(r.reason) } : {}) });
          if (ok.success) readings.push(ok.data);
        }
        scanned.push(service);
      } catch (e) {
        problems.push({ service, reason: e instanceof ProbeProblem ? scrubUsageText(e.message) : "probe failed" });
      }
    }),
  );
  return { readings, scanned, problems };
}

// ───────── readings from Claude runs ─────────

type Listener = (r: UsageReading) => void;
const listeners = new Set<Listener>();
/** Be told of each reading taken from a Claude run in this process: a task's harness, or G.A.R.T.H.'s brain. */
export function onClaudeReading(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

let identity: { value: Awaited<ReturnType<typeof claudeIdentity>>; at: number } | undefined;
let lastFigures: { text: string; at: number } | undefined;

/** A line of `claude -p`'s stream that is a rate_limit_event. Can't throw, and costs nothing unless someone is listening. */
export function noteClaudeRateLimit(event: unknown): void {
  try {
    const windows = parseClaudeRateLimit(event);
    if (!windows || !listeners.size) return;
    const now = Date.now();
    const text = JSON.stringify(windows);
    if (lastFigures?.text === text && now - lastFigures.at < SAME_FIGURES_MS) return;
    lastFigures = { text, at: now };
    void (async () => {
      if (!identity || now - identity.at > 5 * 60_000) identity = { value: await claudeIdentity(os.homedir()), at: now };
      if (!identity.value) return; // an API key or a signed-out machine has no subscription to show
      const r = UsageReading.safeParse({ service: "claude", account: identity.value.account, ...(identity.value.plan ? { plan: identity.value.plan } : {}), source: "claude run", readAt: now, windows });
      if (r.success) for (const fn of listeners) fn(r.data);
    })().catch(() => {});
  } catch {
    // an unexpected shape is simply no reading
  }
}

// ───────── the outpost's reporter ─────────

/** Survey now and then, and pass on what Claude runs report. send() is the socket's: it drops the message if HQ isn't there. */
export function startUsage(send: (report: Report) => void): { connected(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = false;
  let last: Report | undefined; // what HQ gets again after reconnecting: older readings can't replace newer ones there
  const fromRuns = onClaudeReading((r) => {
    // beside the survey's reading, not instead of it: that one has windows a run doesn't report, and HQ keeps the newest of each
    last = last ? { ...last, readings: [...last.readings.filter((x) => !((x as UsageReading).service === "claude" && (x as UsageReading).source === r.source)), r] } : { readings: [r] };
    send({ readings: [r] });
  });
  const round = async () => {
    if (stopped || running) return;
    running = true;
    try {
      last = await survey();
      send(last);
    } catch (e) {
      console.warn("[usage] survey failed:", (e as Error).name);
    } finally {
      running = false;
    }
  };
  const every = Number(process.env.OUTPOST_USAGE_EVERY_MS) || EVERY_MS;
  const schedule = (ms: number) => {
    timer = setTimeout(() => void round().finally(() => !stopped && schedule(every + Math.random() * (process.env.OUTPOST_USAGE_EVERY_MS ? 0 : JITTER_MS))), ms);
    timer.unref();
  };
  if (!surveysOff()) schedule(Number(process.env.OUTPOST_USAGE_FIRST_MS ?? FIRST_MS));
  return {
    connected: () => last && send(last) as void,
    stop() {
      stopped = true;
      clearTimeout(timer);
      fromRuns();
    },
  };
}
