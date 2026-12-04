// Local renderer for a thread-owned development preview (docs/protocol.md §5.8.1).
// A loopback HTTP listener in the client process (a Rust module, not part of this change) hands each
// request to `PreviewBridge.handle`. The bridge scopes it to exactly one selected listener, forwards
// it as HTTP/1.0 over that listener's authorized stream, and returns a filtered response for the
// WebView. Pure TypeScript: nothing here touches the network, a WebView or a timer, so every rule
// below is unit-tested (PreviewBridge.test.ts).
import { portHandle, ProtocolError } from "@bosun/protocol";
import type { DevelopmentPorts, DevelopmentPortTarget, DiscoveredListener } from "./server-discovery";

/** One §5.8.1 preview lease for one verified listener. The implementation owns the frames:
 * `port_preview_start` when it is created, `port_preview_connect` per exchange, `port_preview_close` on close. */
export interface ListenerConnection {
  /** Present only after a signed, verified §5.8.1 start reply. */
  readonly hostFamily?: "ipv4" | "ipv6";
  /** Sends `request` over a stream bound to the listener and resolves with the raw response bytes
   * once the peer half-closes. Rejects with a ProtocolError-style `code` (`too_large`, `timeout`,
   * `unavailable`, `busy`) when it cannot. Aborting `signal` closes the stream it uses. */
  exchange(request: Uint8Array, options: { maxBytes: number; signal: AbortSignal }): Promise<Uint8Array>;
  /** Releases the lease and every stream. Idempotent. */
  close(): void;
}

export type HostRequest = {
  method: string;
  /** The request target exactly as received, never normalized by the host. */
  target: string;
  /** Header names lower-cased, values untouched, in arrival order. */
  headers: ReadonlyArray<readonly [string, string]>;
  /** Aborted by the host when the WebView drops this connection, so a pending exchange is cancelled. */
  signal?: AbortSignal;
};
export type HostResponse = { status: number; headers: ReadonlyArray<readonly [string, string]>; body: Uint8Array };

/** The loopback HTTP listener. It binds 127.0.0.1 on an ephemeral port and serves one connection
 * at a time per request; `close` stops accepting and drops open connections. */
export interface LoopbackHost {
  listen(handler: (request: HostRequest) => Promise<HostResponse>): Promise<{ origin: string; close(): void }>;
}

/** The optional data-source port that turns the preview tab interactive. A source without it keeps
 * the bounded HTTP text snapshot. */
export interface InteractivePreviewPlatform {
  host: LoopbackHost;
  /** Only a trusted native adapter enforcing all of §5.8.1 may supply this. This includes preflight
   * navigation and resource interception, separate storage, and refusing popups, downloads and device APIs. */
  renderer?: { readonly enforcesPreviewBoundary: true; available(): Promise<boolean> };
}

export interface InteractivePreviewPort {
  readonly host: LoopbackHost;
  /** Whether this selection can be interactive: the verified writer advertises
   * `developmentPortPreviews` (§5.8.1) and the platform can hold the renderer boundary. Decided once at
   * selection; a preview never switches modes. */
  supports(target: DevelopmentPortTarget): boolean;
  /** The verified platform renderer's asynchronous readiness check. Decided once at selection. */
  available(): Promise<boolean>;
  /** Opens a lease for exactly `listener` of the selected thread's current writer. `onEnd` runs once
   * when the lease ends from the other side (disconnect, writer change, revocation, expiry). */
  connect(target: DevelopmentPortTarget, listener: DiscoveredListener, onEnd: (reason: string) => void): Promise<ListenerConnection>;
}

export type CloseReason = "tab" | "selection" | "disconnect" | "lease" | "budget" | "host" | "error";

export const START_PATH = "/__bosun_preview/start";
const RENDERER_HEADER = "x-bosun-preview-token";
const COOKIE_PREFIX = "bosun_preview_";
/** The cookie lives at most as long as a lease (§5.8.1: 10 minutes). */
const COOKIE_MAX_AGE = 600;
export const PREVIEW_LIMITS = {
  /** One response, headers included. At 8 KiB per round trip a larger body is slow in any case. */
  responseBytes: 4 * 1024 * 1024,
  /** §5.8.1: path and query 4 KiB combined, request line 4,352 bytes; response head 16 KiB, 64 fields. */
  requestTarget: 4096,
  requestLine: 4352,
  responseHead: 16 * 1024,
  responseFields: 64,
  concurrent: 2, // §5.8 allows two streams per client.
  queued: 32,
  sessionBytes: 64 * 1024 * 1024,
  sessionRequests: 1_000,
} as const;

