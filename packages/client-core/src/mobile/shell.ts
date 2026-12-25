/**
 * The page's side of the native iOS shell in `apps/ios`. The shell takes one JSON string per call,
 * `{id, method, params}`, and answers `{id, ok, result}` or `{id, ok: false, code, error}`. Everything it
 * starts by itself arrives as `{event, ...}`. Only the packaged page can reach the channel.
 */
export interface MobileShellChannel {
  post(message: string): void;
  listen(receive: (message: string) => void): void;
}

export interface MobileShellInfo {
  version: string;
  build: string;
  /** The link that opened the app, when there was one. */
  launchUrl?: string | null;
}

export type MobileShellEvent = { event: string } & Record<string, unknown>;

export class MobileShellError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "MobileShellError";
  }
}

interface ShellWindow {
  webkit?: { messageHandlers?: { bosunShell?: { postMessage(message: string): void } } };
  __bosunShellReceive?: (message: string) => void;
}

/** Finds the native shell around this page. A browser, the PWA and the desktop app have none. */
export function detectMobileShellChannel(
  scope: ShellWindow | undefined = typeof window === "undefined" ? undefined : (window as unknown as ShellWindow),
): MobileShellChannel | null {
  const ios = scope?.webkit?.messageHandlers?.bosunShell;
  if (scope && ios && typeof ios.postMessage === "function") {
    return {
      post: message => ios.postMessage(message),
      listen: receive => {
        scope.__bosunShellReceive = receive;
      },
    };
  }
  return null;
}

const BASE64_STEP = 0x8000;

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_STEP) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_STEP));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Large enough to be quick, small enough that one message does not stall the page. A multiple of 3 needs no padding. */
const UPLOAD_CHUNK_BYTES = 192 * 1024;
const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

interface PendingRequest {
  respond(response: Response): void;
  fail(error: Error): void;
  body: ReadableStreamDefaultController<Uint8Array> | null;
}

const abortError = (signal?: AbortSignal | null): Error =>
  signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");

export class MobileShell {
  private nextId = 1;
  private readonly calls = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly sockets = new Map<string, NativeSocket>();
  private readonly listeners = new Map<string, Set<(event: MobileShellEvent) => void>>();

  constructor(private readonly channel: MobileShellChannel) {
    channel.listen(message => this.receive(message));
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        this.channel.post(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.calls.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(event: string, listener: (event: MobileShellEvent) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, set = new Set());
    set.add(listener);
    return () => void set.delete(listener);
  }

  start(): Promise<MobileShellInfo> {
    return this.call<MobileShellInfo>("app.start");
  }

  /**
   * Runs a sign-in in the system's authentication sheet, which the page cannot read. Returns the `bosun:` link that
   * the account service ended it with, or null when the person closed the sheet.
   */
  signIn(url: string): Promise<string | null> {
    return this.call<string | null>("auth.signIn", { url });
  }

  /** Hands a file to the system share sheet, which can also save or open it. */
  async shareFile(name: string, mime: string, bytes: Uint8Array): Promise<void> {
    await this.call("share.file", { name, mime, data: toBase64(bytes) });
  }

  private receive(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const call = this.calls.get(message.id);
      if (!call) return;
      this.calls.delete(message.id);
      if (message.ok === true) call.resolve(message.result ?? null);
      else call.reject(new MobileShellError(String(message.code ?? "failed"), String(message.error ?? "The app could not do this.")));
      return;
    }
    if (typeof message.event !== "string") return;
    const event = message as MobileShellEvent;
    if (event.event.startsWith("http.")) this.receiveHttp(event);
    else if (event.event.startsWith("ws.")) this.receiveSocket(event);
    else for (const listener of [...(this.listeners.get(event.event) ?? [])]) listener(event);
  }

  // ---- HTTP ----

  /**
   * `fetch` through the shell's own HTTP client. The packaged page has an origin of its own, which the server does
   * not know. The shell keeps the session cookie, and the page never sees it.
   */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    if (signal?.aborted) throw abortError(signal);
    const { signal: _unused, ...rest } = init ?? {};
    const request = new Request(input, rest);
    const hasBody = rest.body != null || (input instanceof Request && request.method !== "GET" && request.method !== "HEAD");
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : null;
    if (signal?.aborted) throw abortError(signal);

