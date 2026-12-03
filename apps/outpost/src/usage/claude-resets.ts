import fs from "node:fs/promises";
import path from "node:path";
import type { UsageResets } from "@hq/protocol";
import { oneAtATime, underTest, type ResetResult } from "./app-server.js";
import { accountHash, parseClaudeBurnResult, parseClaudeResetCredits, type ClaudeResetRead } from "./parse.js";

/**
 * Claude's reset credits, through an undocumented route that may break. The operator approved reading Claude Code's
 * stored access token for this alone. The token is read for each request, sent only to REAL_BASE over TLS, and never
 * returned, logged or written; the credentials file is never changed, so an expired token is left for Claude Code to
 * renew. Grant ids and the organisation stay on this device too. Reasons here are written by hand, never copied from an
 * error or a response. A Mac keeps the token in its Keychain, which isn't read.
 */
const REAL_BASE = "https://api.anthropic.com";
const USAGE_PATH = "/api/oauth/usage?cedar_ember=1&skip_spend=1";
const BETA = "oauth-2025-04-20";
/** Who is asking, plainly. Not Claude Code's own label. */
export const USER_AGENT = "headquarters-usage/1";
const READ_MS = 10_000;
const BURN_MS = 25_000;
/** Surveys come about every 10 to 12 minutes: this stops anything extra, and a failed read waits like any other. */
const READ_GAP_MS = 9 * 60_000;
const RATE_LIMIT_HOLD_MS = 10 * 60_000;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ATTEMPTS_FILE = ".hq-claude-reset-attempts.json";
const MAX_ATTEMPTS = 50;

const MAC_REASON = "reset count isn't read on a Mac, as its sign-in is in the Keychain";
const SIGNED_OUT = "Claude's sign-in was refused; Claude Code renews it on its next run";
const LIMITED = "Anthropic is rate limiting this route. Nothing was spent; try again later.";

/**
 * Where requests go. Outside the test suite that is only ever the real host, whatever was passed in. Under test it is
 * only ever a fake on loopback, and with none passed in nothing is sent at all.
 */
export function claudeResetsBase(injected?: string): string | null {
  if (!underTest()) return REAL_BASE;
  if (!injected) return null;
  try {
    const u = new URL(injected);
    return u.protocol === "http:" && u.hostname === "127.0.0.1" ? u.origin : null;
  } catch {
    return null;
  }
}

export interface ClaudeResetsOptions {
  home: string;
  now?: () => number;
  platform?: NodeJS.Platform;
  baseUrl?: string;
  readMs?: number;
  burnMs?: number;
}

