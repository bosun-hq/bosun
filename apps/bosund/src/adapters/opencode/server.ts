// Local HTTP/SSE transport for OpenCode's native server (`opencode serve`).
// Binds strictly to 127.0.0.1 with an ephemeral per-process Basic Auth password; never reads credential files.
import { createServer } from "node:net";
import type { Env } from "../../config.ts";
import { spawnProject } from "../../project-spawn.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";

type Json = Record<string, unknown>;

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "ask" | "allow" | "deny";
}

export interface OpenCodeServerOptions {
  binary: string;
  cwd: string;
  env: Env;
  signal?: AbortSignal;
  termAfterMs?: number;
  killAfterMs?: number;
  log?: (message: string) => void;
  onExit?: (code: number | null) => void;
}

export interface OpenCodeSseEvent {
  id?: string;
  type: string;
  data?: Json;
}

export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`OpenCode HTTP ${status} on ${path}: ${body.slice(0, 240)}`);
    this.name = "OpenCodeHttpError";
  }
}

/** Scrubbed login-shell launch environment for OpenCode CLI without overriding user config or credentials. */
export function opencodeLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

const LISTEN_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i;

export class OpenCodeServerClient {
  readonly pid: number | undefined;
  private closed = false;
  private sseAbort: AbortController | null = null;

  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    readonly baseUrl: string,
    private readonly authHeader: string,
    private readonly termAfterMs: number,
    private readonly killAfterMs: number,
    private readonly onExit?: (code: number | null) => void,
  ) {
    this.pid = proc.pid;
    void proc.exited.then(code => {
      this.closed = true;
      this.sseAbort?.abort();
      this.onExit?.(code);
    });
  }

  static async open(options: OpenCodeServerOptions): Promise<OpenCodeServerClient> {
    if (options.signal?.aborted) throw new Error("OpenCode launch aborted");
    const port = await allocateLoopbackPort();
    const password = crypto.randomUUID();
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
    const env: Record<string, string> = {
      ...opencodeLaunchEnv(options.env),
      OPENCODE_SERVER_PASSWORD: password,
    };
    // Through project-spawn: the server starts in the project directory without the daemon changing its own cwd.
    const proc = spawnProject({
      cmd: [options.binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)],
      cwd: options.cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.launched;

    // Drain stderr silently so diagnostics never block child output.
    void (async () => {
      if (!proc.stderr || typeof proc.stderr === "number") return;
      const reader = proc.stderr.getReader();
      try {
        while (!(await reader.read()).done) { /* drain */ }
      } catch { /* closed */ }
    })();

    const abortHandler = () => {
      try { proc.kill("SIGTERM"); } catch { /* exited */ }
    };
    options.signal?.addEventListener("abort", abortHandler, { once: true });

    try {
      const baseUrl = await waitForListenUrl(proc, `http://127.0.0.1:${port}`, options.signal);
      return new OpenCodeServerClient(
        proc,
        baseUrl,
        authHeader,
        options.termAfterMs ?? 2_000,
        options.killAfterMs ?? 2_000,
        options.onExit,
      );
    } catch (error) {
      try { proc.kill("SIGKILL"); } catch { /* exited */ }
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abortHandler);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new Error("OpenCode server is closed");
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: "application/json",
    };
    let serialized: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      serialized = JSON.stringify(body);
    }
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(serialized !== undefined && { body: serialized }),
      ...(signal && { signal }),
    });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) throw new OpenCodeHttpError(response.status, path, text);
    if (!text.trim()) return undefined as T;
    return JSON.parse(text) as T;
  }

  info(signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("GET", "/api/info", undefined, signal);
  }

  listModels(directory?: string, signal?: AbortSignal): Promise<Json> {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";
    return this.request<Json>("GET", `/api/model${query}`, undefined, signal);
  }

  defaultModel(directory?: string, signal?: AbortSignal): Promise<Json> {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";
    return this.request<Json>("GET", `/api/model/default${query}`, undefined, signal);
  }

  createSession(directory: string, permissions: readonly OpenCodePermissionRule[], signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("POST", "/api/session", { location: { directory }, permissions }, signal);
  }

  getSession(sessionId: string, signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("GET", `/api/session/${encodeURIComponent(sessionId)}`, undefined, signal);
  }

  updateSession(sessionId: string, body: Json, signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("PATCH", `/api/session/${encodeURIComponent(sessionId)}`, body, signal);
  }

  switchModel(sessionId: string, providerID: string, id: string, variant?: string, signal?: AbortSignal): Promise<void> {
    const model: Json = { providerID, id, ...(variant && { variant }) };
    return this.request<void>("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, { model }, signal);
  }

  prompt(sessionId: string, payload: Json, signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, payload, signal);
  }

  interrupt(sessionId: string, signal?: AbortSignal): Promise<void> {
    return this.request<void>("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, signal);
  }

  listPermissions(sessionId: string, signal?: AbortSignal): Promise<Json> {
    return this.request<Json>("GET", `/api/session/${encodeURIComponent(sessionId)}/permission`, undefined, signal);
  }

  replyPermission(sessionId: string, requestId: string, decision: "once" | "reject", signal?: AbortSignal): Promise<void> {
    return this.request<void>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { decision },
      signal,
    );
  }

  async subscribeEvents(onEvent: (event: OpenCodeSseEvent) => void, onEnd: () => void, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("OpenCode server is closed");
    const abort = new AbortController();
    this.sseAbort = abort;
    const onParentAbort = () => abort.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });

    const response = await fetch(`${this.baseUrl}/api/event`, {
      method: "GET",
      headers: {
        Authorization: this.authHeader,
        Accept: "text/event-stream",
      },
      signal: abort.signal,
    });
    signal?.removeEventListener("abort", onParentAbort);
    if (!response.ok || !response.body) {
      throw new OpenCodeHttpError(response.status, "/api/event", await response.text().catch(() => ""));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buffer = "";
      let dataLines: string[] = [];
      const flush = () => {
        if (dataLines.length === 0) return;
        const raw = dataLines.join("\n").trim();
        dataLines = [];
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as Json).type === "string") {
            onEvent(parsed as OpenCodeSseEvent);
          }
        } catch { /* ignore non-JSON SSE comments/heartbeats */ }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const nl = buffer.indexOf("\n");
            if (nl < 0) break;
            let line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (line === "") {
              flush();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
        flush();
      } catch { /* stream closed or aborted */ } finally {
        onEnd();
      }
    })();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sseAbort?.abort();
    this.sseAbort = null;
    const exited = this.proc.exited.then(() => true, () => true);
    try { this.proc.kill("SIGTERM"); } catch { /* exited */ }
    const graceful = await Promise.race([exited, Bun.sleep(this.termAfterMs).then(() => false)]);
    if (!graceful) {
      try { this.proc.kill("SIGKILL"); } catch { /* exited */ }
      await Promise.race([exited, Bun.sleep(this.killAfterMs).then(() => false)]);
    }
  }
}

async function waitForListenUrl(
  proc: ReturnType<typeof Bun.spawn>,
  fallbackUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!proc.stdout || typeof proc.stdout === "number") return fallbackUrl;
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // Continue draining stdout after readiness so the child never blocks on stdout writes.
  const drainRemainder = async () => {
    try {
      while (!(await reader.read()).done) { /* drain */ }
    } catch { /* closed */ }
  };

  for (;;) {
    if (signal?.aborted) throw new Error("OpenCode server startup aborted");
    const { done, value } = await reader.read();
    if (done) throw new Error("OpenCode server exited before listening");
    buffer += decoder.decode(value, { stream: true });
    const match = buffer.match(LISTEN_URL_RE);
    if (match) {
      void drainRemainder();
      return match[0].replace(/\/$/, "");
    }
    if (buffer.length > 16_384) buffer = buffer.slice(-4096);
  }
}
