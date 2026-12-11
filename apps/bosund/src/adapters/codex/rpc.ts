import { dlopen, ptr } from "bun:ffi";
// Bun's spawn "pipe" is a socket on macOS. Use a POSIX pipe for Codex's blocking stdout writer.
import { closeSync } from "node:fs";
import { capturePortLaunch } from "../../ports/system.ts";
import { spawnProject, type ProjectSubprocess } from "../../project-spawn.ts";
import type { Failure } from "../types.ts";

export class CodexAdapterError extends Error {
  constructor(readonly code: string, readonly failure?: Failure) {
    super(failure?.message ?? code);
    this.name = "CodexAdapterError";
  }
}

export type JsonObject = Record<string, unknown>;
export type RequestId = string | number;
export interface RpcEvent { method: string; params: JsonObject; id?: RequestId }

export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject : undefined;
}

export function isId(value: unknown): value is RequestId {
  return (typeof value === "string" && value.length > 0)
    || (typeof value === "number" && Number.isSafeInteger(value));
}

export class RpcError extends Error {
  constructor(readonly code: number, readonly detail: JsonObject) {
    super("Codex app-server rejected the request");
  }
}

function unavailable() {
  return new CodexAdapterError("runtime_unavailable", {
    class: "runtime_unavailable", retryable: false, message: "Unable to start Codex app-server",
  });
}

function disconnected() {
  return new CodexAdapterError("runtime_disconnected", {
    class: "transport_error", retryable: true, message: "Codex app-server disconnected",
  });
}

function stdoutPipe(): [read: number, write: number] {
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    pipe: { args: ["ptr"], returns: "i32" },
    ioctl: { args: ["i32", "u64"], returns: "i32" },
  });
  const fds = new Int32Array(2);
  try {
    if (libc.symbols.pipe(ptr(fds)) !== 0) throw unavailable();
    const read = fds[0]!;
    const write = fds[1]!;
    // FIOCLEX takes no variadic argument on either Unix platform.
    const FIOCLEX = process.platform === "darwin" ? 0x20006601 : 0x5451;
    if (libc.symbols.ioctl(read, FIOCLEX) !== 0 ||
        libc.symbols.ioctl(write, FIOCLEX) !== 0) {
      closeSync(read);
      closeSync(write);
      throw unavailable();
    }
    return [read, write];
  } finally {
    libc.close();
  }
}

