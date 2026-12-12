// Strict LF-only JSONL RPC transport for `pi --mode rpc` (never splits on Unicode line/paragraph separators).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../../config.ts";
import { spawnProject } from "../../project-spawn.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { PI_APPROVAL_GATE_EXTENSION } from "./extension.ts";

type Json = Record<string, unknown>;

export interface PiRpcOptions {
  binary: string;
  cwd: string;
  env: Env;
  sessionDir?: string;
  resume?: string;
  noSession?: boolean;
  withApprovalGate?: boolean;
  signal?: AbortSignal;
  termAfterMs?: number;
  killAfterMs?: number;
  onEvent(event: Json): void;
  onExit(code: number | null): void;
}

export function piLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

export class PiRpcPeer {
  readonly pid: number | undefined;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();

  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    private readonly tempDir: string | null,
    private readonly termAfterMs: number,
    private readonly killAfterMs: number,
    private readonly onEvent: (event: Json) => void,
    private readonly onExit: (code: number | null) => void,
  ) {
    this.pid = proc.pid;
    void this.readLoop();
    void proc.exited.then(code => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(new Error(`Pi exited with code ${code}`));
      this.pending.clear();
      this.cleanupTemp();
      this.onExit(code);
    });
  }

  static async open(options: PiRpcOptions): Promise<PiRpcPeer> {
    if (options.signal?.aborted) throw new Error("Pi launch aborted");
    let tempDir: string | null = null;
    const argv: string[] = [options.binary, "--mode", "rpc"];
    if (options.noSession) {
      argv.push("--no-session");
    } else {
      if (options.sessionDir) argv.push("--session-dir", options.sessionDir);
      if (options.resume) argv.push("--session", options.resume);
    }
    if (options.withApprovalGate) {
      tempDir = mkdtempSync(join(tmpdir(), "bosun-pi-"));
      const extPath = join(tempDir, "bosun-approval-gate.mjs");
      writeFileSync(extPath, PI_APPROVAL_GATE_EXTENSION, { mode: 0o600 });
      argv.push("-e", extPath);
    }
    try {
      // Through project-spawn: Pi starts in the project directory without the daemon changing its own cwd.
      const proc = spawnProject({
        cmd: argv,
        cwd: options.cwd,
        env: piLaunchEnv(options.env),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.launched;
      // Drain stderr silently so diagnostics never block the child process.
      void (async () => {
        if (!proc.stderr || typeof proc.stderr === "number") return;
        const reader = proc.stderr.getReader();
        try {
          while (!(await reader.read()).done) { /* drain */ }
        } catch { /* closed */ }
      })();
      return new PiRpcPeer(
        proc, tempDir, options.termAfterMs ?? 2_000, options.killAfterMs ?? 2_000,
        options.onEvent, options.onExit,
      );
    } catch (error) {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  send(payload: Json): boolean {
    if (this.closed || !this.proc.stdin || typeof this.proc.stdin === "number") return false;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(command: Json, onWritten?: () => void): Promise<unknown> {
    const id = `pi-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("Pi RPC connection is closed"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      const ok = this.send({ id, ...command });
      if (!ok) {
        this.pending.delete(id);
        reject(new Error("Failed to write Pi RPC command"));
        return;
      }
      onWritten?.();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      if (this.proc.stdin && typeof this.proc.stdin !== "number") this.proc.stdin.end();
    } catch { /* already closed */ }
    const exited = this.proc.exited.then(() => true, () => true);
    const graceful = await Promise.race([exited, Bun.sleep(this.termAfterMs).then(() => false)]);
    if (!graceful) {
      try { this.proc.kill("SIGTERM"); } catch { /* gone */ }
      const termed = await Promise.race([exited, Bun.sleep(this.killAfterMs).then(() => false)]);
      if (!termed) {
        try { this.proc.kill("SIGKILL"); } catch { /* gone */ }
        await exited;
      }
    }
    this.cleanupTemp();
  }

  private cleanupTemp(): void {
    if (!this.tempDir) return;
    try { rmSync(this.tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }

  private async readLoop(): Promise<void> {
    if (!this.proc.stdout || typeof this.proc.stdout === "number") return;
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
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
          if (!line.trim()) continue;
          let msg: unknown;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg === null || typeof msg !== "object" || Array.isArray(msg)) continue;
          this.dispatch(msg as Json);
        }
      }
    } catch { /* stream ended */ }
  }

  private dispatch(msg: Json): void {
    if (msg.type === "response" && typeof msg.id === "string") {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.success === true) waiter.resolve(msg.data);
      else waiter.reject(new Error(typeof msg.error === "string" ? msg.error : "Pi command failed"));
      return;
    }
    this.onEvent(msg);
  }
}
