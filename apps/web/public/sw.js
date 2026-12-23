/* Bosun PWA Service Worker: App shell cache + zero-plaintext VAPID Web Push */
const CACHE_NAME = "bosun-pwa-shell-v1";
const SHELL_ASSETS = [
  "/",
  "/manifest.webmanifest",
  "/icons/bosun-mark.svg",
  "/icons/app-icon-ios.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
    ),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/v0/") || url.pathname.startsWith("/v1/") || url.pathname.startsWith("/api/")) {
    return;
  }

  // Network-first for navigation; cache-first fallback for static assets
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put("/", clone)).catch(() => undefined);
          return res;
        })
        .catch(() => caches.match("/").then((cached) => cached || Response.error())),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.ok && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => undefined);
        }
        return res;
      });
    }),
  );
});

self.addEventListener("push", (event) => {
  let payload = {
    v: 0,
    title: "Bosun",
    body: "有一项新的审批或任务更新等待处理。",
    kind: "wake",
    url: "/",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.title === "string" && parsed.title) payload.title = parsed.title;
        if (typeof parsed.body === "string" && parsed.body) payload.body = parsed.body;
        if (typeof parsed.kind === "string" && parsed.kind) payload.kind = parsed.kind;
        if (typeof parsed.url === "string" && parsed.url.startsWith("/")) payload.url = parsed.url;
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text.slice(0, 140);
    }
  }

  const tag = `bosun-${payload.kind}`;
  const urgent = payload.kind === "approval" || payload.kind === "device_join" || payload.kind === "account_recovery";
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag,
      renotify: urgent,
      icon: "/icons/app-icon-ios.svg",
      badge: "/icons/bosun-mark.svg",
      data: { url: payload.url, kind: payload.kind, v: payload.v },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/") || "/";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (new URL(client.url).origin === self.location.origin) {
          client.postMessage({ type: "bosun:navigate", url: targetUrl });
          if ("navigate" in client && typeof client.navigate === "function") {
            return client.navigate(targetUrl).then(() => client.focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