export class AppServer {
  private readonly child: ProjectSubprocess<"pipe", number, "ignore">;
  private readonly reader: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    onResult: ((value: JsonObject) => void) | undefined;
  }>();
  private nextId = 1;
  private closed = false;
  private launchError?: CodexAdapterError;
  private hello?: JsonObject;
  readonly portIdentity: ReturnType<typeof capturePortLaunch>;
  private closing?: Promise<void>;

  constructor(
    argv: readonly string[], cwd: string, env: Record<string, string | undefined>,
    private readonly onEvent: (event: RpcEvent) => void,
    private readonly onDisconnect: () => void,
  ) {
    const [read, write] = stdoutPipe();
    try {
      this.child = spawnProject({
        cmd: [...argv], cwd, env, stdin: "pipe", stdout: write, stderr: "ignore", blockingStdout: true,
      });
    } catch {
      closeSync(read);
      throw unavailable();
    } finally {
      closeSync(write);
    }
    this.portIdentity = capturePortLaunch(this.child.pid, crypto.randomUUID());
    this.reader = this.read(read).catch(() => {}).finally(async () => {
      closeSync(read);
      await this.child.launched.catch(() => { this.launchError = unavailable(); });
      this.closed = true;
      const failure = this.launchError ?? disconnected();
      for (const request of this.pending.values()) request.reject(failure);
      this.pending.clear();
      this.child.kill();
      this.onDisconnect();
    });
    // Subscribe immediately so a failed exec cannot create an unhandled rejection.
    void this.child.exited.catch(() => {});
    void this.reader.catch(() => {});
  }

  get livePid(): number | undefined {
    return !this.closed && this.child.exitCode === null ? this.child.pid : undefined;
  }

  /** The app server: the process that receives every request, after the launcher's in-place exec. */
  get pid(): number {
    return this.child.pid;
  }

  get handshake(): JsonObject | undefined {
    return this.hello;
  }

  async initialize(verify?: (result: JsonObject) => void) {
    const result = await this.request("initialize", {
      clientInfo: { name: "Bosun", title: "Bosun", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true },
    });
    verify?.(result);
    this.hello = result;
    this.send({ method: "initialized" });
  }

  /** `gate` runs in the synchronous block that writes the request; a throw writes nothing. */
  async request(method: string, params: JsonObject, onResult?: (value: JsonObject) => void,
    disconnectOnTimeout = true, gate?: () => void): Promise<JsonObject> {
    const id = this.nextId++;
    const result = new Promise<JsonObject>((resolve, reject) => this.pending.set(id, { resolve, reject, onResult }));
    void result.catch(() => {});
    const timeout = setTimeout(() => {
      this.pending.get(id)?.reject(new CodexAdapterError("rpc_timeout", {
        class: "transport_error", retryable: true, message: "Codex app-server did not respond",
      }));
      // Ordinary mutations can leave the connection in an uncertain state. Per-thread
      // cleanup can time out without terminating other threads on the shared connection.
      if (disconnectOnTimeout) this.child.kill("SIGKILL");
    }, 30_000);
    try {
      await Promise.race([
        this.child.launched.catch(() => {
          throw this.launchError ??= unavailable();
        }),
        result,
      ]);
      gate?.();
      this.send({ id, method, params });
      return await result;
    } finally {
      clearTimeout(timeout);
      this.pending.delete(id);
    }
  }

  reply(id: RequestId, result: JsonObject) {
    this.send({ id, result });
  }

  reject(id: RequestId) {
    this.send({ id, error: { code: -32601, message: "Unsupported Bosun client request" } });
  }

  close(force = false) {
    if (force) this.child.kill("SIGKILL");
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    const timeout = setTimeout(() => this.child.kill("SIGKILL"), 2_000);
    try {
      if (!this.closed) this.child.stdin.end();
      await this.child.exited.catch(() => {});
      await this.reader;
    } finally {
      clearTimeout(timeout);
    }
  }

  private send(frame: object) {
    if (this.closed) throw this.launchError ?? disconnected();
    try {
      this.child.stdin.write(JSON.stringify(frame) + "\n");
      this.child.stdin.flush();
    } catch {
      throw this.launchError ?? disconnected();
    }
  }

  private async read(fd: number) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let carry = "";
    for await (const chunk of Bun.file(fd).stream()) {
      const lines = (carry + decoder.decode(chunk, { stream: true })).split("\n");
      carry = lines.pop() ?? "";
      if (carry.length > 32 * 1024 * 1024) throw disconnected();
      for (const line of lines) this.receiveLine(line);
    }
    this.receiveLine(carry + decoder.decode());
  }

  private receiveLine(line: string) {
    if (!line.trim()) return;
    if (line.length > 32 * 1024 * 1024) throw disconnected();
    const frame = object(JSON.parse(line));
    if (!frame) throw disconnected();
    if (typeof frame.method === "string") {
      const params = object(frame.params) ?? {};
      if ("id" in frame && !isId(frame.id)) throw disconnected();
      this.onEvent({ method: frame.method, params, ...(isId(frame.id) && { id: frame.id }) });
      return;
    }
    if (typeof frame.id !== "number") return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    const error = object(frame.error);
    const result = object(frame.result);
    this.pending.delete(frame.id);
    if (error && typeof error.code === "number") {
      pending.reject(new RpcError(error.code, error));
    } else if (result) {
      try {
        pending.onResult?.(result);
        pending.resolve(result);
      } catch (error) {
        pending.reject(error instanceof CodexAdapterError ? error : disconnected());
      }
    } else {
      pending.reject(disconnected());
    }
  }
}
