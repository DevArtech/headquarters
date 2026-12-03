/**
 * Recognising a run that ended because a subscription's usage limit was hit, and when that limit lifts.
 *
 * The messages, as Claude Code and Codex print them (a task's error is often "claude exited 1: <stderr>" around them):
 *   You've hit your limit · resets 3pm (America/Los_Angeles)
 *   You've hit your 5-hour limit · resets 10:40pm (America/Los_Angeles)
 *   You've hit your weekly limit · resets Nov 30, 9am (America/Los_Angeles)
 *   5-hour limit reached ∙ resets 3pm          Opus weekly limit reached · resets Nov 30 at 9am
 *   Claude AI usage limit reached|1793654400   (older Claude Code: the reset as Unix seconds)
 *   You've hit your usage limit. Upgrade to Pro (…) or try again in 4 days 2 hours 13 minutes.   (Codex)
 *   You've hit your usage limit. … try again at 3:04 PM.  /  … try again at Nov 30th, 2026 9:00 AM.   (Codex)
 *
 * A time with no zone is read in `timeZone` (default: the HQ machine's). A wall-clock time with no date that has already
 * passed today means tomorrow; a date with no year that is well behind us means next year. All of it is DST-safe: the
 * wall-clock time is turned into an instant with the zone's offset on that day, not today's. A limit with a reset that
 * can't be read gets FALLBACK_MS from now, marked estimated.
 */

export type LimitService = "claude" | "codex";

export interface LimitHit {
  service: LimitService;
  /** When the limit lifts, ms since the epoch. */
  resetsAt: number;
  /** The text gave no reset time that could be read: resetsAt is a guess, FALLBACK_MS from now. */
  estimated?: boolean;
  /** "5-hour", "weekly", "Opus weekly", "usage": as the message names it, when it does. */
  window?: string;
}

export const FALLBACK_MS = 60 * 60_000;
/** A reset further off than this is a misreading: no window is longer than a week. */
const MAX_AHEAD_MS = 8 * 86_400_000;
const DAY_MS = 86_400_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The zone's UTC offset at an instant, in ms; undefined for a zone Intl doesn't know. */
export function zoneOffset(timeZone: string, at: number): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at);
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(at / 1000) * 1000;
  } catch {
    return undefined;
  }
}

/** The instant a wall-clock time in a zone names. Two passes, so a date across a DST change from today gets its own offset. */
export function zonedTime(timeZone: string, y: number, mo: number, d: number, h: number, mi: number): number | undefined {
  const wall = Date.UTC(y, mo, d, h, mi);
  const first = zoneOffset(timeZone, wall);
  if (first === undefined) return undefined;
  let at = wall - first;
  const second = zoneOffset(timeZone, at);
  if (second !== undefined && second !== first) {
    at = wall - second;
    // a time skipped by a spring-forward gap: neither offset maps back; the later reading lands just after the gap
    if (zoneOffset(timeZone, at) !== second) at = wall - Math.min(first, second);
  }
  return at;
}

/** The zone's calendar date at an instant. */
function zonedDate(timeZone: string, at: number): { y: number; mo: number; d: number } | undefined {
  const off = zoneOffset(timeZone, at);
  if (off === undefined) return undefined;
  const l = new Date(at + off);
  return { y: l.getUTCFullYear(), mo: l.getUTCMonth(), d: l.getUTCDate() };
}

const knownZone = (z: string) => zoneOffset(z, 0) !== undefined;
const ZONE_ALIASES: Record<string, string> = { PT: "America/Los_Angeles", PST: "America/Los_Angeles", PDT: "America/Los_Angeles", ET: "America/New_York", EST: "America/New_York", EDT: "America/New_York", CT: "America/Chicago", CST: "America/Chicago", CDT: "America/Chicago", MT: "America/Denver", MST: "America/Denver", MDT: "America/Denver", GMT: "UTC", Z: "UTC" };
function zoneName(raw: string | undefined): string | undefined {
  const z = raw?.trim();
  if (!z) return undefined;
  const alias = ZONE_ALIASES[z.toUpperCase()];
  if (alias) return alias;
  return knownZone(z) ? z : undefined;
}

/**
 * A reset time as the messages write it: "10:40pm", "3pm (America/Los_Angeles)", "Nov 30, 9am", "Nov 30 at 9am",
 * "November 30, 2026 9:00 AM", "Nov 30th, 2026 9:00 AM", "21:15". The instant it next means, or undefined.
 */
