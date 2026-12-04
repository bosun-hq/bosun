// The local renderer for interactive development previews (#249), on fakes for the stream lease and
// the loopback host. No WebView and no network: the rules are the bridge's own. The module is pure
// TypeScript, and apps/client is ignored by `bun test` (bunfig.toml), so this file lives here where
// CI's `bun test` runs it. It also passes under `nsh test` (the client's QuickJS runtime).
import { expect, test } from "bun:test";
import {
  allowsNavigation, openPreviewSession, PREVIEW_CSP, PREVIEW_LIMITS, PREVIEW_PERMISSIONS, PreviewBridge, START_PATH,
  type HostRequest, type HostResponse, type InteractivePreviewPort, type ListenerConnection,
} from "../../apps/client/src/data/preview-bridge";

const ORIGIN = "http://127.0.0.1:49152";
const TOKEN = "tok";
const text = new TextEncoder();
const bytes = (value: string) => text.encode(value);
const str = (value: Uint8Array) => new TextDecoder().decode(value);

type Call = { request: string; signal: AbortSignal; maxBytes: number };
class FakeConnection implements ListenerConnection {
  calls: Call[] = [];
  closes = 0;
  inFlight = 0;
  maxInFlight = 0;
  /** Called per exchange; the exchange waits for what it returns. */
  hold: (() => Promise<void>) | undefined;
  reply: (request: string) => string | Promise<string> | Error = () => "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\nhello";
  gate: Promise<void> | undefined;
  async exchange(request: Uint8Array, options: { maxBytes: number; signal: AbortSignal }): Promise<Uint8Array> {
    const call = { request: str(request), signal: options.signal, maxBytes: options.maxBytes };
    this.calls.push(call);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      return await this.run(call);
    } finally {
      this.inFlight -= 1;
    }
  }
  private async run(call: Call): Promise<Uint8Array> {
    const options = { signal: call.signal };
    const aborted = new Promise<never>((_, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "unavailable" })));
    });
    aborted.catch(() => {});
    if (this.gate) await Promise.race([this.gate, aborted]);
    if (this.hold) await Promise.race([this.hold(), aborted]);
    const out = await this.reply(call.request);
    if (out instanceof Error) throw out;
    return bytes(out);
  }
  close() { this.closes += 1; }
}

const bridge = (connection = new FakeConnection(), port = 3000) => {
  const value = new PreviewBridge({ connection, port, token: TOKEN });
  let stops = 0;
  value.bind(ORIGIN, () => { stops += 1; });
  return { value, connection, stops: () => stops };
};

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const get = (target: string, extra: Array<[string, string]> = [], method = "GET"): HostRequest => ({
  method, target, headers: [["host", "127.0.0.1:49152"], ["cookie", `bosun_preview_49152=${TOKEN}`], ...extra],
});
const header = (response: HostResponse, name: string) => response.headers.find(([key]) => key === name)?.[1];

test("the start URL trades the token for a cookie and nothing else reaches the listener", async () => {
  const { value, connection } = bridge();
  expect(value.url).toBe(`${ORIGIN}${START_PATH}?t=${TOKEN}`);
  const start = await value.handle({ method: "GET", target: `${START_PATH}?t=${TOKEN}`, headers: [["host", "127.0.0.1:49152"]] });
  expect(start.status).toBe(302);
  expect(header(start, "location")).toBe("/");
  expect(header(start, "set-cookie")).toBe(`bosun_preview_49152=${TOKEN}; Path=/; Max-Age=600; HttpOnly; SameSite=Strict`);
  // Another session's cookie name (another port) does not open this one.
  const foreign = await value.handle({ method: "GET", target: "/", headers: [["host", "127.0.0.1:49152"], ["cookie", `bosun_preview_49153=${TOKEN}; bosun_preview=${TOKEN}`]] });
  expect(foreign.status).toBe(403);

  const wrong = await value.handle({ method: "GET", target: `${START_PATH}?t=nope`, headers: [["host", "127.0.0.1:49152"]] });
  expect(wrong.status).toBe(403);
  const noCookie = await value.handle({ method: "GET", target: "/", headers: [["host", "127.0.0.1:49152"]] });
  expect(noCookie.status).toBe(403);
  const wrongCookie = await value.handle({ method: "GET", target: "/", headers: [["host", "127.0.0.1:49152"], ["cookie", "bosun_preview_49152=other"]] });
  expect(wrongCookie.status).toBe(403);
  expect(connection.calls.length).toBe(0);
});

