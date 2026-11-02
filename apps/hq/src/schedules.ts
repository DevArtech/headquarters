import { newId, type Schedule } from "@hq/protocol";
import type { World } from "./world.js";

/**
 * G.A.R.T.H.'s sense of time: reminders, follow-ups and recurring work. Schedules live in hq.json
 * (world.schedules). A ticker checks every 30 s; a due schedule is delivered to G.A.R.T.H. in its
 * channel as a "[scheduled] …" turn, queued behind whatever that channel is doing. One-offs are removed
 * after firing; recurring ones move to their next time. Anything that came due while HQ was down (or
 * the machine asleep) fires once, marked late, not once per missed interval.
 */

const TICK_MS = 30_000;
const FIRST_TICK_MS = 5_000; // the boot catch-up runs once the server is up
const LATE_MS = 2 * 60_000; // later than this counts as "late" in the message
export const MIN_EVERY_MINUTES = 5;
const MAX_SCHEDULES = 100;
const MAX_NOTE = 2000;
const DAY_MS = 86_400_000;

/** The HQ machine's time zone, e.g. "Europe/London". */
export const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const pad = (n: number) => String(n).padStart(2, "0");
/** "Sat 2026-10-31 09:00", in the HQ machine's local time. */
export function localTime(ts: number) {
  const d = new Date(ts);
  return `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "3 min", "2 h 5 min", "1 day 4 h". */
function span(ms: number) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ""}`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"}${h % 24 ? ` ${h % 24} h` : ""}`;
}

const DAILY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** First local "HH:MM" strictly after `after` (skipping Saturday and Sunday if weekdaysOnly). */
function nextDaily(hhmm: string, weekdaysOnly: boolean | undefined, after: number): number {
  const [, h, m] = DAILY.exec(hhmm)!;
  const d = new Date(after);
  d.setHours(Number(h), Number(m), 0, 0);
  for (let i = 0; i < 9; i++) {
    const day = d.getDay();
    if (d.getTime() > after && !(weekdaysOnly && (day === 0 || day === 6))) return d.getTime();
    d.setDate(d.getDate() + 1); // calendar days, so DST changes keep the wall-clock time
    d.setHours(Number(h), Number(m), 0, 0);
  }
  return after + DAY_MS; // unreachable
}

/** When a recurring schedule fires next, after one that was due at `due` fired at `now`. Undefined for a one-off. */
function following(s: Schedule, due: number, now: number): number | undefined {
  if (s.everyMinutes) {
    const every = s.everyMinutes * 60_000;
    // keep the cadence; skip the intervals that were missed rather than replaying them
    return due + Math.max(1, Math.ceil((now - due + 1) / every)) * every;
  }
  if (s.dailyAt) return nextDaily(s.dailyAt, s.weekdaysOnly, now);
  return undefined;
}

/** "once at Sat 2026-10-31 09:00", "every 30 min", "daily at 09:00 (weekdays)". */
export function describeTiming(s: Schedule) {
  if (s.everyMinutes) return `every ${span(s.everyMinutes * 60_000)}`;
  if (s.dailyAt) return `daily at ${s.dailyAt}${s.weekdaysOnly ? " on weekdays" : ""}`;
  return `once at ${localTime(s.at ?? s.nextAt)}`;
}

/** How G.A.R.T.H. sees a schedule (tools and fleet_status). */
export function scheduleView(s: Schedule, currentChannel?: string) {
  return {
    id: s.id,
    note: s.note,
    when: describeTiming(s),
    next: localTime(s.nextAt),
    inAbout: span(s.nextAt - Date.now()),
    channelId: s.channelId,
    ...(currentChannel && s.channelId === currentChannel ? { thisChannel: true } : {}),
    ...(s.taskId ? { taskId: s.taskId } : {}),
    ...(s.lastFiredAt ? { lastFired: localTime(s.lastFiredAt) } : {}),
    set: localTime(s.createdAt),
  };
}

/** Soonest first. */
export function upcoming(world: World, n = Infinity): Schedule[] {
  return [...world.schedules.values()].sort((a, b) => a.nextAt - b.nextAt).slice(0, n);
}

export interface ScheduleInput {
  channelId: string;
  note: string;
  inMinutes?: number;
  at?: string;
  everyMinutes?: number;
  dailyAt?: string;
  weekdaysOnly?: boolean;
  taskId?: string;
  noCall?: boolean; // not set in the operator's own turn: its firing can't call the operator (twilio.ts)
}

