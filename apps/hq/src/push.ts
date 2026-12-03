import webpush from "web-push";
import { DEFAULT_PUSH_LEVELS, type Notification, type PushLevel, type Settings, type Task } from "@hq/protocol";
import type { NotifyOptions, PushSubscriptionRecord, World } from "./world.js";

/**
 * Phone notifications over Web Push. The operator's browsers (the Pixel's installed HQ app) subscribe through
 * the UI's service worker; world.notify() and task failures push to every subscription when the settings say so.
 * VAPID keys come from .env (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT) or are generated once and kept
 * in data/hq.json. Sending is fire-and-forget: it never throws into notify() and never logs keys or full endpoints.
 */
const SEND_TIMEOUT_MS = 8_000;
const TTL_S = 24 * 3600; // a phone that is off for a day still gets it when it comes back
/** A failure push is skipped when a notification about the same task was pushed this recently (it already said so). */
const TASK_DEDUP_MS = 30_000;

export interface PushPayload {
  title: string;
  body?: string;
  tag: string; // the phone replaces an earlier notification with the same tag instead of stacking another
  url: string; // where tapping it opens HQ
  level?: PushLevel;
}

let world: World | undefined;
const pushedTask = new Map<string, number>();

/** Where pushes come from: .env first, else the pair HQ generated (generated and saved on first use). */
function vapid() {
  const subject = process.env.VAPID_SUBJECT?.trim() || (process.env.VAPID_EMAIL?.trim() ? `mailto:${process.env.VAPID_EMAIL.trim()}` : "mailto:admin@localhost");
  const pub = process.env.VAPID_PUBLIC_KEY?.trim();
  const priv = process.env.VAPID_PRIVATE_KEY?.trim();
  if (pub && priv) return { subject, publicKey: pub, privateKey: priv };
  if (!world) throw new Error("push not started");
  if (!world.push.vapid) {
    world.push.vapid = webpush.generateVAPIDKeys();
    world.persist();
    console.log("[push] generated a VAPID key pair (kept in data/hq.json)");
  }
  return { subject, ...world.push.vapid };
}

export const publicKey = () => vapid().publicKey;

/** A push service endpoint, safe to log: its host and the last few characters. */
const short = (endpoint: string) => {
  try {
    return `${new URL(endpoint).host}…${endpoint.slice(-6)}`;
  } catch {
    return "(bad endpoint)";
  }
};

