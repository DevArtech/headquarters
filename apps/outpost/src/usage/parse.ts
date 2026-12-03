import crypto from "node:crypto";
import type { ResetOutcome, UsageResets, UsageService, UsageWindow } from "@hq/protocol";

/**
 * Parsers for what each service reports about its usage. None of these formats is documented, so every field is
 * optional and anything unexpected gives null, never a throw and never a zero. Only figures come out: an identity is
 * returned solely to be hashed by accountHash, on this device.
 */

/** What HQ sees of an account: the same identity gives the same hash on every device, so an account appears once. */
export function accountHash(service: UsageService, identity: string): string {
  return crypto.createHash("sha256").update(`hq-usage|${service}|${identity.trim().toLowerCase()}`).digest("hex");
}

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const num = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};
const percent = (v: number | undefined) => (v === undefined || v < 0 ? undefined : Math.min(100, Math.round(v * 10) / 10));
/** Seconds, milliseconds or an ISO string, to milliseconds. */
function when(v: unknown): number | undefined {
  const n = num(v);
  if (n !== undefined) return n <= 0 ? undefined : n < 1e11 ? n * 1000 : n;
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}
const cleanName = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[^\w .+()/-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 48);
  return s || undefined;
};

const WINDOW_LABEL: Record<string, string> = { five_hour: "5h", seven_day: "7d", seven_day_opus: "7d Opus", seven_day_sonnet: "7d Sonnet" };
const windowLabel = (id: string) => WINDOW_LABEL[id] ?? cleanName(id.replace(/_/g, " ")) ?? "window";

// ───────── Claude Code ─────────

/** A `rate_limit_event` from `claude -p --output-format stream-json`: its windows, shortest first, or null. */
export function parseClaudeRateLimit(event: unknown): UsageWindow[] | null {
  const info = record(record(event)?.rate_limit_info);
  const unified = record(info?.unifiedWindows);
  if (!unified) return null;
  const out: UsageWindow[] = [];
  for (const [id, raw] of Object.entries(unified)) {
    const w = record(raw);
    const utilization = num(w?.utilization);
    const safeId = cleanName(id);
    // a fraction: far past 1 would mean the format has changed, and then the figure can't be trusted
    if (!safeId || utilization === undefined || utilization < 0 || utilization > 1.5) continue;
    const resetsAt = when(w?.resetsAt);
    out.push({ id: safeId, label: windowLabel(safeId), usedPercent: percent(utilization * 100), ...(resetsAt ? { resetsAt } : {}) });
  }
  return out.length ? out : null;
}

/** The current UTC offset of a time zone at a moment, in ms; undefined if the zone is unknown. */
function zoneOffset(timeZone: string, at: number): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at);
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(at / 1000) * 1000;
  } catch {
    return undefined;
  }
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Nov 2, 1:20pm (America/Los_Angeles)", "11am (UTC)": the moment it next means, or undefined. */
export function parseClaudeReset(text: string, now: number): number | undefined {
  const m = /^(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?\s*$/i.exec(text.trim());
  if (!m) return undefined;
  const zone = m[6] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offsetNow = zoneOffset(zone, now);
  if (offsetNow === undefined) return undefined;
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(m[4] ?? 0);
  const local = new Date(now + offsetNow); // the zone's wall clock, in UTC fields
  const at = (y: number, mo: number, d: number) => {
    const guess = Date.UTC(y, mo, d, hour, minute);
    return guess - (zoneOffset(zone, guess - offsetNow) ?? offsetNow);
  };
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return undefined;
    const day = Number(m[2]);
    const thisYear = at(local.getUTCFullYear(), month, day);
    // no year in the text: a date well behind us is next year's
    return thisYear < now - 7 * 86_400_000 ? at(local.getUTCFullYear() + 1, month, day) : thisYear;
  }
  const today = at(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return today < now ? today + 86_400_000 : today;
}

/** The text of `claude -p /usage`: "Current session: 42% used · resets Nov 2, 1:20pm (…)". Its windows, or null. */
export function parseClaudeUsageText(text: unknown, now: number): UsageWindow[] | null {
  if (typeof text !== "string") return null;
  const out: UsageWindow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)\s*% used(?:\s*\S\s*resets\s+(.+?))?\s*$/i.exec(line);
    if (!m) continue;
    const model = !m[2] || /^all models$/i.test(m[2]) ? undefined : cleanName(m[2]);
    const session = m[1].toLowerCase() === "session";
    const id = session ? "five_hour" : model ? `seven_day_${model.toLowerCase().replace(/\W+/g, "_")}` : "seven_day";
    const resetsAt = m[4] ? parseClaudeReset(m[4], now) : undefined;
    out.push({ id, label: session ? "5h" : model ? `7d ${model}` : "7d", usedPercent: percent(Number(m[3])), ...(resetsAt ? { resetsAt } : {}) });
  }
  return out.length ? out : null;
}