/** Only claudeAiOauth.accessToken. A JSON error can quote the file, so nothing of it is kept. */
async function readAccessToken(home: string): Promise<string | null> {
  try {
    const token = (JSON.parse(await fs.readFile(path.join(home, ".claude/.credentials.json"), "utf8")) as { claudeAiOauth?: { accessToken?: unknown } } | null)?.claudeAiOauth?.accessToken;
    return typeof token === "string" && /^[\x21-\x7e]{1,8192}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

const headers = (token: string) => ({ authorization: `Bearer ${token}`, "anthropic-beta": BETA, "user-agent": USER_AGENT, accept: "application/json" });

/** One device's pacing of the route. */
const gates = new Map<string, { readAt: number; holdUntil: number }>();
const gate = (home: string) => {
  let g = gates.get(home);
  if (!g) gates.set(home, (g = { readAt: -Infinity, holdUntil: -Infinity }));
  return g;
};

type Read = { status: "ok"; read?: ClaudeResetRead } | { status: "signedOut" | "limited" | "error" };

/** One request to the usage route, recorded for pacing whatever comes of it. Never throws, never retries, and follows no redirect with the token. */
async function readRoute(base: string, token: string, opts: ClaudeResetsOptions, now: number): Promise<Read> {
  const g = gate(opts.home);
  g.readAt = now;
  try {
    const res = await fetch(base + USAGE_PATH, { headers: headers(token), redirect: "error", signal: AbortSignal.timeout(opts.readMs ?? READ_MS) });
    if (res.status === 401 || res.status === 403) return { status: "signedOut" };
    if (res.status === 429) {
      g.holdUntil = now + RATE_LIMIT_HOLD_MS;
      return { status: "limited" };
    }
    if (!res.ok) return { status: "error" };
    const read = parseClaudeResetCredits(await res.json(), now);
    return { status: "ok", ...(read ? { read } : {}) };
  } catch {
    return { status: "error" };
  }
}

const unavailable: Record<Exclude<Read["status"], "ok">, string> = {
  signedOut: `reset count unavailable: ${SIGNED_OUT}`,
  limited: "reset count unavailable: rate limited, so it waits for a later survey",
  error: "reset count unavailable: couldn't ask Anthropic, so it waits for the next survey",
};

/**
 * For a survey: the count, or why there is none. Never throws, and has nothing to do with the usage figures, which come
 * from elsewhere. Too soon after the last request it sends nothing and says nothing, and HQ keeps the count it has.
 */
export async function surveyClaudeResets(opts: ClaudeResetsOptions): Promise<{ resets?: UsageResets; reason?: string }> {
  if ((opts.platform ?? process.platform) === "darwin") return { reason: MAC_REASON };
  const base = claudeResetsBase(opts.baseUrl);
  if (!base) return {};
  const now = (opts.now ?? Date.now)();
  const g = gate(opts.home);
  if (now - g.readAt < READ_GAP_MS || now < g.holdUntil) return {};
  const token = await readAccessToken(opts.home);
  if (!token) return {}; // an API key or a signed-out machine has no subscription to ask about
  const r = await readRoute(base, token, opts, now);
  if (r.status !== "ok") return { reason: unavailable[r.status] };
  return r.read ? { resets: r.read.resets } : {};
}

/** Right after a burn, for HQ to show the new count: only a rate limit holds this back. Grant ids don't come out of here either. */
export async function freshClaudeResets(opts: ClaudeResetsOptions): Promise<UsageResets | undefined> {
  if ((opts.platform ?? process.platform) === "darwin") return undefined;
  const base = claudeResetsBase(opts.baseUrl);
  const now = (opts.now ?? Date.now)();
  if (!base || now < gate(opts.home).holdUntil) return undefined;
  const token = await readAccessToken(opts.home);
  if (!token) return undefined;
  const r = await readRoute(base, token, opts, now);
  return r.status === "ok" ? r.read?.resets : undefined;
}

// ───────── burning one ─────────

type Attempts = Record<string, { grantId: string; at: number }>;

async function readAttempts(home: string): Promise<Attempts> {
  try {
    const saved = JSON.parse(await fs.readFile(path.join(home, ATTEMPTS_FILE), "utf8")) as unknown;
    return saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Attempts) : {};
  } catch {
    return {};
  }
}

async function writeAttempts(home: string, attempts: Attempts) {
  const kept = Object.entries(attempts).sort((a, b) => a[1].at - b[1].at).slice(-MAX_ATTEMPTS);
  const file = path.join(home, ATTEMPTS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 });
  await fs.rename(tmp, file);
}

interface BurnOptions extends ClaudeResetsOptions {
  account: string;
  idempotencyKey: string;
}

/**
 * Burn one reset, once. The account must be the one signed in here. A new attempt takes its grant from a fresh read, and
 * that grant is saved on this device before anything is sent, so a retry names the same grant as well as the same request
 * id, even after the first try spent it and a read would now offer the next. Until the POST goes out the result is a plain
 * failed; from then on, anything but a clear answer is unknown.
 */
