import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SW_PATH = resolve(__dirname, "../public/sw.js");
const SW_SOURCE = readFileSync(SW_PATH, "utf8");
const ORIGIN = "https://app.bosun.test";

interface MockResponseInit {
  status?: number;
  type?: ResponseType;
  headers?: Record<string, string>;
  body?: string;
}

class MockHeaders {
  private readonly map = new Map<string, string>();
  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) {
      this.map.set(k.toLowerCase(), v);
    }
  }
  get(name: string): string | null {
    return this.map.get(name.toLowerCase()) ?? null;
  }
  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }
}

class MockResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly type: ResponseType;
  readonly headers: MockHeaders;
  readonly bodyText: string;

  constructor(body = "", init: MockResponseInit = {}) {
    this.bodyText = body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.type = init.type ?? "basic";
    this.headers = new MockHeaders(init.headers);
  }

  clone(): MockResponse {
    const hdrs: Record<string, string> = {};
    for (const key of ["cache-control", "pragma", "vary", "set-cookie", "content-type"]) {
      const val = this.headers.get(key);
      if (val !== null) hdrs[key] = val;
    }
    return new MockResponse(this.bodyText, { status: this.status, type: this.type, headers: hdrs });
  }

  static error(): MockResponse {
    return new MockResponse("", { status: 0, type: "error" });
  }
}

class MockRequest {
  readonly url: string;
  readonly method: string;
  readonly mode: string;
  readonly cache: string;
  readonly headers: MockHeaders;

  constructor(
    input: string,
    init: { method?: string; mode?: string; cache?: string; headers?: Record<string, string> } = {},
  ) {
    this.url = new URL(input, ORIGIN).toString();
    this.method = (init.method ?? "GET").toUpperCase();
    this.mode = init.mode ?? "same-origin";
    this.cache = init.cache ?? "default";
    this.headers = new MockHeaders(init.headers);
  }
}