/** "max" and "default_claude_max_5x" → "max 5x". The tier alone names the plan too: a Mac keeps the other in its Keychain. */
export function claudePlan(subscriptionType: unknown, rateLimitTier: unknown): string | undefined {
  const tierText = typeof rateLimitTier === "string" ? rateLimitTier : "";
  const name = cleanName(subscriptionType) ?? cleanName(/claude_([a-z]+)/.exec(tierText)?.[1]);
  const tier = /_(\d+x)$/.exec(tierText)?.[1];
  return name && tier ? `${name} ${tier}` : name;
}

/**
 * The result line of `claude -p /usage --output-format stream-json`: its text, and whether it demonstrably spent nothing.
 * Free means all of it: no turns, no cost, no tokens, no model. A result missing those fields doesn't count as free.
 */
export function parseUsageCommand(stdout: string): { text?: string; free: boolean } | null {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.includes('"result"')) continue;
    let j: Record<string, unknown> | undefined;
    try {
      j = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (j?.type !== "result") continue;
    const usage = record(j.usage) ?? {};
    const tokens = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((n, k) => n + (num(usage[k]) ?? 0), 0);
    const free = j.num_turns === 0 && j.total_cost_usd === 0 && tokens === 0 && !Object.keys(record(j.modelUsage) ?? {}).length;
    return { ...(typeof j.result === "string" ? { text: j.result } : {}), free };
  }
  return null;
}

/** What the usage route's cedar_ember says. grantId is the one a burn would spend: it stays on this device and is never sent to HQ. */
export interface ClaudeResetRead {
  resets: UsageResets;
  grantId?: string;
}

const CLAUDE_GRANT_ID = /^[a-z0-9_-]{1,40}$/;

/**
 * The `cedar_ember` part of Claude's undocumented usage route. Undefined when it doesn't say (never zero), and a count of
 * zero when it says plainly that there's none: ineligible, or the next grant isn't a live one. A live grant isn't paused,
 * is usable now and hasn't expired; a grant with any of that unreadable isn't counted as live.
 */
export function parseClaudeResetCredits(body: unknown, now: number): ClaudeResetRead | undefined {
  const c = record(record(body)?.cedar_ember);
  if (!c) return undefined;
  if (c.eligible === false) return { resets: { available: 0 } };
  if (c.eligible !== true || !Array.isArray(c.grants)) return undefined;
  const live = c.grants.flatMap((raw): Array<{ id: string; left: number; endsAt?: number }> => {
    const g = record(raw);
    if (!g || g.paused || g.usable_now !== true) return [];
    const id = g.id;
    const left = g.resets_left;
    if (typeof id !== "string" || !CLAUDE_GRANT_ID.test(id) || typeof left !== "number" || !Number.isInteger(left) || left < 0) return [];
    if (g.ends_at === undefined || g.ends_at === null) return [{ id, left }];
    const endsAt = when(g.ends_at);
    return endsAt !== undefined && endsAt > now ? [{ id, left, endsAt }] : [];
  });
  const next = live.find((g) => g.id === c.next_grant_id);
  if (!next) return { resets: { available: 0 } };
  const available = live.reduce((n, g) => n + g.left, 0);
  if (available > 1000) return undefined;
  return { resets: { available, ...(next.endsAt ? { nextExpiresAt: next.endsAt } : {}) }, ...(next.left > 0 ? { grantId: next.id } : {}) };
}

const CLAUDE_BURN_RESULTS = ["reset", "not_limited", "already_used", "ineligible", "cooldown", "unavailable"] as const;
export type ClaudeBurnResult = (typeof CLAUDE_BURN_RESULTS)[number];

/**
 * The answer to burning a Claude reset. The field holding the result hasn't been seen on a real burn, so these three names are
 * looked at; a body that gives no recognised result, or two different ones, is no answer, and the caller reports unknown.
 */
export function parseClaudeBurnResult(body: unknown): ClaudeBurnResult | null {
  const r = record(body);
  const said = (r ? [r.result, r.outcome, r.status] : [body]).filter((v): v is ClaudeBurnResult => CLAUDE_BURN_RESULTS.includes(v as ClaudeBurnResult));
  return said.length && said.every((v) => v === said[0]) ? said[0] : null;
}

// ───────── Codex ─────────