async function burnNow(opts: BurnOptions): Promise<ResetResult> {
  if ((opts.platform ?? process.platform) === "darwin") return { outcome: "failed", reason: "resets aren't burned from a Mac, as its sign-in is in the Keychain" };
  const base = claudeResetsBase(opts.baseUrl);
  if (!base) return { outcome: "failed", reason: "no route to Anthropic here" };
  if (!REQUEST_ID.test(opts.idempotencyKey)) return { outcome: "failed", reason: "that key can't be sent" };
  const profile = (await fs.readFile(path.join(opts.home, ".claude.json"), "utf8").then((t) => JSON.parse(t) as unknown, () => null)) as { oauthAccount?: { accountUuid?: unknown; organizationUuid?: unknown } } | null;
  const uuid = profile?.oauthAccount?.accountUuid;
  const organization = profile?.oauthAccount?.organizationUuid;
  if (typeof uuid !== "string" || !uuid || accountHash("claude", uuid) !== opts.account) return { outcome: "failed", reason: "that account isn't the one signed in on this device" };
  if (typeof organization !== "string" || !organization) return { outcome: "failed", reason: "Claude's profile here names no organisation" };
  const token = await readAccessToken(opts.home);
  if (!token) return { outcome: "failed", reason: "no Claude sign-in that this can use on this device" };

  const now = (opts.now ?? Date.now)();
  const attempts = await readAttempts(opts.home);
  const remembered = attempts[opts.idempotencyKey]?.grantId;
  const retry = typeof remembered === "string" && /^[a-z0-9_-]{1,40}$/.test(remembered);
  let grantId = retry ? remembered : "";
  if (!retry) {
    if (now < gate(opts.home).holdUntil) return { outcome: "failed", reason: LIMITED };
    const r = await readRoute(base, token, opts, now);
    const noConfirm = "couldn't confirm a reset with Anthropic, so nothing was sent";
    if (r.status !== "ok") return { outcome: "failed", reason: r.status === "signedOut" ? SIGNED_OUT : r.status === "limited" ? LIMITED : noConfirm };
    if (!r.read) return { outcome: "failed", reason: noConfirm };
    if (r.read.resets.available < 1) return { outcome: "noCredit" };
    if (!r.read.grantId) return { outcome: "failed", reason: "the next reset in line has none left, so nothing was sent" };
    grantId = r.read.grantId;
    try {
      await writeAttempts(opts.home, { ...attempts, [opts.idempotencyKey]: { grantId, at: now } });
    } catch {
      return { outcome: "failed", reason: "couldn't save the attempt on this device, so nothing was sent" };
    }
  }

  const result = await post(base, organization, token, grantId, opts, now);
  // it never happened: a later try under this key is free to take a fresh grant. After an earlier try it proves nothing.
  if (result.outcome === "failed" && !retry) {
    const { [opts.idempotencyKey]: _gone, ...rest } = await readAttempts(opts.home);
    await writeAttempts(opts.home, rest).catch(() => {});
  }
  if (retry && result.outcome === "nothingToReset") return { ...result, reason: "An earlier try under this key may be why: check the count." };
  return result;
}

async function post(base: string, organization: string, token: string, grantId: string, opts: BurnOptions, now: number): Promise<ResetResult> {
  let res: Response;
  try {
    res = await fetch(`${base}/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`, {
      method: "POST",
      headers: { ...headers(token), "content-type": "application/json" },
      body: JSON.stringify({ program: "cedar_ember", grant_id: grantId, request_id: opts.idempotencyKey }),
      redirect: "error",
      signal: AbortSignal.timeout(opts.burnMs ?? BURN_MS),
    });
  } catch (e) {
    return { outcome: "unknown", reason: (e as Error).name === "TimeoutError" ? "Anthropic didn't answer in time" : "the connection failed before an answer came" };
  }
  if (res.status === 401 || res.status === 403) return { outcome: "failed", reason: SIGNED_OUT };
  if (res.status === 429) {
    gate(opts.home).holdUntil = now + RATE_LIMIT_HOLD_MS;
    return { outcome: "failed", reason: LIMITED };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    return { outcome: "unknown", reason: (e as Error).name === "TimeoutError" ? "Anthropic didn't finish answering in time" : "Anthropic gave an answer this doesn't recognise" };
  }
  switch (parseClaudeBurnResult(body)) {
    case "reset":
      return { outcome: "reset" };
    case "not_limited":
      return { outcome: "nothingToReset" };
    case "already_used":
      return { outcome: "alreadyRedeemed" };
    case "ineligible":
      return { outcome: "noCredit" };
    case "cooldown":
      return { outcome: "failed", reason: "Claude is cooling down between resets. Nothing was spent; try again later." };
    case "unavailable":
      return { outcome: "unknown", reason: "Anthropic couldn't confirm it" };
    default:
      return { outcome: "unknown", reason: "Anthropic gave an answer this doesn't recognise" };
  }
}

/** One at a time, and a repeat of a key joins it or gets its answer, as with Codex. Never throws. */
export function consumeClaudeReset(opts: BurnOptions): Promise<ResetResult> {
  return oneAtATime(opts.idempotencyKey, () => burnNow(opts).catch((): ResetResult => ({ outcome: "failed", reason: "something went wrong on this device before sending" })));
}