test("requests for another Host, method or target never reach the listener", async () => {
  const { value, connection } = bridge();
  expect((await value.handle({ ...get("/"), headers: [["host", "evil.test"], ["cookie", `bosun_preview_49152=${TOKEN}`]] })).status).toBe(421);
  expect((await value.handle({ ...get("/"), headers: [["cookie", `bosun_preview_49152=${TOKEN}`]] })).status).toBe(421);
  expect((await value.handle(get("/", [], "POST"))).status).toBe(405);
  expect((await value.handle(get("/x", [], "DELETE"))).status).toBe(405);
  for (const target of ["http://127.0.0.1:9/", "//evil.test/x", "x", "/a b", "/a\r\nHost: x", "/a\\b", "/a#frag", `/${"a".repeat(9000)}`]) {
    expect((await value.handle(get(target))).status).toBe(400);
  }
  expect((await value.handle(get("/ws", [["upgrade", "websocket"], ["connection", "Upgrade"]]))).status).toBe(501);
  // A request that announces a body is refused even for GET; a path that is too long is refused.
  expect((await value.handle(get("/", [["content-length", "0"]]))).status).toBe(400);
  expect((await value.handle(get("/", [["transfer-encoding", "chunked"]]))).status).toBe(400);
  expect((await value.handle(get(`/${"a".repeat(PREVIEW_LIMITS.requestTarget)}`))).status).toBe(400);
  expect((await value.handle(get("/%E6%B5%8B"))).status).toBe(200);
  expect((await value.handle(get("/测试"))).status).toBe(400);
  expect(connection.calls.length).toBe(1);
  expect(value.refusals.slice(0, 3)).toEqual(["host", "host", "method"]);
});

test("the upstream request names only the listener and drops credentials, cookies and hop-by-hop headers", async () => {
  const { value, connection } = bridge(undefined, 5173);
  const response = await value.handle({ method: "GET", target: "/src/app.js?v=1", headers: [
    ["host", "127.0.0.1:49152"], ["accept", "*/*"], ["authorization", "Bearer x"], ["origin", ORIGIN],
    ["referer", `${ORIGIN}/`], ["cookie", `a=1; bosun_preview_49152=${TOKEN}; b=2`], ["x-forwarded-for", "1.2.3.4"],
    ["proxy-authorization", "x"], ["keep-alive", "timeout=5"], ["te", "trailers"],
  ] });
  expect(response.status).toBe(200);
  expect(connection.calls[0]!.request).toBe(
    "GET /src/app.js?v=1 HTTP/1.0\r\nHost: 127.0.0.1:5173\r\nConnection: close\r\nAccept-Encoding: identity\r\naccept: */*\r\n\r\n",
  );
});

test("responses are filtered, sealed by a CSP, and get an exact length", async () => {
  const { value, connection } = bridge();
  connection.reply = () => [
    "HTTP/1.0 200 OK", "Content-Type: text/html", "Refresh: 0; url=http://evil.test/", "Strict-Transport-Security: max-age=1",
    "Link: <http://evil.test/x>; rel=preload", "Set-Cookie: sid=1", `Set-Cookie: bosun_preview_49152=forged`,
    "Content-Security-Policy: default-src *", "", "<h1>hi</h1>",
  ].join("\r\n");
  const response = await value.handle(get("/"));
  expect(str(response.body)).toBe("<h1>hi</h1>");
  expect(header(response, "refresh")).toBe(undefined);
  expect(header(response, "link")).toBe(undefined);
  expect(header(response, "strict-transport-security")).toBe(undefined);
  expect(header(response, "set-cookie")).toBe(undefined);
  expect(header(response, "permissions-policy")).toBe(PREVIEW_PERMISSIONS);
  expect(response.headers.filter(([key]) => key === "content-security-policy").map(([, v]) => v)).toEqual([PREVIEW_CSP]);
  expect(header(response, "content-length")).toBe(String(response.body.length));
  // Only the bridge's policy is sent, on pages and on refusals alike; it names no data: default or wildcard.
  const refused = await value.handle(get("/", [], "POST"));
  expect(header(refused, "content-security-policy")).toBe(PREVIEW_CSP);
  expect(PREVIEW_CSP.split("; ")).toEqual([
    "default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:", "connect-src 'self'",
    "form-action 'self'", "base-uri 'self'", "object-src 'none'", "worker-src 'none'",
  ]);
});

