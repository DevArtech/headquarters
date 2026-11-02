/**
 * Phone notifications, browser side: the service worker (public/sw.js), this device's Web Push subscription
 * with HQ (apps/hq/src/push.ts), and the links a tapped notification opens (?task=<id> selects the task,
 * ?inbox=1 opens the inbox; a waiting decision shows on its own).
 */
import { post, useStore } from "./store";

export type PushState = "unsupported" | "insecure" | "blocked" | "enabled" | "off";

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** Register the service worker (it only shows notifications: no caching). Needs HTTPS or localhost. */
export function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("[push] service worker:", e?.message ?? e));
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "hq-open" && typeof e.data.url === "string") openLink(new URL(e.data.url, location.href));
  });
}

async function registration() {
  return (await navigator.serviceWorker.getRegistration("/")) ?? navigator.serviceWorker.register("/sw.js");
}

export async function pushState(): Promise<PushState> {
  if (!window.isSecureContext) return "insecure";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const sub = await (await registration()).pushManager.getSubscription().catch(() => null);
  return sub ? "enabled" : "off";
}

const b64ToBytes = (b64: string) => {
  const s = atob((b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);

/**
 * Subscribe this device (asking for notification permission when `ask`) and tell HQ. A subscription made with
 * another VAPID key (HQ's keys changed) is replaced. Returns the resulting state.
 */
export async function enablePush(ask = true): Promise<PushState> {
  const now = await pushState();
  if (now === "insecure" || now === "unsupported" || now === "blocked") return now;
  if (Notification.permission !== "granted") {
    if (!ask) return "off";
    const p = await Notification.requestPermission();
    if (p !== "granted") return p === "denied" ? "blocked" : "off";
  }
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const { publicKey } = (await fetch("/api/push/key").then((r) => r.json())) as { publicKey?: string; error?: string };
  if (!publicKey) throw new Error("HQ has no push key");
  const key = b64ToBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await post("/api/push/subscribe", sub.toJSON());
  return "enabled";
}

/**
 * The push service can end a subscription (HQ then drops it) while the browser still holds the dead one, and nothing
 * would ever tell the operator. So when the app opens or comes back to the front, a device that HQ no longer knows gets a
 * fresh subscription. A device with no subscription chose that, or never enabled it: it's left alone.
 */
let lastPushCheck = 0;
async function keepPushAlive() {
  if (!window.isSecureContext || !supported() || Notification.permission !== "granted") return;
  if (Date.now() - lastPushCheck < 10 * 60_000) return;
  lastPushCheck = Date.now();
  const reg = await registration();
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  const { known } = (await post("/api/push/check", { endpoint: sub.endpoint })) as { known: boolean };
  if (known) return;
  console.warn("[push] HQ no longer holds this device's subscription: renewing it");
  await sub.unsubscribe().catch(() => {});
  await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(((await fetch("/api/push/key").then((r) => r.json())) as { publicKey: string }).publicKey) })
    .then((fresh) => post("/api/push/subscribe", fresh.toJSON()));
}
export function watchPush() {
  const check = () => void keepPushAlive().catch((e) => console.warn("[push] renewal:", e?.message ?? e));
  check();
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && check());
}

export async function disablePush(): Promise<PushState> {
  const sub = await (await registration()).pushManager.getSubscription().catch(() => null);
  if (sub) {
    await post("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  return pushState();
}

/** A test push to this device (or, if it isn't subscribed, to every subscribed one). */
export async function testPush(): Promise<{ sent: number }> {
  const sub = supported() && window.isSecureContext ? await (await registration()).pushManager.getSubscription().catch(() => null) : null;
  return post("/api/push/test", sub ? { endpoint: sub.endpoint } : {});
}

/** Open what a notification points at: ?task=<id> selects the task once it is in the snapshot, ?inbox=1 opens the inbox. */
function openLink(url: URL) {
  const task = url.searchParams.get("task");
  const inbox = url.searchParams.has("inbox");
  if (!task && !inbox) return;
  const go = () => {
    const tasks = useStore.getState().state?.tasks;
    if (!tasks) return false;
    if (task && tasks.some((t) => t.id === task)) useStore.getState().select({ kind: "task", id: task });
    else if (inbox || task) window.dispatchEvent(new Event("hq:open-inbox"));
    return true;
  };
  if (go()) return;
  const off = useStore.subscribe(() => go() && off());
}

/** The link this page was opened with (a tapped notification): act on it once, then tidy the address bar. */
export function openLaunchLink() {
  const url = new URL(location.href);
  if (!url.searchParams.has("task") && !url.searchParams.has("inbox")) return;
  openLink(url);
  url.searchParams.delete("task");
  url.searchParams.delete("inbox");
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
}