/** Validate and add a schedule. Throws with a message G.A.R.T.H. can act on. */
export function addSchedule(world: World, input: ScheduleInput): Schedule {
  const note = String(input.note ?? "").trim();
  if (!note) throw new Error("note is empty: say what you should do when it fires");
  if (note.length > MAX_NOTE) throw new Error(`note is too long (max ${MAX_NOTE} characters)`);
  if (world.schedules.size >= MAX_SCHEDULES) throw new Error(`too many schedules (${MAX_SCHEDULES}); cancel some first`);
  const has = (v: unknown) => v !== undefined && v !== null && v !== "";
  const given = (["inMinutes", "at", "everyMinutes", "dailyAt"] as const).filter((k) => has(input[k]));
  if (given.length !== 1) throw new Error(`give exactly one of inMinutes, at, everyMinutes, dailyAt (got ${given.join(", ") || "none"})`);
  if (input.weekdaysOnly && !has(input.dailyAt)) throw new Error("weekdaysOnly only applies to dailyAt");
  if (input.taskId && !world.tasks.has(input.taskId)) throw new Error(`no such task ${input.taskId}`);

  const now = Date.now();
  const s: Schedule = { id: newId("sch_"), channelId: input.channelId, note, createdAt: now, nextAt: 0, ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.noCall ? { noCall: true } : {}) };
  switch (given[0]) {
    case "inMinutes": {
      const m = Number(input.inMinutes);
      if (!Number.isFinite(m) || m < 1) throw new Error("inMinutes must be at least 1");
      s.at = s.nextAt = now + Math.round(m * 60_000);
      break;
    }
    case "at": {
      const raw = String(input.at).trim();
      // a bare date would parse as UTC midnight; a date-time without an offset parses as local time, as wanted
      if (!/\d[T ]\d{1,2}:\d{2}/.test(raw)) throw new Error('at needs a date and time, e.g. "2026-11-01T08:00" (local time)');
      const ts = new Date(raw.replace(" ", "T")).getTime();
      if (!Number.isFinite(ts)) throw new Error(`can't read the time "${raw}"; use ISO, e.g. "2026-11-01T08:00"`);
      if (ts <= now) throw new Error(`${localTime(ts)} is in the past (it is now ${localTime(now)})`);
      s.at = s.nextAt = ts;
      break;
    }
    case "everyMinutes": {
      const m = Number(input.everyMinutes);
      if (!Number.isFinite(m) || m < MIN_EVERY_MINUTES) throw new Error(`everyMinutes must be at least ${MIN_EVERY_MINUTES}`);
      s.everyMinutes = Math.round(m);
      s.nextAt = now + s.everyMinutes * 60_000;
      break;
    }
    case "dailyAt": {
      const t = String(input.dailyAt).trim();
      if (!DAILY.test(t)) throw new Error('dailyAt must be "HH:MM" in 24-hour local time, e.g. "09:00"');
      const [h, m] = t.split(":");
      s.dailyAt = `${pad(Number(h))}:${m}`;
      if (input.weekdaysOnly) s.weekdaysOnly = true;
      s.nextAt = nextDaily(s.dailyAt, s.weekdaysOnly, now);
      break;
    }
  }
  world.schedules.set(s.id, s);
  world.changed();
  return s;
}

export function cancelSchedule(world: World, id: string): Schedule {
  const s = world.schedules.get(id);
  if (!s) throw new Error(`no schedule ${id}; see list_schedules`);
  world.schedules.delete(id);
  world.changed();
  return s;
}

/** Deliver a due schedule to G.A.R.T.H. (Garth.scheduled). */
export type Fire = (channelId: string, text: string, taskId?: string, noCall?: boolean) => void;

/** Fire everything due, then move each on (or remove it). */
export function tick(world: World, fire: Fire, now = Date.now()) {
  let changed = false;
  for (const s of upcoming(world)) {
    if (s.nextAt > now) break;
    const due = s.nextAt;
    const late = now - due;
    const next = following(s, due, now);
    const text =
      `${s.note} (schedule ${s.id}, set ${localTime(s.createdAt)}, ${describeTiming(s)}` +
      (s.taskId ? `; related task ${s.taskId}` : "") +
      (late > LATE_MS ? `; LATE by ${span(late)}: it was due ${localTime(due)} but Headquarters was down or asleep then` : "") +
      (next ? `; next ${localTime(next)}` : "; one-off, now removed") +
      ")";
    s.lastFiredAt = now;
    if (next) s.nextAt = next;
    else world.schedules.delete(s.id);
    changed = true;
    try {
      fire(s.channelId, text, s.taskId && world.tasks.has(s.taskId) ? s.taskId : undefined, s.noCall);
    } catch (e) {
      console.error(`[schedules] could not deliver ${s.id}:`, e);
    }
  }
  if (changed) world.changed();
}

/** Start the ticker. The first check (the boot catch-up of anything missed while HQ was down) runs shortly after start. */
export function startScheduler(world: World, fire: Fire): () => void {
  const run = () => {
    try {
      tick(world, fire);
    } catch (e) {
      console.error("[schedules] tick failed:", e);
    }
  };
  const first = setTimeout(run, FIRST_TICK_MS);
  const every = setInterval(run, TICK_MS);
  every.unref();
  if (world.schedules.size) console.log(`[schedules] ${world.schedules.size} scheduled; next ${localTime(upcoming(world, 1)[0].nextAt)}`);
  return () => (clearTimeout(first), clearInterval(every));
}