    const key = `r${this.nextId++}`;
    return new Promise<Response>((resolve, reject) => {
      const finish = () => {
        this.requests.delete(key);
        signal?.removeEventListener("abort", onAbort);
      };
      const pending: PendingRequest = {
        body: null,
        respond: resolve,
        fail: error => {
          finish();
          reject(error);
          try {
            pending.body?.error(error);
          } catch {
            // The reader already let go of the body.
          }
        },
      };
      const onAbort = () => {
        void this.call("http.abort", { request: key }).catch(() => {});
        pending.fail(abortError(signal));
      };
      this.requests.set(key, pending);
      signal?.addEventListener("abort", onAbort, { once: true });

      void (async () => {
        await this.call("http.start", {
          request: key,
          url: request.url,
          method: request.method,
          headers: [...request.headers.entries()],
          credentials: (rest.credentials ?? (input instanceof Request ? input.credentials : "omit")) === "include",
          redirect: request.redirect,
          hasBody: body !== null,
        });
        if (!body) return;
        for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
          if (this.requests.get(key) !== pending) return;
          const end = offset + UPLOAD_CHUNK_BYTES >= body.length;
          await this.call("http.write", {
            request: key,
            data: toBase64(body.subarray(offset, offset + UPLOAD_CHUNK_BYTES)),
            end,
          });
          if (end) return;
        }
      })().catch(error => {
        if (this.requests.get(key) === pending) pending.fail(new TypeError(error instanceof Error ? error.message : "Network request failed"));
      });
    });
  };

  private receiveHttp(event: MobileShellEvent): void {
    const key = String(event.request);
    const pending = this.requests.get(key);
    if (!pending) return;
    switch (event.event) {
      case "http.response": {
        const status = Number(event.status);
        const headers = new Headers();
        for (const pair of Array.isArray(event.headers) ? event.headers : []) {
          if (!Array.isArray(pair)) continue;
          try {
            headers.append(String(pair[0]), String(pair[1]));
          } catch {
            // A header the page may not hold is of no use to it.
          }
        }
        const stream = NULL_BODY_STATUS.has(status) ? null : new ReadableStream<Uint8Array>({
          start: controller => {
            pending.body = controller;
          },
          cancel: () => {
            this.requests.delete(key);
            void this.call("http.abort", { request: key }).catch(() => {});
          },
        });
        try {
          pending.respond(new Response(stream, { status, headers }));
        } catch (error) {
          pending.fail(new TypeError(error instanceof Error ? error.message : "Invalid response"));
        }
        return;
      }
      case "http.data":
        pending.body?.enqueue(fromBase64(String(event.data)));
        return;
      case "http.end":
        this.requests.delete(key);
        pending.body?.close();
        return;
      case "http.error":
        pending.fail(new TypeError(typeof event.message === "string" && event.message ? event.message : "Network request failed"));
    }
  }

  // ---- WebSocket ----

  /** A socket the shell holds. It sends no `Origin`, which the relay accepts, and notices when the system dropped it. */
  readonly openSocket = (url: string): WebSocket => {
    const key = `s${this.nextId++}`;
    const socket = new NativeSocket(url, {
      send: data => void this.call("ws.send", { socket: key, data }).catch(() => {}),
      close: (code, reason) => void this.call("ws.close", { socket: key, code, reason }).catch(() => {}),
    });
    this.sockets.set(key, socket);
    this.call("ws.open", { socket: key, url }).catch(() => {
      if (this.sockets.delete(key)) socket.closed(1006, "");
    });
    return socket as unknown as WebSocket;
  };

  private receiveSocket(event: MobileShellEvent): void {
    const key = String(event.socket);
    const socket = this.sockets.get(key);
    if (!socket) return;
    if (event.event === "ws.open") socket.opened();
    else if (event.event === "ws.message") socket.received(String(event.data));
    else if (event.event === "ws.close") {
      this.sockets.delete(key);
      socket.closed(typeof event.code === "number" ? event.code : 1006, typeof event.reason === "string" ? event.reason : "");
    }
  }
}

/** The part of `WebSocket` that the relay clients use: text messages and `on…` handlers. */
class NativeSocket extends EventTarget {
  readyState = 0;
  readonly bufferedAmount = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(
    readonly url: string,
    private readonly native: { send(data: string): void; close(code: number, reason: string): void },
  ) {
    super();
  }

  send(data: string): void {
    if (this.readyState === 0) throw new DOMException("The socket is still connecting.", "InvalidStateError");
    if (this.readyState === 1) this.native.send(String(data));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.native.close(code, reason);
  }

  opened(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.emit("open", new Event("open"));
  }

  received(data: string): void {
    if (this.readyState === 1) this.emit("message", new MessageEvent("message", { data }));
  }

  closed(code: number, reason: string): void {
    if (this.readyState === 3) return;
    const failed = this.readyState === 0 || code === 1006;
    this.readyState = 3;
    if (failed) this.emit("error", new Event("error"));
    const event = new Event("close") as Event & { code: number; reason: string; wasClean: boolean };
    Object.assign(event, { code, reason, wasClean: code !== 1006 });
    this.emit("close", event);
  }

  private emit(type: "open" | "message" | "close" | "error", event: Event): void {
    this[`on${type}`]?.(event as never);
    this.dispatchEvent(event);
  }
}