function createSwHarness(
  fetchResponder: (req: MockRequest) => Promise<MockResponse>,
  initialCaches: Record<string, Record<string, MockResponse>> = {},
) {
  const store = new Map<string, Map<string, MockResponse>>();
  for (const [cacheName, entries] of Object.entries(initialCaches)) {
    const m = new Map<string, MockResponse>();
    for (const [k, v] of Object.entries(entries)) {
      m.set(new URL(k, ORIGIN).toString(), v);
    }
    store.set(cacheName, m);
  }

  const putCalls: Array<{ cacheName: string; key: string; response: MockResponse }> = [];
  const deletedCaches: string[] = [];

  const normalizeKey = (reqOrUrl: string | MockRequest) =>
    new URL(typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url, ORIGIN).toString();

  const cachesMock = {
    async open(name: string) {
      let bucket = store.get(name);
      if (!bucket) {
        bucket = new Map();
        store.set(name, bucket);
      }
      return {
        async put(reqOrUrl: string | MockRequest, res: MockResponse) {
          const key = normalizeKey(reqOrUrl);
          bucket!.set(key, res);
          putCalls.push({ cacheName: name, key, response: res });
        },
        async match(reqOrUrl: string | MockRequest) {
          return bucket!.get(normalizeKey(reqOrUrl));
        },
      };
    },
    async match(reqOrUrl: string | MockRequest) {
      const key = normalizeKey(reqOrUrl);
      for (const bucket of store.values()) {
        const hit = bucket.get(key);
        if (hit) return hit;
      }
      return undefined;
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name: string) {
      deletedCaches.push(name);
      return store.delete(name);
    },
  };

  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const selfMock: Record<string, unknown> = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener(type: string, cb: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    skipWaiting() {
      return Promise.resolve();
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
      openWindow: () => Promise.resolve(null),
    },
    registration: {
      showNotification: () => Promise.resolve(),
    },
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: (input: string | MockRequest) => {
      const req = input instanceof MockRequest ? input : new MockRequest(input);
      return fetchResponder(req);
    },
    Request: MockRequest,
    Response: MockResponse,
    Headers: MockHeaders,
    URL,
    Promise,
    Set,
    Map,
  });

  vm.runInContext(SW_SOURCE, context, { filename: SW_PATH });

  const dispatchLifecycle = async (type: "install" | "activate") => {
    const waits: Promise<unknown>[] = [];
    for (const cb of listeners.get(type) ?? []) {
      cb({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    await Promise.all(waits);
  };

  const dispatchFetch = async (req: MockRequest) => {
    const holder: { promise: Promise<MockResponse> | null } = { promise: null };
    for (const cb of listeners.get("fetch") ?? []) {
      cb({
        request: req,
        respondWith: (p: Promise<MockResponse>) => {
          holder.promise = p;
        },
      });
    }
    const response: MockResponse | null = holder.promise ? await holder.promise : null;
    // Allow fire-and-forget cache.put microtasks to flush before assertions.
    await new Promise(r => setTimeout(r, 10));
    return { intercepted: holder.promise !== null, response };
  };

  return { store, putCalls, deletedCaches, dispatchLifecycle, dispatchFetch };
}

describe("apps/web/public/sw.js runtime cache security", () => {
  it("evicts legacy bosun-pwa-shell-v1 cache on activate", async () => {
    const h = createSwHarness(
      async () => new MockResponse("ok"),
      { "bosun-pwa-shell-v1": { "/": new MockResponse("stale") } },
    );
    await h.dispatchLifecycle("activate");
    expect(h.deletedCaches).toContain("bosun-pwa-shell-v1");
    expect(h.store.has("bosun-pwa-shell-v1")).toBe(false);
  });

  it("NEVER caches Cache-Control: no-store responses on navigation or subresource fetches", async () => {
    const h = createSwHarness(async (req) => {
      if (req.mode === "navigate") {
        return new MockResponse("<html>secret</html>", {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      }
      return new MockResponse("console.log('sensitive')", {
        status: 200,
        headers: { "Cache-Control": "public, NO-STORE, max-age=0" },
      });
    });

    const nav = await h.dispatchFetch(new MockRequest(`${ORIGIN}/`, { mode: "navigate" }));
    expect(nav.intercepted).toBe(true);
    expect(nav.response?.status).toBe(200);
    expect(h.putCalls).toHaveLength(0);

    const asset = await h.dispatchFetch(new MockRequest(`${ORIGIN}/assets/index-abc.js`));
    expect(asset.intercepted).toBe(true);
    expect(asset.response?.status).toBe(200);
    expect(h.putCalls).toHaveLength(0);
  });

  it("NEVER caches private, Pragma: no-cache, Vary: *, Set-Cookie, non-200, non-basic, Authorization, or req.cache=no-store responses", async () => {
    const cases: Array<{ label: string; req: MockRequest; res: MockResponse }> = [
      {
        label: "Cache-Control: private",
        req: new MockRequest(`${ORIGIN}/assets/app-1.js`),
        res: new MockResponse("js", { headers: { "Cache-Control": "private, max-age=60" } }),
      },
      {
        label: "Cache-Control: Private=\"Set-Cookie\"",
        req: new MockRequest(`${ORIGIN}/assets/app-2.js`),
        res: new MockResponse("js", { headers: { "Cache-Control": 'Private="Set-Cookie"' } }),
      },
      {
        label: "Pragma: no-cache",
        req: new MockRequest(`${ORIGIN}/assets/app-3.js`),
        res: new MockResponse("js", { headers: { Pragma: "no-cache" } }),
      },
      {
        label: "Vary: *",
        req: new MockRequest(`${ORIGIN}/assets/app-4.js`),
        res: new MockResponse("js", { headers: { Vary: "Accept-Encoding, *" } }),
      },
      {
        label: "Set-Cookie header",
        req: new MockRequest(`${ORIGIN}/assets/app-5.js`),
        res: new MockResponse("js", { headers: { "Set-Cookie": "sid=abc; HttpOnly" } }),
      },
      {
        label: "206 Partial Content",
        req: new MockRequest(`${ORIGIN}/assets/app-6.js`),
        res: new MockResponse("js", { status: 206 }),
      },
      {
        label: "302 Redirect",
        req: new MockRequest(`${ORIGIN}/assets/app-7.js`),
        res: new MockResponse("", { status: 302 }),
      },
      {
        label: "non-basic response type",
        req: new MockRequest(`${ORIGIN}/assets/app-8.js`),
        res: new MockResponse("js", { status: 200, type: "cors" }),
      },
      {
        label: "Authorization header on request",
        req: new MockRequest(`${ORIGIN}/assets/app-9.js`, { headers: { Authorization: "Bearer tok" } }),
        res: new MockResponse("js", { status: 200 }),
      },
      {
        label: "request cache: no-store",
        req: new MockRequest(`${ORIGIN}/assets/app-10.js`, { cache: "no-store" }),
        res: new MockResponse("js", { status: 200 }),
      },
      {
        label: "navigation with Set-Cookie",
        req: new MockRequest(`${ORIGIN}/`, { mode: "navigate" }),
        res: new MockResponse("<html></html>", { status: 200, headers: { "Set-Cookie": "sid=1" } }),
      },
      {
        label: "navigation with Cache-Control: private",
        req: new MockRequest(`${ORIGIN}/`, { mode: "navigate" }),
        res: new MockResponse("<html></html>", { status: 200, headers: { "Cache-Control": "private" } }),
      },
    ];

    for (const tc of cases) {
      const h = createSwHarness(async () => tc.res);
      await h.dispatchFetch(tc.req);
      expect(h.putCalls, tc.label).toHaveLength(0);
    }
  });

  it("NEVER intercepts or caches sensitive endpoints or non-static arbitrary same-origin paths", async () => {
    const forbiddenPaths = [
      "/api/account/me",
      "/v0/relay/status",
      "/v1/devices",
      "/auth/callback",
      "/ws",
      "/secret-export",
      "/downloads/backup.json",
      "/assets/leaked-data.json",
      "/assets/report.html",
      "/assets/../secret.js",
    ];

    const h = createSwHarness(async () => new MockResponse("sensitive", { status: 200 }));
    for (const path of forbiddenPaths) {
      const result = await h.dispatchFetch(new MockRequest(`${ORIGIN}${path}`));
      expect(result.intercepted, path).toBe(false);
    }
    expect(h.putCalls).toHaveLength(0);

    // Sensitive navigation paths (e.g. /auth/callback) are also bypassed completely
    const authNav = await h.dispatchFetch(new MockRequest(`${ORIGIN}/auth/callback`, { mode: "navigate" }));
    expect(authNav.intercepted).toBe(false);
    expect(h.putCalls).toHaveLength(0);
  });

  it("caches allowlisted public static assets and clean 200 navigation responses under bosun-pwa-shell-v3", async () => {
    const h = createSwHarness(async (req) => {
      return new MockResponse(`body:${new URL(req.url).pathname}`, {
        status: 200,
        type: "basic",
        headers: { "Cache-Control": "public, max-age=31536000, immutable", "Content-Type": "text/html; charset=utf-8" },
      });
    });

    const allowedAssets = [
      "/assets/index-abc.js",
      "/assets/app-123.css",
      "/icons/bosun-mark.svg",
      "/manifest.webmanifest",
    ];

    for (const path of allowedAssets) {
      const result = await h.dispatchFetch(new MockRequest(`${ORIGIN}${path}`));
      expect(result.intercepted, path).toBe(true);
      expect(result.response?.status, path).toBe(200);
    }

    const nav = await h.dispatchFetch(new MockRequest(`${ORIGIN}/`, { mode: "navigate" }));
    expect(nav.intercepted).toBe(true);
    expect(nav.response?.status).toBe(200);

    expect(h.putCalls.every(c => c.cacheName === "bosun-pwa-shell-v3")).toBe(true);
    expect(h.putCalls.map(c => new URL(c.key).pathname)).toEqual([
      "/assets/index-abc.js",
      "/assets/app-123.css",
      "/icons/bosun-mark.svg",
      "/manifest.webmanifest",
      "/",
    ]);
  });

  it("never intercepts the server's own paths, whatever the response headers say", async () => {
    const h = createSwHarness(async () => new MockResponse("{}", { headers: { "Cache-Control": "public, max-age=600" } }));
    for (const path of ["/api", "/api/auth/session", "/v0/auth/oauth/start", "/v1/x", "/ws", "/auth/x.js", "/oauth/callback", "/API/x"]) {
      for (const mode of ["same-origin", "navigate"]) {
        const result = await h.dispatchFetch(new MockRequest(`${ORIGIN}${path}`, { mode }));
        expect(result.intercepted, `${mode} ${path}`).toBe(false);
      }
    }
    expect(h.putCalls).toHaveLength(0);
  });

  it("keeps only a page as the offline shell, and answers a route with it when offline", async () => {
    let online = true;
    const h = createSwHarness(async (req) => {
      if (!online) throw new TypeError("offline");
      const type = req.url.endsWith(".png") ? "image/png" : "text/html";
      return new MockResponse(type, { headers: { "Content-Type": type } });
    });
    await h.dispatchFetch(new MockRequest(`${ORIGIN}/`, { mode: "navigate" }));
    await h.dispatchFetch(new MockRequest(`${ORIGIN}/icons/icon-512.png`, { mode: "navigate" }));
    expect(h.putCalls.map(call => call.response.bodyText)).toEqual(["text/html"]);
    online = false;
    const offline = await h.dispatchFetch(new MockRequest(`${ORIGIN}/thread/abc`, { mode: "navigate" }));
    expect(offline.response?.bodyText).toBe("text/html");
  });
});