export function parseResetTime(text: string, now: number, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): number | undefined {
  let s = text.trim().replace(/[.;]+$/, "");
  let zone = timeZone;
  const z = /\(([^)]+)\)\s*$/.exec(s) ?? /\s([A-Z]{1,4}|[A-Za-z]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/.exec(s);
  if (z) {
    const named = zoneName(z[1]);
    if (named) zone = named, (s = s.slice(0, z.index).trim());
    else if (z[0].trim().startsWith("(")) return undefined; // a zone it says but nobody knows: no time to trust
  }
  if (!knownZone(zone)) return undefined;
  const m = /^(?:(?:on\s+)?(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i.exec(s);
  if (!m) return undefined;
  let hour = Number(m[4]);
  const minute = Number(m[5] ?? 0);
  const meridiem = m[6]?.toLowerCase().replace(/\./g, "");
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
  } else if (m[5] === undefined || hour > 23) return undefined; // a bare "9" isn't a time
  if (minute > 59) return undefined;
  const today = zonedDate(zone, now)!;
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    const day = Number(m[2]);
    if (month < 0 || day < 1 || day > 31) return undefined;
    if (m[3]) return zonedTime(zone, Number(m[3]), month, day, hour, minute);
    const thisYear = zonedTime(zone, today.y, month, day, hour, minute)!;
    // no year: a date well behind us is next year's (Dec 31 seen on Jan 1 is just past, not next year)
    return thisYear < now - 7 * DAY_MS ? zonedTime(zone, today.y + 1, month, day, hour, minute) : thisYear;
  }
  const at = zonedTime(zone, today.y, today.mo, today.d, hour, minute)!;
  // a time already past today means tomorrow, at that wall-clock time (Date.UTC carries the day over month ends)
  return at <= now ? zonedTime(zone, today.y, today.mo, today.d + 1, hour, minute) : at;
}

/** "4 days 2 hours 13 minutes", "1 hour", "45 min", "30 seconds", "2h 5m": its length in ms, or undefined. */
export function parseDuration(text: string): number | undefined {
  const unit: Record<string, number> = { d: DAY_MS, h: 3_600_000, m: 60_000, s: 1000 };
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
    const u = m[2].toLowerCase();
    total += Number(m[1]) * unit[u.startsWith("mi") || u === "m" ? "m" : u[0]];
    found = true;
  }
  return found ? total : undefined;
}

const CLAUDE_HIT = /hit your (?:([\w-]+(?: weekly)?) )?limit|(5-hour|weekly|session|opus weekly|sonnet weekly|[\w-]+ weekly) limit reached|claude (?:ai )?usage limit reached/i;
const CODEX_HIT = /hit your usage limit|usage_limit_reached|usage limit has been reached/i;
const CODEX_SIGNS = /try again (?:in|at)\b|upgrade to (?:pro|plus)|chatgpt|codex/i;

/**
 * Whether a run's error (or a suspiciously short result) says it stopped at a usage limit, and when that lifts.
 * harness: the task's, which settles the service when the text alone doesn't.
 */
export function detectUsageLimit(text: string | undefined, opts: { now?: number; harness?: string; timeZone?: string } = {}): LimitHit | undefined {
  if (!text) return undefined;
  const now = opts.now ?? Date.now();
  const tz = opts.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const claude = CLAUDE_HIT.exec(text);
  const codex = CODEX_HIT.exec(text);
  if (!claude && !codex) return undefined;
  // the task's harness is what ran out. Without one: "hit your usage limit" is Codex's wording, and Claude's names its
  // window or comes with "· resets"
  const service: LimitService =
    opts.harness === "claude" || opts.harness === "codex" ? opts.harness : codex && (CODEX_SIGNS.test(text) || !/\bresets?\b/i.test(text)) ? "codex" : claude ? "claude" : "codex";
  const window = claude?.[1] ?? claude?.[2] ?? (codex ? "usage" : undefined);

  const resetsAt = ((): number | undefined => {
    const epoch = /limit reached\|(\d{10,13})\b/i.exec(text);
    if (epoch) return Number(epoch[1]) * (epoch[1].length === 10 ? 1000 : 1);
    const iso = /resets?(?: at)?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(text);
    if (iso) return Date.parse(iso[1]);
    // "resets 10:40pm (America/Los_Angeles)": up to the end of the line, a "·" or a sentence's full stop
    const resets = /\bresets?(?:\s+at)?\s+([^\n·∙•|]+?(?:\([^)]*\))?)(?=\s*(?:$|\n|[·∙•|]|\.\s|\.$))/im.exec(text);
    if (resets) {
      const at = parseResetTime(resets[1], now, tz);
      if (at !== undefined) return at;
    }
    const tryIn = /try again in\s+([^.\n]+)/i.exec(text);
    if (tryIn) {
      const ms = parseDuration(tryIn[1]);
      if (ms !== undefined) return Math.round((now + ms) / 60_000) * 60_000;
    }
    const tryAt = /try again at\s+([^\n]+?)(?=\s*(?:$|\n|\.\s|\.$))/i.exec(text);
    if (tryAt) return parseResetTime(tryAt[1], now, tz);
    return undefined;
  })();
  const sane = resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt - now < MAX_AHEAD_MS && resetsAt > now - DAY_MS;
  return {
    service,
    ...(sane ? { resetsAt: resetsAt! } : { resetsAt: now + FALLBACK_MS, estimated: true }),
    ...(window ? { window } : {}),
  };
}

/** A run's finish that looks like a reply but is really the limit message: short, and nothing else. */
export function resultIsLimit(text: string | undefined): boolean {
  return !!text && text.length < 400 && (CLAUDE_HIT.test(text) || CODEX_HIT.test(text));
}