test("unsupported framing is refused instead of guessed", async () => {
  const { value, connection } = bridge();
  const cases = [
    "HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    "HTTP/1.0 200 OK\r\nContent-Encoding: gzip\r\n\r\nx",
    "HTTP/1.0 200 OK\r\nContent-Length: 9\r\n\r\nx",
    "HTTP/1.0 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nx",
    "HTTP/1.0 200 OK\r\nBad Header\r\n\r\nx",
    "HTTP/1.0 101 Switching Protocols\r\n\r\n",
    "SSH-2.0-OpenSSH_9\r\n\r\n",
    "HTTP/1.0 200 OK\r\nContent-Type: text/html",
    `HTTP/1.0 200 OK\r\n${Array.from({ length: PREVIEW_LIMITS.responseFields + 1 }, (_, i) => `X-${i}: y`).join("\r\n")}\r\n\r\nx`,
  ];
  for (const reply of cases) {
    connection.reply = () => reply;
    const response = await value.handle(get("/"));
    expect(response.status).toBe(502);
    expect(response.headers.some(([key]) => key === "set-cookie")).toBe(false);
  }
  expect(value.refusals.length).toBe(cases.length);
});

test("transport failures map to fixed pages that echo nothing", async () => {
  const { value, connection } = bridge();
  for (const [code, status] of [["too_large", 502], ["timeout", 504], ["busy", 503], ["unavailable", 502], ["other", 502]] as const) {
    connection.reply = () => Object.assign(new Error("secret path /home/me/x"), { code });
    const response = await value.handle(get("/"));
    expect(response.status).toBe(status);
    expect(str(response.body).includes("secret")).toBe(false);
  }
});

test("every redirect is refused, whatever it points at", async () => {
  const { value, connection } = bridge();
  for (const status of [301, 302, 303, 307, 308]) {
    for (const location of ["/home", "http://localhost:3000/home", "http://localhost:6379/", "http://example.com/", "//example.com/"]) {
      connection.reply = () => `HTTP/1.0 ${status} Moved\r\nLocation: ${location}\r\n\r\n`;
      const refused = await value.handle(get("/"));
      expect(refused.status).toBe(502);
      expect(header(refused, "location")).toBe(undefined);
    }
  }
  expect(value.refusals.filter((kind) => kind === "redirect").length).toBe(25);
  // A cache validation is not a redirect.
  connection.reply = () => "HTTP/1.0 304 Not Modified\r\nETag: \"a\"\r\n\r\n";
  const cached = await value.handle(get("/", [["if-none-match", "\"a\""]]));
  expect(cached.status).toBe(304);
  expect(cached.body.length).toBe(0);
  expect(header(cached, "content-length")).toBe(undefined);
});

test("a HEAD response with a body is refused", async () => {
  const { value, connection } = bridge();
  connection.reply = () => "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\n\r\n";
  expect((await value.handle(get("/", [], "HEAD"))).status).toBe(200);
  connection.reply = () => "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\nhello";
  expect((await value.handle(get("/", [], "HEAD"))).status).toBe(502);
});

test("navigation stays on the bridge origin", () => {
  expect(allowsNavigation(`${ORIGIN}/`, ORIGIN)).toBe(true);
  expect(allowsNavigation(`${ORIGIN}/a?b#c`, ORIGIN)).toBe(true);
  expect(allowsNavigation(ORIGIN, ORIGIN)).toBe(true);
  expect(allowsNavigation("about:blank", ORIGIN)).toBe(true);
  expect(allowsNavigation("http://127.0.0.1:8124/other", ORIGIN)).toBe(false);
  expect(allowsNavigation("http://127.0.0.1:491520/", ORIGIN)).toBe(false);
  expect(allowsNavigation(`${ORIGIN}.evil.test/`, ORIGIN)).toBe(false);
  expect(allowsNavigation("https://example.com/", ORIGIN)).toBe(false);
  expect(allowsNavigation("file:///etc/hosts", ORIGIN)).toBe(false);
});

