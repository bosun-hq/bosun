/* Bosun PWA Service Worker: Strict allowlisted app shell cache + zero-plaintext VAPID Web Push */
const CACHE_NAME = "bosun-pwa-shell-v3";
const SHELL_ASSETS = [
  "/",
  "/manifest.webmanifest",
  "/icons/bosun-mark.svg",
  "/icons/icon-192.png",
  "/icons/badge-96.png",
];

const EXACT_STATIC_PATHS = new Set([
  "/",
  "/manifest.webmanifest",
  "/favicon.ico",
]);

const STATIC_ASSET_EXT_RE = /\.(?:js|css|svg|png|ico|woff2|webmanifest)$/i;
const FORBIDDEN_CACHE_CONTROL_DIRECTIVES = new Set(["no-store", "private"]);
const SENSITIVE_PATH_PREFIXES = [
  "/v0",
  "/v1",
  "/api",
  "/auth",
  "/ws",
  "/oauth",
  "/login",
  "/logout",
  "/session",
  "/callback",
];

function isSensitivePath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return true;
  if (pathname.includes("..") || pathname.includes("\\")) return true;
  const lower = pathname.toLowerCase();
  for (const prefix of SENSITIVE_PATH_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function isPublicStaticAssetPath(pathname) {
  if (isSensitivePath(pathname)) return false;
  if (EXACT_STATIC_PATHS.has(pathname)) return true;
  if (pathname.includes("//")) return false;
  if (pathname.startsWith("/icons/") || pathname.startsWith("/assets/")) {
    return STATIC_ASSET_EXT_RE.test(pathname);
  }
  return false;
}

function hasCacheControlDirective(headerValue, forbidden) {
  if (!headerValue || typeof headerValue !== "string") return false;
  const parts = headerValue.split(",");
  for (const rawPart of parts) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
    if (forbidden.has(name)) return true;
  }
  return false;
}

function hasPragmaNoCache(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return false;
  return headerValue
    .split(",")
    .some((token) => token.trim().toLowerCase() === "no-cache");
}

function hasVaryWildcard(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return false;
  return headerValue
    .split(",")
    .some((token) => token.trim() === "*");
}

function isCacheableRequest(req, url) {
  if (!req || req.method !== "GET") return false;
  if (!url || url.origin !== self.location.origin) return false;
  if (isSensitivePath(url.pathname)) return false;
  if (req.cache === "no-store") return false;
  if (req.headers && typeof req.headers.has === "function" && req.headers.has("authorization")) {
    return false;
  }
  return true;
}

function isCacheableResponse(req, res) {
  if (!req || !res) return false;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  if (!isCacheableRequest(req, url)) return false;
  if (res.status !== 200 || res.type !== "basic") return false;
  const headers = res.headers;
  if (!headers || typeof headers.get !== "function") return false;
  if (typeof headers.has === "function" && headers.has("set-cookie")) return false;
  if (hasCacheControlDirective(headers.get("cache-control"), FORBIDDEN_CACHE_CONTROL_DIRECTIVES)) {
    return false;
  }
  if (hasPragmaNoCache(headers.get("pragma"))) return false;
  if (hasVaryWildcard(headers.get("vary"))) return false;
  return true;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((assetPath) => {
            const req = new Request(new URL(assetPath, self.location.origin).toString(), { method: "GET" });
            return fetch(req)
              .then((res) => {
                if (isCacheableResponse(req, res)) {
                  return cache.put(assetPath, res.clone());
                }
                return undefined;
              })
              .catch(() => undefined);
          }),
        ),
      )
      .catch(() => undefined),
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
  if (!req || req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isSensitivePath(url.pathname)) return;

  // Network-first for navigation; only cache shell "/" when response passes strict cacheability guards.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          // Opening an image or the manifest by itself is a navigation too, and is not the app.
          const isPage = /^text\/html\b/i.test(res.headers.get("content-type") || "");
          if (isPage && isCacheableResponse(req, res)) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put("/", clone)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => {
          if (!isCacheableRequest(req, url)) return Response.error();
          return caches.match("/").then((cached) => cached || Response.error());
        }),
    );
    return;
  }

  // Strictly limit subresource runtime caching to allowlisted public static assets.
  if (!isPublicStaticAssetPath(url.pathname) || !isCacheableRequest(req, url)) {
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (isCacheableResponse(req, res)) {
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
      icon: "/icons/icon-192.png",
      // Android draws only the shape of the badge.
      badge: "/icons/badge-96.png",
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