// Every response carries this policy and only this policy: the page's own Content-Security-Policy is
// dropped with the other upstream headers (PASS_RESPONSE), so what a page may load is decided here.
// Scripts, styles, frames, forms, fetch and workers stay on the bridge origin; images and fonts may be
// inline data: or blob: (bundlers inline small assets), nothing else may. No workers at all: a
// service worker needs a same-origin script URL, and `worker-src` cannot tell it from a dedicated one.
export const PREVIEW_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "worker-src 'none'",
].join("; ");
// Camera, microphone, location and the other device APIs are never offered to a preview.
export const PREVIEW_PERMISSIONS = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), " +
  "bluetooth=(), display-capture=(), clipboard-read=(), clipboard-write=(), fullscreen=()";

const refusalText: Record<string, string> = {
  start: "预览会话无效。",
  host: "请求来源不被允许。",
  method: "预览只支持 GET 和 HEAD 请求。",
  target: "请求地址不被允许。",
  upgrade: "预览不支持 WebSocket 或协议升级。",
  redirect: "预览不跟随重定向。",
  unsupported_response: "此服务器的响应无法显示。",
  too_large: "此响应超过预览大小上限。",
  unavailable: "无法从此服务器获取内容。",
  timeout: "服务器响应超时。",
  busy: "预览请求过多，请稍后重试。",
  closed: "预览已关闭。",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class Refusal extends Error {
  constructor(readonly kind: string, readonly status: number) { super(kind); }
}

const page = (status: number, kind: string, extra: ReadonlyArray<readonly [string, string]> = []): HostResponse => ({
  status,
  headers: [
    ["content-type", "text/html; charset=utf-8"],
    ["cache-control", "no-store"],
    ["content-security-policy", PREVIEW_CSP],
    ["x-content-type-options", "nosniff"],
    ["permissions-policy", PREVIEW_PERMISSIONS],
    ...extra,
  ],
  body: encoder.encode(`<!doctype html><meta charset="utf-8"><title>Bosun</title><p>${refusalText[kind] ?? refusalText.unavailable}</p>`),
});

function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** What a WebView navigation may load: the bridge origin only. Everything else is cancelled by the
 * pane (a host-level capability grant cannot tell two ports of 127.0.0.1 apart). */
export function allowsNavigation(url: string, origin: string): boolean {
  if (url === "about:blank") return true;
  return !/[\\\x00-\x20\x7f]/.test(url) && (url === origin || url.startsWith(`${origin}/`));
}

type Parsed = { status: number; headers: Array<[string, string]>; body: Uint8Array; length: number | undefined };

function indexOfHeadEnd(bytes: Uint8Array): number {
  for (let i = 3; i < bytes.length && i < PREVIEW_LIMITS.responseHead + 4; i++) {
    if (bytes[i] === 10 && bytes[i - 1] === 13 && bytes[i - 2] === 10 && bytes[i - 3] === 13) return i - 3;
  }
  return -1;
}

/** Strict HTTP/1.x response parsing. Chunked bodies and content codings cannot occur for an HTTP/1.0
 * request with `Accept-Encoding: identity`, so a response that has them is refused, not guessed. */
export function parseResponse(bytes: Uint8Array, method: string): Parsed {
  const end = indexOfHeadEnd(bytes);
  if (end < 0) throw new Refusal("unsupported_response", 502);
  let head: string;
  try { head = decoder.decode(bytes.subarray(0, end)); }
  catch { throw new Refusal("unsupported_response", 502); }
  const [statusLine, ...lines] = head.split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(statusLine ?? "");
  const status = match ? Number(match[1]) : 0;
  if (status < 200 || status > 599) throw new Refusal("unsupported_response", 502);
  if (lines.length > PREVIEW_LIMITS.responseFields) throw new Refusal("unsupported_response", 502);
  const headers: Array<[string, string]> = [];
  for (const line of lines) {
    const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!field || /[^\x09\x20-\x7e]/.test(field[2]!)) throw new Refusal("unsupported_response", 502);
    headers.push([field[1]!.toLowerCase(), field[2]!]);
  }
  const one = (name: string): string | undefined => {
    const values = headers.filter(([key]) => key === name).map(([, value]) => value);
    if (values.length > 1) throw new Refusal("unsupported_response", 502);
    return values[0];
  };
  if (/[\x00-\x1f\x7f]/.test(statusLine ?? "") || one("upgrade") !== undefined ||
      one("connection")?.split(",").some(token => token.trim().toLowerCase() === "upgrade")) {
    throw new Refusal("unsupported_response", 502);
  }
  one("content-type");
  const coding = one("content-encoding")?.toLowerCase();
  if (one("transfer-encoding") !== undefined || (coding !== undefined && coding !== "identity")) {
    throw new Refusal("unsupported_response", 502);
  }
  const body = bytes.subarray(end + 4);
  const length = one("content-length");
  const bodiless = method === "HEAD" || status === 204 || status === 205 || status === 304;
  if (bodiless && body.length > 0) throw new Refusal("unsupported_response", 502);
  if (length !== undefined && (!/^\d{1,10}$/.test(length) || (!bodiless && Number(length) !== body.length))) {
    throw new Refusal("unsupported_response", 502);
  }
  return { status, headers, body: bodiless ? new Uint8Array(0) : body, length: length === undefined ? undefined : Number(length) };
}

