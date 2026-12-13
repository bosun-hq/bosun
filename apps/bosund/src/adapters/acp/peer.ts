import { classifySessionFailure } from "../session-failure.ts";
import type { SessionFailure } from "../types.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProject, type ProjectSubprocess } from "../../project-spawn.ts";

import { capturePortLaunch } from "../../ports/system.ts";

// ACP messages are untrusted JSON. The adapter checks the fields it consumes.
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export type RpcId = number | string;

/** A JSON-RPC error response from the runtime. */
export class AcpRpcError extends Error {
  readonly code: unknown;
  readonly status: unknown;
  readonly retryAfter: unknown;
  readonly sessionFailure: SessionFailure | undefined;
  /** The runtime's error message, for matching a known error only; it may carry user text and is never logged. */
  readonly detail: unknown;

  /** `runtime` is the display name the message starts with. */
  constructor(raw: unknown, readonly receivedAt: number, runtime: string) {
    super(`${runtime} rejected ACP request`);
    const error = object(raw);
    const data = object(error.data);
    const response = object(data.response);
    const headers = object(data.headers ?? response.headers);
    this.code = error.code;
    this.detail = error.message;
    this.status = data.status ?? data.statusCode ?? response.status ?? (error.code === 429 ? 429 : undefined);
    this.retryAfter = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
    this.sessionFailure = typeof error.message === "string" ? classifySessionFailure(error.message, this.status) : undefined;
  }
}

/** What one ACP runtime launch differs in. */
export interface AcpLaunch {
  /** Display name at the start of transport error messages. */
  runtime: string;
  /** Prefix of every transport log line. */
  logPrefix: string;
  /** Prefix of the private temporary directory removed when the transport ends. */
  tempPrefix: string;
  /** The command line and environment; may write launch files into the temporary directory first. */
  command(directory: string): Promise<{ cmd: string[]; env: Record<string, string> }>;
  /**
   * Close by ending stdin first, then SIGTERM after `termAfterMs` and SIGKILL `killAfterMs` later, resolving once the
   * process has exited. Without it, close kills the process at once.
   */
  graceful?: { termAfterMs: number; killAfterMs: number };
}