test("at most two requests are in flight and the queue is bounded", async () => {
  const connection = new FakeConnection();
  let release!: () => void;
  connection.gate = new Promise<void>((resolve) => { release = resolve; });
  const { value } = bridge(connection);
  const pending = Array.from({ length: 5 }, (_, i) => value.handle(get(`/a${i}`)));
  await settle();
  expect(connection.calls.length).toBe(PREVIEW_LIMITS.concurrent);
  release();
  const done = await Promise.all(pending);
  expect(done.every((response) => response.status === 200)).toBe(true);
  expect(connection.calls.length).toBe(5);

  const flood = bridge(Object.assign(new FakeConnection(), { gate: new Promise<void>(() => {}) }));
  const many = Array.from({ length: PREVIEW_LIMITS.concurrent + PREVIEW_LIMITS.queued + 1 }, (_, i) => flood.value.handle(get(`/${i}`)));
  await settle();
  expect((await many[many.length - 1]!).status).toBe(503);
  flood.value.close("tab");
  expect((await many[0]!).status).toBe(410);
});

test("closing tears everything down once and refuses later requests", async () => {
  const connection = new FakeConnection();
  connection.gate = new Promise<void>(() => {});
  const { value, stops } = bridge(connection);
  const reasons: string[] = [];
  value.onClose((reason) => reasons.push(reason));
  const inflight = value.handle(get("/slow"));
  const queued = value.handle(get("/queued"));
  const queued2 = value.handle(get("/queued2"));
  await settle();
  expect(connection.calls.length).toBe(2);
  value.close("selection");
  value.close("tab");
  expect(value.closed).toBe("selection");
  expect(reasons).toEqual(["selection"]);
  expect(connection.closes).toBe(1);
  expect(stops()).toBe(1);
  expect(connection.calls.every((call) => call.signal.aborted)).toBe(true);
  expect((await queued2).status).toBe(410);
  expect((await inflight).status).toBe(410);
  expect((await queued).status).toBe(410);
  expect((await value.handle(get("/after"))).status).toBe(410);
  expect(connection.calls.length).toBe(2);
  // An observer that arrives late still hears the reason.
  let late = "";
  value.onClose((reason) => { late = reason; });
  expect(late).toBe("selection");
});

test("a bridge closed while the host was starting stops the host as soon as it binds", () => {
  const connection = new FakeConnection();
  const value = new PreviewBridge({ connection, port: 1, token: TOKEN });
  value.close("disconnect");
  let stops = 0;
  value.bind(ORIGIN, () => { stops += 1; });
  expect(stops).toBe(1);
});

test("the session budget closes the bridge", async () => {
  const { value, connection } = bridge();
  connection.reply = () => "HTTP/1.0 200 OK\r\n\r\nx";
  (value as unknown as { requests: number }).requests = PREVIEW_LIMITS.sessionRequests;
  expect((await value.handle(get("/"))).status).toBe(410);
  expect(value.closed).toBe("budget");
  expect(connection.closes).toBe(1);
});

const fakePort = () => {
  const state = {
    connection: new FakeConnection(), listens: 0, hostCloses: 0, connects: [] as string[],
    onEnd: undefined as ((reason: string) => void) | undefined, handler: undefined as ((r: HostRequest) => Promise<HostResponse>) | undefined,
    failListen: false, failConnect: false,
  };
  const port: InteractivePreviewPort = {
    supports: (t) => t.threadId === "thr",
    available: async () => true,
    host: {
      async listen(handler) {
        state.listens += 1;
        if (state.failListen) throw new Error("no port");
        state.handler = handler;
        return { origin: ORIGIN, close: () => { state.hostCloses += 1; } };
      },
    },
    async connect(target, listener, onEnd) {
      if (state.failConnect) throw new Error("denied");
      state.connects.push(`${target.threadId}/${target.machineId}/${listener.listener}`);
      state.onEnd = onEnd;
      return state.connection;
    },
  };
  return { state, port };
};
const target = { threadId: "thr", machineId: "mac" };
const listener = { listener: "handle", port: 5173, expiresAt: 1 };