// No credentials, cookies, proxy or hop-by-hop headers (§5.8.1).
export const PREVIEW_REQUEST_HEADERS = ["accept", "accept-language", "if-none-match", "if-modified-since", "range", "if-range", "user-agent"];
const PASS_RESPONSE = ["content-type", "cache-control", "etag", "last-modified", "expires", "content-language",
  "accept-ranges", "content-range", "vary"];

/** The bridge's own session cookie. It is never forwarded: page cookies do not reach the writer either. */
function sessionToken(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const pair = part.trim();
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return undefined;
}

export type BridgeOptions = {
  connection: ListenerConnection;
  /** The listener's real TCP port on the writer. It only appears in the upstream Host header;
   * the lease, not this number, selects what is reached. */
  port: number;
  token?: string;
};

/** One preview session: one listener, one loopback origin, one lease. */
export class PreviewBridge {
  readonly token: string;
  private origin_ = "";
  private authority = "";
  /** Cookies are shared by every port of a host, so each session has its own name (and the token
   * still reaches any other local service the WebView is sent to: see the spike). */
  private cookie = COOKIE_PREFIX;
  private closed_: CloseReason | undefined;
  private readonly abort = new AbortController();
  private readonly closers = new Set<(reason: CloseReason) => void>();
  private readonly refusals_: string[] = [];
  private running = 0;
  private waiting: Array<() => void> = [];
  private bytes = 0;
  private requests = 0;
  private stopHost: (() => void) | undefined;

  constructor(private readonly options: BridgeOptions) {
    this.token = options.token ?? portHandle();
  }

  /** Binds the loopback origin once the host listens. A bridge closed meanwhile stops the host. */
  bind(origin: string, stopHost: () => void): void {
    this.origin_ = origin;
    const url = new URL(origin);
    this.authority = url.host;
    this.cookie = `${COOKIE_PREFIX}${url.port}`;
    this.stopHost = stopHost;
    if (this.closed_) this.releaseHost();
  }

  get origin(): string { return this.origin_; }
  /** Signed sessions use an intercepted native request. The cookie bootstrap is for the isolated legacy probe. */
  get url(): string {
    return this.options.connection.hostFamily ? `${this.origin_}/` : `${this.origin_}${START_PATH}?t=${this.token}`;
  }

  /** The trusted renderer adds these headers to the private host request, outside the page context. */
  rendererHeaders(url: string, method: string): ReadonlyArray<readonly [string, string]> | undefined {
    if (this.closed || !this.options.connection.hostFamily || url === "about:blank" ||
        !allowsNavigation(url, this.origin_) || (method !== "GET" && method !== "HEAD")) return undefined;
    return [[RENDERER_HEADER, this.token]];
  }
  get closed(): CloseReason | undefined { return this.closed_; }
  /** Kinds of requests the bridge refused, in order. Never URLs, paths or bodies. */
  get refusals(): readonly string[] { return this.refusals_; }

  onClose(callback: (reason: CloseReason) => void): () => void {
    if (this.closed_) { callback(this.closed_); return () => {}; }
    this.closers.add(callback);
    return () => { this.closers.delete(callback); };
  }

  /** Tab close, selection change, disconnect and lease end all land here. Idempotent. */
  close(reason: CloseReason): void {
    if (this.closed_) return;
    this.closed_ = reason;
    this.abort.abort();
    for (const wake of this.waiting.splice(0)) wake();
    try { this.options.connection.close(); } catch { /* The lease is already gone. */ }
    this.releaseHost();
    for (const callback of [...this.closers]) {
      try { callback(reason); } catch { /* Observers are independent. */ }
    }
    this.closers.clear();
  }

