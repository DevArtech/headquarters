/* Phone notifications and incoming shares. Ordinary pages and API requests always use the network. */
const VERSION = "hq-sw-3";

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


// Receive Android shares locally first, so signing in or a server restart cannot lose the draft.
// This cache contains drafts only; it never caches the application or API responses.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname !== "/share-target" || event.request.method !== "POST") return;
  event.respondWith((async () => {
    try {
      const limit = 201 * 1024 * 1024; // one shared batch: HQ's per-upload limit (apps/hq/src/attachments.ts)
      if (Number(event.request.headers.get("content-length")) > limit) throw new Error("size");
      const bytes = await event.request.arrayBuffer();
      if (bytes.byteLength > limit) throw new Error("size");
      const id = crypto.randomUUID();
      const cache = await caches.open("hq-share-drafts-v1");
      await cache.put(new URL("/share-drafts/" + id, self.location.origin), new Response(bytes, {
        headers: { "content-type": event.request.headers.get("content-type") || "multipart/form-data" },
      }));
      return Response.redirect(new URL("/?share=" + id, self.location.origin), 303);
    } catch {
      return Response.redirect(new URL("/?shareError=1", self.location.origin), 303);
    }
  })());
});