test("a session is bound to one listener and serves through the host", async () => {
  const { state, port } = fakePort();
  const session = await openPreviewSession(port, target, listener, { token: TOKEN });
  expect(state.connects).toEqual(["thr/mac/handle"]);
  expect(session.origin).toBe(ORIGIN);
  expect(session.url).toBe(`${ORIGIN}${START_PATH}?t=${TOKEN}`);
  const response = await state.handler!(get("/"));
  expect(response.status).toBe(200);
  expect(state.connection.calls[0]!.request.includes("Host: 127.0.0.1:5173")).toBe(true);
  expect(port.supports(target)).toBe(true);
  expect(port.supports({ ...target, threadId: "other" })).toBe(false);
  session.close("tab");
  expect(state.hostCloses).toBe(1);
  expect(state.connection.closes).toBe(1);
});

test("the lease ending closes the session, even while the host is still starting", async () => {
  const { state, port } = fakePort();
  const session = await openPreviewSession(port, target, listener, { token: TOKEN });
  state.onEnd!("revoked");
  expect(session.closed).toBe("lease");
  expect(state.hostCloses).toBe(1);

  const early = fakePort();
  const original = early.port.connect.bind(early.port);
  early.port.connect = async (t, l, onEnd) => {
    const connection = await original(t, l, onEnd);
    onEnd("gone");
    return connection;
  };
  const closed = await openPreviewSession(early.port, target, listener, { token: TOKEN });
  expect(closed.closed).toBe("lease");
  expect(early.state.hostCloses).toBe(1);
});

test("a failed open releases the lease", async () => {
  const listen = fakePort();
  listen.state.failListen = true;
  await expect(openPreviewSession(listen.port, target, listener)).rejects.toThrow("no port");
  expect(listen.state.connection.closes).toBe(1);
  const connect = fakePort();
  connect.state.failConnect = true;
  await expect(openPreviewSession(connect.port, target, listener)).rejects.toThrow("denied");
  expect(connect.state.listens).toBe(0);
});

test("a HEAD response reports the length the GET would have", async () => {
  const { value, connection } = bridge();
  connection.reply = () => "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1234\r\n\r\n";
  const head = await value.handle(get("/", [], "HEAD"));
  expect(head.body.length).toBe(0);
  expect(header(head, "content-length")).toBe("1234");
  connection.reply = () => "HTTP/1.0 200 OK\r\n\r\n";
  expect(header(await value.handle(get("/", [], "HEAD")), "content-length")).toBe(undefined);
});

test("the response size bound reaches the connection", async () => {
  const { value, connection } = bridge();
  await value.handle(get("/"));
  expect(connection.calls[0]!.maxBytes).toBe(PREVIEW_LIMITS.responseBytes);
});

test("the host dropping a connection cancels its exchange", async () => {
  const { value, connection } = bridge();
  const controller = new AbortController();
  connection.hold = () => new Promise<void>(() => {});
  const pending = value.handle({ ...get("/slow"), signal: controller.signal });
  await settle();
  expect(connection.calls[0]!.signal.aborted).toBe(false);
  controller.abort();
  await pending;
  expect(connection.calls[0]!.signal.aborted).toBe(true);
  expect(value.closed).toBe(undefined);
});

test("a released slot goes to the oldest waiter, never to a newcomer", async () => {
  const { value, connection } = bridge();
  const releases: Array<() => void> = [];
  connection.hold = () => new Promise<void>((resolve) => { releases.push(resolve); });
  const all = [value.handle(get("/r1")), value.handle(get("/r2")), value.handle(get("/r3"))];
  await settle();
  expect(connection.calls.length).toBe(2);
  releases[0]!();
  // Newcomers arrive on every microtask turn around the release, including the one between the
  // release and the waiter resuming. None may start while two requests are in flight.
  for (let i = 0; i < 30; i++) {
    all.push(value.handle(get(`/n${i}`)));
    await Promise.resolve();
  }
  expect(connection.calls.map((call) => call.request.split(" ")[1])).toEqual(["/r1", "/r2", "/r3"]);
  expect(connection.maxInFlight).toBe(2);
  for (let i = 0; i < 60; i++) { releases.forEach((release) => release()); await settle(); }
  await Promise.all(all);
  expect(connection.maxInFlight).toBe(2);
  expect(connection.calls.length).toBe(33);
});