/** Launches an ACP runtime over stdio and speaks newline-delimited JSON-RPC 2.0 with it. */
export async function openAcpPeer(launch: AcpLaunch, options: {
  portGeneration?: string | undefined;
  cwd: string;
  artifactEnv?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  onMessage(message: Record<string, unknown>): void;
  onExit(): void;
  /** Called after the child process has exited with its exit code and terminating signal. */
  onProcessExit?(info: { exitCode: number | null; signalCode: string | null }): void;
  observeWire?(direction: "sent" | "received", message: Readonly<Record<string, unknown>>): void;
  /** Daemon log for transport oddities. Lines carry counts and sizes, never message content. */
  log?: (message: string) => void;
  now?: () => number;
}) {
  const directory = await mkdtemp(join(tmpdir(), launch.tempPrefix));
  let child: ProjectSubprocess<"pipe", "pipe", "ignore"> | undefined;
  try {
    const { cmd, env: launchEnv } = await launch.command(directory);
    if (options.artifactEnv) {
      for (const key of ["BOSUN_THREAD_ID", "BOSUN_ARTIFACT_URL", "BOSUN_ARTIFACT_TOKEN"] as const) {
        const value = options.artifactEnv[key];
        if (value !== undefined) launchEnv[key] = value;
      }
    }
    child = spawnProject({
      cmd,
      cwd: options.cwd,
      env: launchEnv,
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const abort = options.signal;
    if (abort) {
      const stop = () => { try { child?.kill("SIGKILL"); } catch { /* Already gone. */ } };
      let onAbort: (() => void) | undefined;
      try {
        if (abort.aborted) {
          stop();
          throw abort.reason ?? new Error(`${launch.runtime} launch aborted`);
        }
        await Promise.race([
          child.launched,
          new Promise<never>((_, reject) => {
            onAbort = () => {
              stop();
              reject(abort.reason ?? new Error(`${launch.runtime} launch aborted`));
            };
            abort.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) abort.removeEventListener("abort", onAbort);
      }
    } else {
      await child.launched;
    }
  } catch (error) {
    if (child) {
      try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
      await child.exited.catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  const portLaunch = options.portGeneration ? capturePortLaunch(child.pid, options.portGeneration) : undefined;
  let nextId = 0;
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    /** Runs synchronously when the response line is dispatched, before the next line is. */
    dispatched?: ((response: Record<string, unknown>) => void) | undefined;
  }>();
  const send = (message: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    child.stdin.flush();
    options.observeWire?.("sent", message);
  };

  // A line that is not a JSON-RPC 2.0 message (a stray log line, a torn write) is skipped, not fatal:
  // the transport only ends with the stream. Lines may carry user text, so only sizes are logged.
  const log = options.log ?? (() => {});
  const counts = { invalid: 0, unmatched: 0 };
  // Logs the 1st, 2nd, 4th, 8th, … occurrence so a noisy runtime cannot flood the log.
  const sampled = (count: number) => (count & (count - 1)) === 0;
  const invalid = (reason: string, bytes: number) => {
    if (sampled(++counts.invalid)) log(`${launch.logPrefix} skipped_line reason=${reason} bytes=${bytes} count=${counts.invalid}`);
  };
  const deliver = (line: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalid("json", line.length);
      return;
    }
    const message = object(parsed);
    if (message.jsonrpc !== "2.0") {
      invalid("envelope", line.length);
      return;
    }
    options.observeWire?.("received", message);
    if (typeof message.method === "string") {
      options.onMessage(message);
      return;
    }
    const waiter = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (!waiter) {
      if (sampled(++counts.unmatched)) {
        log(`${launch.logPrefix} unmatched_response id=${typeof message.id === "number" ? message.id : typeof message.id}` +
          `${message.error ? " error=" + logCode(object(message.error).code) : ""} count=${counts.unmatched}`);
      }
      return;
    }
    pending.delete(message.id as number);
    waiter.dispatched?.(message);
    if (message.error) waiter.reject(new AcpRpcError(message.error, (options.now ?? Date.now)(), launch.runtime));
    else waiter.resolve(message.result);
  };

  const ended = (async () => {
    let buffer = "";
    try {
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) deliver(line);
        }
        if (buffer.length > 16 * 1024 * 1024) throw new Error("ACP frame too large");
      }
    } finally {
      child.kill("SIGKILL");
      for (const waiter of pending.values()) waiter.reject(new Error(`${launch.runtime} transport closed`));
      pending.clear();
      options.onExit();
      await child.exited;
      const signalCode = typeof child.signalCode === "string" ? child.signalCode
        : child.signalCode !== null ? String(child.signalCode) : null;
      options.onProcessExit?.({ exitCode: child.exitCode, signalCode });
      await rm(directory, { recursive: true, force: true });
    }
  })();
  void ended.catch(() => {});

  const exited = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      ended.then(() => true, () => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    clearTimeout(timer);
    return done;
  };

  return {
    /** The process that receives every request: the runtime, after the launcher's in-place exec. */
    get pid() { return child.pid; },
    get portLaunch() { return child.exitCode === null && child.signalCode === null ? portLaunch : undefined; },
    /**
     * `written` runs once the request line has been handed to the runtime's stdin. `dispatched` runs with the response
     * at its position in the stream, before any line after it is dispatched; the returned promise settles later.
     */
    request(method: string, params: object, written?: () => void,
      dispatched?: (response: Record<string, unknown>) => void): Promise<unknown> {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, dispatched });
        try {
          send({ id, method, params });
        } catch (error) {
          pending.delete(id);
          reject(error);
          return;
        }
        written?.();
      });
    },
    notify: (method: string, params: object) => send({ method, params }),
    reply: (id: RpcId, result: object) => send({ id, result }),
    reject: (id: RpcId, code: number, message: string) => send({ id, error: { code, message } }),
    async close() {
      const graceful = launch.graceful;
      if (graceful) {
        try { await child.stdin.end(); } catch { /* Already closed. */ }
        if (!await exited(graceful.termAfterMs)) {
          try { child.kill("SIGTERM"); } catch { /* Already gone. */ }
          if (!await exited(graceful.killAfterMs)) child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
      await ended.catch(() => {});
    },
  };
}

function logCode(code: unknown): string {
  return typeof code === "number" && Number.isSafeInteger(code) ? String(code) : "<invalid>";
}

export type Peer = Awaited<ReturnType<typeof openAcpPeer>>;