  private releaseHost(): void {
    const stop = this.stopHost;
    this.stopHost = undefined;
    try { stop?.(); } catch { /* Already stopped. */ }
  }

  private refuse(kind: string, status: number, extra?: ReadonlyArray<readonly [string, string]>): HostResponse {
    if (this.refusals_.length < 64) this.refusals_.push(kind);
    return page(status, kind, extra);
  }

  async handle(request: HostRequest): Promise<HostResponse> {
    if (this.closed_) return page(410, "closed");
    const header = (name: string) => request.headers.find(([key]) => key === name)?.[1];
    // DNS rebinding and other-origin callers: the loopback origin's own authority only.
    if (!this.authority || header("host") !== this.authority) return this.refuse("host", 421);
    if (!this.options.connection.hostFamily && request.method === "GET" && request.target.split("?", 1)[0] === START_PATH) {
      const given = new URLSearchParams(request.target.slice(request.target.indexOf("?") + 1)).get("t") ?? "";
      if (!constantTimeEqual(given, this.token)) return this.refuse("start", 403);
      return {
        status: 302,
        headers: [
          ["location", "/"],
          ["set-cookie", `${this.cookie}=${this.token}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Strict`],
          ["cache-control", "no-store"],
        ],
        body: new Uint8Array(0),
      };
    }
    if (this.options.connection.hostFamily) {
      const permit = header(RENDERER_HEADER);
      if (header("cookie") !== undefined || permit === undefined || !constantTimeEqual(permit, this.token)) {
        return this.refuse("start", 403);
      }
    } else {
      const token = sessionToken(header("cookie"), this.cookie);
      if (token === undefined || !constantTimeEqual(token, this.token)) return this.refuse("start", 403);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return this.refuse("method", 405, [["allow", "GET, HEAD"]]);
    // Origin-form only: no absolute URL, authority, backslash, control character or fragment.
    if (!request.target.startsWith("/") || request.target.startsWith("//") || request.target.length > PREVIEW_LIMITS.requestTarget ||
        /[^!-~]/.test(request.target) || request.target.includes("\\") || request.target.includes("#") ||
        `${request.method} ${request.target} HTTP/1.0`.length > PREVIEW_LIMITS.requestLine) {
      return this.refuse("target", 400);
    }
    // The path is serialized as received, so dot segments and %2e forms are refused rather than normalized
    // here: a WebView resolves them before it asks, and a request that still carries one is not a page's.
    if (request.target.split("?", 1)[0]!.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment)) ||
        /%00/i.test(request.target)) {
      return this.refuse("target", 400);
    }
    // No request body: a GET or HEAD that announces one is refused, not trimmed.
    if (header("content-length") !== undefined || header("transfer-encoding") !== undefined) return this.refuse("target", 400);
    if (header("upgrade") !== undefined || header("connection")?.toLowerCase().includes("upgrade")) {
      return this.refuse("upgrade", 501);
    }
    if (this.requests >= PREVIEW_LIMITS.sessionRequests || this.bytes >= PREVIEW_LIMITS.sessionBytes) {
      this.close("budget");
      return page(410, "closed");
    }
    this.requests += 1;

    const authority = previewAuthority(this.options.connection.hostFamily ?? "ipv4", this.options.port);
    const lines = [`${request.method} ${request.target} HTTP/1.0`, `Host: ${authority}`,
      "Connection: close", "Accept-Encoding: identity"];
    for (const name of PREVIEW_REQUEST_HEADERS) {
      const value = header(name);
      if (value !== undefined && !/[\r\n]/.test(value)) lines.push(`${name}: ${value}`);
    }
    const upstream = encoder.encode(`${lines.join("\r\n")}\r\n\r\n`);