test("the session byte budget closes the bridge", async () => {
  const { value, connection } = bridge();
  (value as unknown as { bytes: number }).bytes = PREVIEW_LIMITS.sessionBytes;
  expect((await value.handle(get("/"))).status).toBe(410);
  expect(value.closed).toBe("budget");
  expect(connection.calls.length).toBe(0);
});

test("queued or concurrent responses cannot spend the last session bytes twice", async () => {
  const { value, connection } = bridge();
  const response = "HTTP/1.0 200 OK\r\n\r\nx";
  const remaining = bytes(response).length;
  (value as unknown as { bytes: number }).bytes = PREVIEW_LIMITS.sessionBytes - remaining;
  connection.reply = () => response;
  let release!: () => void;
  connection.gate = new Promise<void>(resolve => { release = resolve; });

  const requests = ["/first", "/second", "/queued"].map(target => value.handle(get(target)));
  await settle();
  expect(connection.calls).toHaveLength(2);
  release();
  const replies = await Promise.all(requests);

  expect(replies.map(reply => reply.status)).toEqual([200, 410, 410]);
  expect(connection.calls.map(call => call.maxBytes)).toEqual([remaining, remaining]);
  expect(value.closed).toBe("budget");
  expect(connection.closes).toBe(1);
});

test("a queued exchange stays unopened after the last response exhausts the budget", async () => {
  const { value, connection } = bridge();
  const response = "HTTP/1.0 200 OK\r\n\r\nx";
  (value as unknown as { bytes: number }).bytes = PREVIEW_LIMITS.sessionBytes - bytes(response).length;
  connection.reply = () => response;
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const slow = new Promise<void>(() => {});
  connection.hold = () => connection.calls.length === 1 ? first : slow;

  const requests = ["/first", "/slow", "/queued"].map(target => value.handle(get(target)));
  try {
    await settle();
    release();
    expect((await requests[0]!).status).toBe(200);
    await settle();
    expect(connection.calls).toHaveLength(2);
    expect(value.closed).toBe("budget");
    expect((await requests[1]!).status).toBe(410);
    expect((await requests[2]!).status).toBe(410);
  } finally {
    value.close("tab");
  }
});

// The §5.8.1 refusal list, one case per item. Popups and new windows cannot be refused by the bridge
// (they are a renderer matter; PreviewFrame opens none and the spike marks them unmeasured).
test("§5.8.1: WebSocket and protocol upgrades are refused", async () => {
  const { value, connection } = bridge();
  for (const extra of [[["upgrade", "websocket"]], [["connection", "keep-alive, Upgrade"]], [["upgrade", "h2c"], ["connection", "upgrade"]]] as Array<Array<[string, string]>>) {
    expect((await value.handle(get("/socket", extra))).status).toBe(501);
  }
  connection.reply = () => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n";
  expect((await value.handle(get("/socket"))).status).toBe(502);
  expect(connection.calls.length).toBe(1);
});

test("§5.8.1: downloads are not offered and no default allows data: or blob: loads", async () => {
  const { value, connection } = bridge();
  connection.reply = () => "HTTP/1.0 200 OK\r\nContent-Type: application/zip\r\nContent-Disposition: attachment; filename=a.zip\r\n\r\nPK";
  const response = await value.handle(get("/a.zip"));
  expect(header(response, "content-disposition")).toBe(undefined);
  const directives = new Map(PREVIEW_CSP.split("; ").map((part) => [part.split(" ")[0]!, part]));
  expect(directives.get("default-src")).toBe("default-src 'self'");
  // data: and blob: are limited to media that bundlers inline; scripts, styles, frames and connections never get them.
  for (const name of ["script-src", "style-src", "connect-src", "worker-src", "object-src", "form-action", "base-uri"]) {
    expect(/data:|blob:/.test(directives.get(name) ?? "")).toBe(false);
  }
  expect(directives.has("frame-src")).toBe(false); // falls back to default-src 'self'
});