export interface CodexReading {
  windows: UsageWindow[];
  readAt?: number;
  plan?: string;
  credits?: number;
}

function findRateLimits(o: unknown, depth = 0): Record<string, unknown> | undefined {
  const r = record(o);
  if (!r || depth > 4) return undefined;
  const direct = record(r.rate_limits);
  if (direct) return direct;
  for (const v of Object.values(r)) {
    const hit = findRateLimits(v, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

const minutesLabel = (m: number) => (m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`);

/** One line of a Codex session file: its rate limits, or null. Other limit ids (a separate model's pool) are skipped. */
export function parseCodexLine(line: string): CodexReading | null {
  if (!line.includes('"rate_limits"')) return null;
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  const rl = findRateLimits(j);
  if (!rl || (typeof rl.limit_id === "string" && rl.limit_id !== "codex")) return null;
  const windows: UsageWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = record(rl[key]);
    const used = num(w?.used_percent);
    if (used === undefined) continue;
    const minutes = num(w?.window_minutes);
    const resetsAt = when(w?.resets_at);
    windows.push({ id: minutes ? `m${minutes}` : key, label: minutes ? minutesLabel(minutes) : key, usedPercent: percent(used), ...(resetsAt ? { resetsAt } : {}) });
  }
  if (!windows.length) return null;
  const readAt = when(record(j)?.timestamp);
  const plan = cleanName(rl.plan_type);
  const credits = record(rl.credits);
  const balance = credits?.unlimited === true ? undefined : num(credits?.balance);
  return { windows, ...(readAt ? { readAt } : {}), ...(plan ? { plan } : {}), ...(balance !== undefined ? { credits: balance } : {}) };
}

/** The newest usable reading among a session file's text, or null. A cut-off first line just doesn't parse. */
export function latestCodexReading(text: string): CodexReading | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const r = parseCodexLine(lines[i]);
    if (r) return r;
  }
  return null;
}

/**
 * rateLimitResetCredits from the app-server's account/rateLimits/read. Unknown unless it says so plainly: undefined, not
 * zero. Credit ids stay here, and the backend picks which credit goes.
 */
export function parseResetCredits(v: unknown): UsageResets | undefined {
  const r = record(v);
  if (!r) return undefined;
  const list = Array.isArray(r.credits) ? r.credits.map(record).filter((c) => c && c.status === "available") : [];
  const count = r.availableCount ?? (Array.isArray(r.credits) ? list.length : undefined);
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 1000) return undefined;
  const title = list.length && list.every((c) => c!.title === list[0]!.title) ? cleanName(list[0]!.title) : undefined;
  const expiries = list.map((c) => when(c!.expiresAt)).filter((t): t is number => t !== undefined);
  return { available: count, ...(title ? { title } : {}), ...(expiries.length ? { nextExpiresAt: Math.min(...expiries) } : {}) };
}

export interface CodexAppServerReading extends CodexReading {
  /** For hashing on this device, to check whose answer this is. Never sent or logged. */
  accountId?: string;
  resets?: UsageResets;
}

/** The result of the app-server's account/rateLimits/read: experimental, so any of it may be missing. Null if nothing in it is usable. */
export function parseCodexRateLimitsRead(result: unknown): CodexAppServerReading | null {
  const r = record(result);
  if (!r) return null;
  const rl = record(r.rateLimits);
  const windows: UsageWindow[] = [];
  if (rl && (typeof rl.limitId !== "string" || rl.limitId === "codex")) {
    for (const key of ["primary", "secondary"]) {
      const w = record(rl[key]);
      const used = num(w?.usedPercent);
      if (used === undefined) continue;
      const minutes = num(w?.windowDurationMins);
      const resetsAt = when(w?.resetsAt);
      // the same ids as a session file's, so the two are one window at HQ
      windows.push({ id: minutes ? `m${minutes}` : key, label: minutes ? minutesLabel(minutes) : key, usedPercent: percent(used), ...(resetsAt ? { resetsAt } : {}) });
    }
  }
  const plan = cleanName(rl?.planType);
  const credits = record(rl?.credits);
  const balance = credits?.unlimited === true ? undefined : num(credits?.balance);
  const resets = parseResetCredits(r.rateLimitResetCredits);
  if (!windows.length && !resets) return null;
  return {
    windows,
    ...(plan ? { plan } : {}),
    ...(balance !== undefined ? { credits: balance } : {}),
    ...(typeof r.accountId === "string" && r.accountId ? { accountId: r.accountId } : {}),
    ...(resets ? { resets } : {}),
  };
}

/** The four answers burning a reset is documented to give. Anything else is not an answer. */
export function parseResetOutcome(result: unknown): ResetOutcome | null {
  const o = record(result)?.outcome;
  return o === "reset" || o === "nothingToReset" || o === "noCredit" || o === "alreadyRedeemed" ? o : null;
}

/** Codex's auth.json: its non-secret account id, and nothing else from beside the tokens. The plan comes from the session files. */
export function parseCodexAuth(auth: unknown): { account?: string } {
  const tokens = record(record(auth)?.tokens);
  return typeof tokens?.account_id === "string" && tokens.account_id ? { account: tokens.account_id } : {};
}

// ───────── Cursor ─────────

/**
 * What the database reader found (probes.ts), as identity and plan. Null when it isn't signed in: an email or a plan left
 * behind by a sign-out doesn't count, and ~/.cursor proves nothing at all.
 */
export function parseCursorState(state: unknown): { identity: string; plan?: string } | null {
  const s = record(state);
  const identity = typeof s?.email === "string" ? s.email.trim() : "";
  if (s?.hasToken !== true || !identity) return null;
  const membership = cleanName(s.membership);
  const status = cleanName(s.status);
  const plan = membership && status && status !== "active" ? cleanName(`${membership} (${status})`) : membership;
  return { identity, ...(plan ? { plan } : {}) };
}

// ───────── Antigravity ─────────

export interface AntigravityReading {
  identity?: string; // to be hashed, never sent
  plan?: string;
  windows: UsageWindow[];
}

/**
 * The body of LanguageServerService/GetUserStatus, or null. Models on the same quota pool share a fraction and a reset,
 * so they become one window. A quota with a reset but no fraction has none left: the JSON leaves out a zero.
 */
export function parseAntigravityStatus(body: unknown): AntigravityReading | null {
  const j = record(body);
  const status = record(j?.userStatus) ?? j;
  if (!status) return null;
  const configs = record(status.cascadeModelConfigData)?.clientModelConfigs;
  const pools = new Map<string, { used: number; resetsAt?: number; labels: string[] }>();
  for (const c of Array.isArray(configs) ? configs : []) {
    const quota = record(record(c)?.quotaInfo);
    if (!quota) continue;
    const resetsAt = when(quota.resetTime);
    const remaining = num(quota.remainingFraction) ?? (resetsAt ? 0 : undefined);
    if (remaining === undefined) continue;
    const used = percent((1 - Math.min(1, Math.max(0, remaining))) * 100)!;
    const key = `${used}|${resetsAt ?? ""}`;
    const label = cleanName(record(c)?.label) ?? "model";
    const pool = pools.get(key);
    if (pool) pool.labels.push(label);
    else pools.set(key, { used, ...(resetsAt ? { resetsAt } : {}), labels: [label] });
  }
  const windows = [...pools.values()]
    .sort((a, b) => b.used - a.used)
    .slice(0, 8)
    .map((p, i): UsageWindow => ({ id: `pool${i}`, label: (p.labels.length > 1 ? `${p.labels[0]} +${p.labels.length - 1}` : p.labels[0]).slice(0, 48), usedPercent: p.used, ...(p.resetsAt ? { resetsAt: p.resetsAt } : {}) }));
  const planInfo = record(record(status.planStatus)?.planInfo);
  const plan = cleanName(planInfo?.planName) ?? cleanName(record(status.userTier)?.name);
  const identity = typeof status.email === "string" && status.email ? status.email : undefined;
  if (!windows.length && !plan && !identity) return null;
  return { windows, ...(identity ? { identity } : {}), ...(plan ? { plan } : {}) };
}

/** From a process's command line: the CSRF token and any port flags. --extension_server_* belongs to the extension, not this server. */
export function parseLanguageServerArgs(cmd: string): { csrf?: string; ports: number[] } {
  const csrf = /(?:^|\s)--csrf_token[= ]+"?([^\s"]+)/.exec(cmd)?.[1];
  const ports: number[] = [];
  for (const m of cmd.matchAll(/(?:^|\s)--(https_server_port|http_server_port|server_port|lsp_port)[= ]+"?(\d{2,5})/g)) ports.push(Number(m[2]));
  return { ...(csrf ? { csrf } : {}), ports: [...new Set(ports)] };
}

/**
 * Whether a line of the process list ("pid command…") is Antigravity's language server (other Codeium-family apps run one
 * too). The program itself must be the server: another process merely mentioning these words in its arguments isn't.
 */
export const isAntigravityServer = (line: string) => /^\s*(?:\d+\s+)?"?\S*language_server_[\w.-]*"?(?:\s|$)/i.test(line) && /--app_data_dir[= ]+"?[^\s"]*antigravity/i.test(line);