/** "Chrome on Android" and the like, from a user agent. */
export function deviceLabel(ua = "") {
  const os = /Android/.test(ua) ? (/Pixel [\w ]+?(?=[;)])/.exec(ua)?.[0] ?? "Android") : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "unknown OS";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${browser} on ${os}`;
}

export function subscribe(sub: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }, ua?: string): PushSubscriptionRecord {
  if (!world) throw new Error("push not started");
  const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint : "";
  const p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth;
  if (!/^https:\/\//.test(endpoint) || typeof p256dh !== "string" || typeof auth !== "string") throw new Error("expected a PushSubscription: { endpoint, keys: { p256dh, auth } }");
  const rec: PushSubscriptionRecord = { endpoint, keys: { p256dh, auth }, deviceLabel: deviceLabel(ua), createdAt: Date.now() };
  world.push.subscriptions = [...world.push.subscriptions.filter((s) => s.endpoint !== endpoint), rec];
  world.persist();
  console.log(`[push] subscribed ${rec.deviceLabel} (${short(endpoint)}); ${world.push.subscriptions.length} in all`);
  return rec;
}

export function unsubscribe(endpoint?: unknown): boolean {
  if (!world || typeof endpoint !== "string") return false;
  const before = world.push.subscriptions.length;
  world.push.subscriptions = world.push.subscriptions.filter((s) => s.endpoint !== endpoint);
  if (world.push.subscriptions.length === before) return false;
  world.persist();
  console.log(`[push] unsubscribed ${short(endpoint)}`);
  return true;
}

/** Subscriptions as the UI may see them: never the keys, and the endpoint only as whether it is this browser's. */
export function listSubscriptions(endpoint?: string) {
  return (world?.push.subscriptions ?? []).map((s) => ({ deviceLabel: s.deviceLabel, createdAt: s.createdAt, thisDevice: s.endpoint === endpoint }));
}

/** Send to the given subscriptions (default all). Drops ones the push service says are gone (404/410). Never throws. */
export async function send(payload: PushPayload, only?: (s: PushSubscriptionRecord) => boolean) {
  const out = { sent: 0, failed: 0, removed: 0 };
  if (!world || process.env.HQ_BOOT_CHECK === "1") return out; // a throwaway HQ (scripts/supervise.mjs) reaches no phone
  const subs = world.push.subscriptions.filter(only ?? (() => true));
  if (!subs.length) return out;
  let keys: ReturnType<typeof vapid>;
  try {
    keys = vapid();
  } catch (e) {
    console.error("[push] no VAPID keys:", (e as Error).message);
    return { ...out, failed: subs.length };
  }
  const body = JSON.stringify({ ...payload, title: payload.title.slice(0, 120), ...(payload.body ? { body: payload.body.slice(0, 300) } : {}) });
  const gone = new Set<string>();
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, {
          vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: TTL_S,
          timeout: SEND_TIMEOUT_MS,
          urgency: payload.level === "error" || payload.level === "decision" ? "high" : "normal",
        });
        out.sent++;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) gone.add(s.endpoint);
        else out.failed++;
        console.warn(`[push] ${s.deviceLabel} (${short(s.endpoint)}): ${status ? `push service answered ${status}` : (e as Error).message?.split("\n")[0].slice(0, 120)}${gone.has(s.endpoint) ? ", subscription dropped" : ""}`);
      }
    }),
  );
  if (gone.size) {
    world.push.subscriptions = world.push.subscriptions.filter((s) => !gone.has(s.endpoint));
    out.removed = gone.size;
    world.persist();
  }
  return out;
}

const minutes = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};
export const validHhmm = (v: string) => minutes(v) !== null;

/** Whether local time `now` falls in the quiet hours (which may wrap past midnight; start = end means none). */
export function inQuietHours(q: Settings["quietHours"], now = new Date()) {
  if (!q) return false;
  const a = minutes(q.start), b = minutes(q.end);
  if (a === null || b === null || a === b) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  return a < b ? t >= a && t < b : t >= a || t < b;
}

/**
 * Whether something reaches the phone, given what it is (its level, plus "decision" or "reminder"). pushEnabled off
 * stops everything; in quiet hours only errors and decisions go through; otherwise `force` decides if given, else
 * whether any of its kinds is in pushLevels.
 */
export function shouldPush(settings: Settings, kinds: PushLevel[], force?: boolean, now = new Date()) {
  if (settings.pushEnabled === false || force === false) return false;
  if (inQuietHours(settings.quietHours, now) && !kinds.some((k) => k === "error" || k === "decision")) return false;
  const levels = settings.pushLevels ?? DEFAULT_PUSH_LEVELS;
  return force === true || kinds.some((k) => levels.includes(k));
}

/** Tapping opens HQ on the related task (?task=), or on the inbox for anything else; a waiting decision shows on its own. */
const urlFor = (n: { taskId?: string; decision?: unknown }) => (n.taskId ? `/?task=${encodeURIComponent(n.taskId)}` : n.decision ? "/" : "/?inbox=1");

function onNotification(n: Notification, opts: NotifyOptions) {
  const kinds: PushLevel[] = [n.level, ...(n.decision ? ["decision" as const] : []), ...(opts.reminder ? ["reminder" as const] : [])];
  if (!world || !world.push.subscriptions.length || !shouldPush(world.settings, kinds, opts.push)) return;
  const kind = kinds.at(-1)!; // the most specific: decision or reminder over the level
  if (n.taskId) pushedTask.set(n.taskId, Date.now());
  const title = n.decision ? `Decision: ${n.title}` : n.title;
  const body = n.decision ? n.decision.options.join(" · ") : n.body;
  void send({ title, ...(body ? { body } : {}), tag: n.taskId ? `task-${n.taskId}` : `n-${n.id}`, url: urlFor(n), level: kind });
}

/**
 * What G.A.R.T.H. said in an [event] turn with no page open to hear it. Forced, since by default a successful task's
 * result wouldn't otherwise push, but pushEnabled and quiet hours still win. About a task, it replaces that task's last push.
 */
export function pushWords(words: string, taskId?: string) {
  if (!world || !world.push.subscriptions.length || !shouldPush(world.settings, ["info"], true)) return;
  if (taskId) pushedTask.set(taskId, Date.now());
  void send({ title: "G.A.R.T.H.", body: words, tag: taskId ? `task-${taskId}` : `words-${Date.now()}`, url: taskId ? urlFor({ taskId }) : "/", level: "info" });
}

/** Task failures G.A.R.T.H. hears about don't always become a notification: push those too (unless one just went out for the task). */
function onTaskFinished(task: Task) {
  if (!world || task.status !== "failed" || task.reviewOf || !world.push.subscriptions.length) return; // a reviewer's failure is told through the task it reviewed
  if (task.usageLimit) return; // one notification per reset says it (usage-wakes.ts), not one push per task
  const last = pushedTask.get(task.id);
  if (last && Date.now() - last < TASK_DEDUP_MS) return;
  if (!shouldPush(world.settings, ["error"])) return;
  pushedTask.set(task.id, Date.now());
  void send({ title: `Failed: ${task.title}`, ...(task.error ? { body: task.error } : {}), tag: `task-${task.id}`, url: urlFor({ taskId: task.id }), level: "error" });
}

export function startPush(w: World) {
  world = w;
  const guard = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => {
    try {
      fn(...a);
    } catch (e) {
      console.error("[push]", (e as Error).message);
    }
  };
  w.on("notification", guard(onNotification));
  w.on("task.finished", guard(onTaskFinished));
  setInterval(() => {
    for (const [id, ts] of pushedTask) if (Date.now() - ts > TASK_DEDUP_MS) pushedTask.delete(id);
  }, 60_000).unref();
  const src = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY ? ".env" : w.push.vapid ? "data/hq.json" : "generated on first use";
  console.log(`[push] web push ready: ${w.push.subscriptions.length} subscription(s), VAPID keys from ${src}`);
}