test("§5.8.1: file:, data:, blob:, javascript: and other-origin navigation is refused", () => {
  for (const url of [
    "file:///etc/hosts", "data:text/html,<p>x</p>", `blob:${ORIGIN}/00000000-0000-0000-0000-000000000000`,
    "javascript:alert(1)", "about:srcdoc", "ftp://127.0.0.1/", "http://127.0.0.1:49153/", "http://[::1]:49152/",
    "http://localhost:49152/", "https://127.0.0.1:49152/", `${ORIGIN}@evil.test/`,
  ]) {
    expect(allowsNavigation(url, ORIGIN)).toBe(false);
  }
});

test("§5.8.1: the upstream Host is fixed and another authority is refused", async () => {
  const { value, connection } = bridge(undefined, 5173);
  // The request cannot choose another port, another host or a forwarded authority.
  for (const host of ["127.0.0.1:5174", "127.0.0.1:5173", "localhost:49152", "[::1]:49152"]) {
    expect((await value.handle({ ...get("/"), headers: [["host", host], ["cookie", "bosun_preview_49152=tok"]] })).status).toBe(421);
  }
  expect((await value.handle(get("http://127.0.0.1:5174/"))).status).toBe(400);
  expect((await value.handle(get("/", [["x-forwarded-host", "evil.test"], ["forwarded", "host=evil.test"]]))).status).toBe(200);
  expect(connection.calls.length).toBe(1);
  expect(connection.calls[0]!.request).toBe(
    "GET / HTTP/1.0\r\nHost: 127.0.0.1:5173\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n",
  );
});

test("dot segments and encoded dots in the path are refused, ordinary dots are not", async () => {
  const { value, connection } = bridge();
  for (const target of ["/a/../b", "/a/./b", "/..", "/.", "/a/%2e%2e/b", "/%2E/x", "/a/.%2e/b", "/a/%2e./b", "/x%00y"]) {
    expect((await value.handle(get(target))).status).toBe(400);
  }
  expect(connection.calls.length).toBe(0);
  for (const target of ["/a.b/c", "/.well-known/x", "/a/b..c", "/x?next=../y", "/...", "/a/%2e%2e%2e/b"]) {
    expect((await value.handle(get(target))).status).toBe(200);
  }
});

test("204 and 304 carry no Content-Length", async () => {
  const { value, connection } = bridge();
  for (const status of ["204 No Content", "304 Not Modified"]) {
    connection.reply = () => `HTTP/1.0 ${status}\r\nETag: "a"\r\n\r\n`;
    const response = await value.handle(get("/", [["if-none-match", "\"a\""]]));
    expect(response.headers.some(([key]) => key === "content-length")).toBe(false);
    expect(response.body.length).toBe(0);
  }
});

test("a queued request whose connection drops leaves the queue and never reaches the listener", async () => {
  const { value, connection } = bridge();
  const releases: Array<() => void> = [];
  connection.hold = () => new Promise<void>((resolve) => { releases.push(resolve); });
  const running = [value.handle(get("/a")), value.handle(get("/b"))];
  await settle();
  const controller = new AbortController();
  const queued = value.handle({ ...get("/queued"), signal: controller.signal });
  const behind = value.handle(get("/behind"));
  await settle();
  expect(connection.calls.length).toBe(2);
  controller.abort();
  // It answers at once, while both slots are still busy.
  expect((await queued).status).toBe(408);
  // A request that arrives already aborted is not queued at all.
  const late = new AbortController();
  late.abort();
  expect((await value.handle({ ...get("/late"), signal: late.signal })).status).toBe(408);
  while (releases.length < 3) { releases.forEach((release) => release()); await settle(); }
  releases.forEach((release) => release());
  await Promise.all([...running, behind]);
  expect(connection.calls.map((call) => call.request.split(" ")[1])).toEqual(["/a", "/b", "/behind"]);
  expect(connection.maxInFlight).toBe(2);
});
