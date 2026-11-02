/* Headquarters service worker: phone notifications only (Web Push from HQ, apps/hq/src/push.ts).
 * It deliberately has no fetch handler and caches nothing: the UI, /api and /ws always go to the network,
 * so the dev server's hot reload and HQ's live state are never shadowed by a stale copy. */
const VERSION = "hq-sw-2";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// payload from HQ: { title, body?, tag, url, level? }
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Headquarters";
  const urgent = data.level === "error" || data.level === "decision";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag || undefined,
      renotify: !!data.tag, // a replacement for an earlier one (same task) still buzzes
      requireInteraction: data.level === "decision",
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png", // Android shows only its alpha: a white silhouette on transparency
      data: { url: data.url || "/", version: VERSION },
      ...(urgent ? { vibrate: [120, 60, 120] } : {}),
    }),
  );
});

// tap: bring an open HQ window forward and point it at the task or inbox, else open one there
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // the UI listens for hq-open (apps/web/src/push.ts); the sign-in page doesn't, so it doesn't count
      const hq = windows.find((w) => {
        const u = new URL(w.url);
        return u.origin === self.location.origin && !u.pathname.startsWith("/login");
      });
      if (hq) {
        await hq.focus();
        hq.postMessage({ type: "hq-open", url });
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