    const slot = await this.slot(request.signal);
    if (slot === "closed") return page(410, "closed");
    if (slot === "aborted") return page(408, "closed");
    if (slot === "busy") return this.refuse("busy", 503);
    try {
      if (this.closed_) return page(410, "closed");
      const maxBytes = Math.min(PREVIEW_LIMITS.responseBytes, PREVIEW_LIMITS.sessionBytes - this.bytes);
      if (maxBytes <= 0) {
        this.close("budget");
        return page(410, "closed");
      }
      const signal = request.signal ? AbortSignal.any([this.abort.signal, request.signal]) : this.abort.signal;
      const raw = await this.options.connection.exchange(upstream, { maxBytes, signal });
      if (this.closed_) return page(410, "closed");
      // A concurrent response may have spent the remaining bytes during this exchange.
      if (raw.length > PREVIEW_LIMITS.sessionBytes - this.bytes) {
        this.close("budget");
        return page(410, "closed");
      }
      this.bytes += raw.length;
      return this.respond(parseResponse(raw, request.method), request.method);
    } catch (error) {
      if (this.closed_) return page(410, "closed");
      if (error instanceof Refusal) return this.refuse(error.kind, error.status);
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code === "too_large") return this.refuse("too_large", 502);
      if (code === "timeout") return this.refuse("timeout", 504);
      if (code === "busy") return this.refuse("busy", 503);
      return this.refuse("unavailable", 502);
    } finally {
      this.release();
    }
  }

  private respond(parsed: Parsed, method: string): HostResponse {
    // A redirect is refused whatever it points at (§5.8.1); 304 is a cache validation, not a redirect.
    if (parsed.status >= 300 && parsed.status < 400 && parsed.status !== 304) return this.refuse("redirect", 502);
    if (parsed.headers.some(([name]) => name === "content-disposition")) return this.refuse("unsupported_response", 502);
    const headers: Array<readonly [string, string]> = parsed.headers.filter(([name]) => PASS_RESPONSE.includes(name));
    headers.push(["content-security-policy", PREVIEW_CSP], ["permissions-policy", PREVIEW_PERMISSIONS],
      ["referrer-policy", "no-referrer"], ["x-content-type-options", "nosniff"]);
    // A HEAD response states the length the GET would have; every other body is exactly what arrived.
    const length = method === "HEAD" ? parsed.length : parsed.body.length;
    // Bodyless status codes state no length on the private response.
    if (length !== undefined && parsed.status !== 204 && parsed.status !== 205 && parsed.status !== 304) headers.push(["content-length", String(length)]);
    return { status: parsed.status, headers, body: parsed.body };
  }

  private async slot(signal: AbortSignal | undefined): Promise<"ok" | "busy" | "closed" | "aborted"> {
    if (signal?.aborted) return "aborted";
    if (this.running >= PREVIEW_LIMITS.concurrent) {
      if (this.waiting.length >= PREVIEW_LIMITS.queued) return "busy";
      // The releasing request hands its slot over, so `running` never dips below what is in flight.
      let aborted = false;
      await new Promise<void>((resolve) => {
        const wake = () => { signal?.removeEventListener("abort", leave); resolve(); };
        // A queued request whose connection drops leaves the queue at once and never holds a slot.
        const leave = () => {
          const at = this.waiting.indexOf(wake);
          if (at < 0) return;
          this.waiting.splice(at, 1);
          aborted = true;
          resolve();
        };
        this.waiting.push(wake);
        signal?.addEventListener("abort", leave, { once: true });
      });
      return this.closed_ ? "closed" : aborted ? "aborted" : "ok";
    }
    this.running += 1;
    return "ok";
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running = Math.max(0, this.running - 1);
  }
}

/** Opens a lease, starts the loopback listener and returns the bound session. Any failure releases
 * what was already opened, so an abandoned open never leaves a stream or a listening socket. */
export async function openPreviewSession(
  port: InteractivePreviewPort,
  target: DevelopmentPortTarget,
  listener: DiscoveredListener,
  options: { token?: string } = {},
): Promise<PreviewBridge> {
  let bridge: PreviewBridge | undefined;
  let ended: string | undefined;
  const connection = await port.connect(target, listener, (reason) => {
    ended = reason;
    bridge?.close("lease");
  });
  bridge = new PreviewBridge({ connection, port: listener.port, ...options });
  try {
    const host = await port.host.listen((request) => bridge!.handle(request));
    bridge.bind(host.origin, host.close);
    if (ended !== undefined) bridge.close("lease");
    return bridge;
  } catch (error) {
    bridge.close("host");
    throw error;
  }
}

export function previewAuthority(family: "ipv4" | "ipv6", port: number): string {
  return family === "ipv6" ? `[::1]:${port}` : `127.0.0.1:${port}`;
}

/** Resolve hint-based fallback before a tab selects its mode. */
export async function selectDevelopmentPreview(ports: DevelopmentPorts, target: DevelopmentPortTarget, listener: DiscoveredListener):
    Promise<{ mode: "interactive"; session: PreviewBridge } | { mode: "snapshot"; text: string }> {
  const port = ports.interactive;
  if (port?.supports(target) && await port.available().catch(() => false)) {
    try {
      return { mode: "interactive", session: await openPreviewSession(port, target, listener) };
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "snapshot_required") throw error;
    }
  }
  return { mode: "snapshot", text: await ports.preview(target, listener) };
}
