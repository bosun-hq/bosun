import { classifySessionFailure } from "../session-failure.ts";
import type { SessionFailure } from "../types.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dshRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { spawnProject, type ProjectSubprocess } from "../../project-spawn.ts";

import { capturePortLaunch } from "../../ports/system.ts";

// ACP messages are untrusted JSON. The adapter checks the fields it consumes.
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export type RpcId = number | string;

export class DshRpcError extends Error {
  readonly status: unknown;
  readonly retryAfter: unknown;
  readonly sessionFailure: SessionFailure | undefined;

  constructor(raw: unknown, readonly receivedAt: number) {
    super("DSH rejected ACP request");
    const error = object(raw);
    const data = object(error.data);
    const response = object(data.response);
    const headers = object(data.headers ?? response.headers);
    this.status = data.status ?? data.statusCode ?? response.status ?? (error.code === 429 ? 429 : undefined);
    this.retryAfter = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
    this.sessionFailure = typeof error.message === "string" ? classifySessionFailure(error.message, this.status) : undefined;
  }
}

export async function openPeer(options: {
  portGeneration?: string | undefined;
  binary: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  artifactEnv?: Readonly<Record<string, string>>;
  patches?: readonly string[];
  signal?: AbortSignal;
  onMessage(message: Record<string, unknown>): void;
  onExit(): void;
  now?: () => number;
}) {
  const directory = await mkdtemp(join(tmpdir(), "bosun-dsh-"));
  let child: ProjectSubprocess<"pipe", "pipe", "ignore"> | undefined;
  try {
    const privacy = join(directory, "privacy.yml");
    await writeFile(privacy, "- id: session-log-deepseek\n  config:\n    enabled: false\n", { mode: 0o600 });
    const launchEnv = dshRuntimeLaunchEnv({ ...process.env, ...options.env });
    if (options.artifactEnv) {
      for (const key of ["BOSUN_THREAD_ID", "BOSUN_ARTIFACT_URL", "BOSUN_ARTIFACT_TOKEN"] as const) {
        const value = options.artifactEnv[key];
        if (value !== undefined) launchEnv[key] = value;
      }
    }
    child = spawnProject({
      cmd: [
        options.binary, "acp", ...(options.patches ?? []).flatMap(path => ["--patch", path]), "--patch", privacy,
      ],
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
          throw abort.reason ?? new Error("DSH launch aborted");
        }
        await Promise.race([
          child.launched,
          new Promise<never>((_, reject) => {
            onAbort = () => {
              stop();
              reject(abort.reason ?? new Error("DSH launch aborted"));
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

  const launch = options.portGeneration ? capturePortLaunch(child.pid, options.portGeneration) : undefined;
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const send = (message: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    child.stdin.flush();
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
          if (!line.trim()) continue;
          const message = object(JSON.parse(line));
          if (message.jsonrpc !== "2.0") throw new Error("Invalid ACP envelope");
          if (typeof message.method === "string") {
            options.onMessage(message);
          } else if (typeof message.id === "number") {
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) waiter?.reject(new DshRpcError(message.error, (options.now ?? Date.now)()));
            else waiter?.resolve(message.result);
          }
        }
        if (buffer.length > 16 * 1024 * 1024) throw new Error("ACP frame too large");
      }
    } finally {
      child.kill("SIGKILL");
      for (const waiter of pending.values()) waiter.reject(new Error("DSH transport closed"));
      pending.clear();
      options.onExit();
      await child.exited;
      await rm(directory, { recursive: true, force: true });
    }
  })();
  void ended.catch(() => {});

  return {
    get portLaunch() { return child.exitCode === null && child.signalCode === null ? launch : undefined; },
    request(method: string, params: object): Promise<unknown> {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          send({ id, method, params });
        } catch (error) {
          pending.delete(id);
          reject(error);
        }
      });
    },
    notify: (method: string, params: object) => send({ method, params }),
    reply: (id: RpcId, result: object) => send({ id, result }),
    reject: (id: RpcId, code: number, message: string) => send({ id, error: { code, message } }),
    async close() {
      child.kill("SIGKILL");
      await ended.catch(() => {});
    },
  };
}

export type Peer = Awaited<ReturnType<typeof openPeer>>;
