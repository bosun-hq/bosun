import { TERMINAL_FRAME_BYTES, type TerminalExit } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import { slotLock } from "../enrollment.ts";
import { openVerifiedTerminal } from "./process.ts";
import type { TerminalAccount } from "./account.ts";
import type { TerminalDirectory } from "./cwd.ts";
import { TerminalRing } from "./ring.ts";

type Dimensions = { cols: number; rows: number };
type Action = { data: Uint8Array } | Dimensions | { close: true };
type Request =
  | ({ kind: "open"; directory: TerminalDirectory; fixtureAccount?: TerminalAccount } & Dimensions)
  | { kind: "attach"; attachment: string; after: number }
  | { kind: "detach"; attachment: string }
  | { kind: "read"; attachment: string; after: number; bytes: number }
  | { kind: "action"; attachment: string; action: Action }
  | { kind: "close"; reason: "idle" | "expired" }
  | { kind: "discard" };
export type TerminalWorkerRequest = Request & { terminal: string };
type WorkerRequest = TerminalWorkerRequest & { request?: number };

export type TerminalWorkerResult =
  | { kind: "range"; start: number; end: number; exit?: TerminalExit; data?: Uint8Array }
  | { kind: "ok" | "stale" | "unavailable" | "invalid_cursor" };

type WorkerEvent =
  | { kind: "ready"; version: number }
  | { kind: "changed" | "exited" | "discarded"; terminal: string }
  | { kind: "detached"; terminal: string; attachment: string }
  | { kind: "reply"; request: number; result: TerminalWorkerResult };

export const TERMINAL_SUPERVISOR_ARG = "__terminal-supervisor";
// This IPC is private to the daemon. The installed executable can be
// replaced while the daemon still has the previous build in memory.
const IPC_VERSION = 1;
const IPC_DEADLINE = 8_000;
// Leave room for the policy poll and the process keeper to start HUP on disconnect.
const DISCARD_START_DEADLINE = 2_000;

export class TerminalSupervisor {
  private readonly child;
  private next = 0;
  private readonly pending = new Map<number, (result: TerminalWorkerResult) => void>();
  private readonly startup = Promise.withResolvers<boolean>();
  private started = false;
  private closed = false;

  constructor(
    home: string,
    notify: (event: Exclude<WorkerEvent, { kind: "ready" | "reply" }>) => void,
    private readonly lost: () => void,
    workerEntry?: readonly string[],
  ) {
    const compiled = import.meta.path.startsWith("/$bunfs/");
    const entry = workerEntry ?? (compiled ? [process.execPath, TERMINAL_SUPERVISOR_ARG] : [process.execPath, import.meta.path]);
    this.child = Bun.spawn([...entry, home, String(IPC_VERSION)], {
      env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      ipc: (message: WorkerEvent) => {
        if (this.closed) return;
        if (message.kind === "ready") {
          if (message.version !== IPC_VERSION) { this.fail(); return; }
          this.started = true;
          this.startup.resolve(true);
        }
        else if (message.kind === "reply") this.pending.get(message.request)?.(message.result);
        else if (this.started) notify(message);
      },
      onDisconnect: () => this.fail(),
    });
    void this.child.exited.then(() => this.fail());
  }

  get exited(): Promise<number> { return this.child.exited; }

  async ready(): Promise<boolean> {
    const timeout = setTimeout(() => this.fail(), IPC_DEADLINE);
    try { return await this.startup.promise; }
    finally { clearTimeout(timeout); }
  }

  request(message: TerminalWorkerRequest): Promise<TerminalWorkerResult> {
    if (!this.started || this.closed || this.pending.size >= 1024) return Promise.resolve({ kind: "unavailable" });
    const request = this.next++;
    return new Promise(resolve => {
      const deadline = message.kind === "discard" ? DISCARD_START_DEADLINE : IPC_DEADLINE;
      const timer = setTimeout(() => this.fail(), deadline);
      this.pending.set(request, result => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(result);
      });
      if (!this.send({ ...message, request })) this.pending.get(request)?.({ kind: "unavailable" });
    });
  }

  async discard(terminal: string): Promise<TerminalWorkerResult> {
    const result = await this.request({ kind: "discard", terminal });
    if (result.kind !== "ok" && result.kind !== "stale") this.fail();
    return result;
  }

  send(message: WorkerRequest): boolean {
    if (!this.started || this.closed) return false;
    try { this.child.send(message); return true; }
    catch { this.fail(); return false; }
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    this.startup.resolve(false);
    for (const resolve of this.pending.values()) resolve({ kind: "unavailable" });
    try { this.child.disconnect(); } catch { /* Already gone. */ }
    // A worker that never completed the handshake has never been sent a
    // terminal request. Reap it even if it cannot handle IPC disconnect.
    // A ready worker must instead keep its lock until its PTY keepers drain.
    if (!this.started && this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill("SIGKILL"); } catch { /* Exited concurrently. */ }
    }
    this.lost();
  }

  async stop(): Promise<void> {
    this.fail();
    await this.exited;
  }
}

interface WorkerTerminal {
  ring: TerminalRing;
  pty: ReturnType<typeof openVerifiedTerminal>;
  attachment?: string;
  changed: boolean;
  discarded: boolean;
  reason: TerminalExit["reason"];
  exit?: TerminalExit;
}

export async function runTerminalSupervisor(home: string, version: string | undefined): Promise<number> {
  if (version !== String(IPC_VERSION) || !process.send || !process.connected) return 1;
  let stopping = false;
  const { promise: disconnected, resolve: finish } = Promise.withResolvers<void>();
  const disconnect = () => {
    stopping = true;
    finish();
  };
  process.once("disconnect", disconnect);
  process.once("SIGINT", disconnect);
  process.once("SIGTERM", disconnect);

  let release: (() => void) | null = null;
  // The previous supervisor holds the lock until its last PTY session is empty.
  for (let attempt = 0; attempt < 60 && process.connected && !stopping && !release; attempt++) {
    release = slotLock(bosunPaths(home), "terminal");
    if (!release) await Promise.race([Bun.sleep(100), disconnected]);
  }
  if (!release) return 1;
  const sessions = new Map<string, WorkerTerminal>();
  const emit = (event: WorkerEvent) => {
    if (stopping || !process.connected) return;
    try {
      process.send?.(event, error => { if (error) disconnect(); });
    } catch {
      disconnect();
    }
  };
  const change = (terminal: string, session: WorkerTerminal) => {
    if (!session.changed && !session.discarded && session.attachment) {
      session.changed = true;
      emit({ kind: "changed", terminal });
    }
  };
  function close(session: WorkerTerminal, reason: TerminalExit["reason"]): void {
    if (session.reason === "exited" && !session.exit) {
      session.reason = reason;
      void session.pty.close().catch(disconnect);
    }
  }
  async function execute(message: WorkerRequest): Promise<TerminalWorkerResult> {
    const { terminal } = message;
    if (message.kind === "open") {
      if (sessions.has(terminal) || sessions.size >= 8) return { kind: "unavailable" };
      const ring = new TerminalRing();
      const pty = openVerifiedTerminal(message.directory, {
        cols: message.cols, rows: message.rows,
        onData(bytes) {
          if (!session.discarded) {
            ring.append(bytes);
            change(terminal, session);
          }
          return true;
        },
      }, message.fixtureAccount);
      const session: WorkerTerminal = { pty, ring, changed: false, discarded: false, reason: "exited" };
      sessions.set(terminal, session);
      void pty.exited.then(exit => {
        session.exit = { ...exit, reason: session.reason };
        emit({ kind: "exited", terminal });
      }, disconnect);
      if (!await pty.ready) {
        sessions.delete(terminal);
        return { kind: "unavailable" };
      }
      return { kind: "ok" };
    }
    const session = sessions.get(terminal);
    if (!session || session.discarded) return { kind: "stale" };
    const { ring } = session;
    switch (message.kind) {
      case "attach":
        if (message.after > ring.end) return { kind: "invalid_cursor" };
        // A healthy idle probe rotates the handle while admitted actions are still draining.
        // Only detachment or an unwritable action clears that queue.
        session.attachment = message.attachment;
        session.changed = false;
        return { kind: "range", start: ring.start, end: ring.end, ...(session.exit && { exit: session.exit }) };
      case "detach":
        if (session.attachment === message.attachment) {
          session.pty.clearQueuedActions();
          delete session.attachment;
        }
        return { kind: "ok" };
      case "read": {
        if (session.attachment !== message.attachment) return { kind: "stale" };
        session.changed = false;
        const data = message.after >= ring.start && message.after < ring.end
          ? ring.read(message.after, Math.min(message.bytes, TERMINAL_FRAME_BYTES)) : undefined;
        return { kind: "range", start: ring.start, end: ring.end, ...(session.exit && { exit: session.exit }), ...(data && { data }) };
      }
      case "action": {
        if (session.attachment !== message.attachment) return { kind: "stale" };
        const { action } = message;
        if ("close" in action) {
          close(session, "closed");
          return { kind: "ok" };
        }
        let applied = false;
        try {
          applied = "data" in action ? session.pty.write(action.data) : session.pty.resize(action.cols, action.rows);
        } catch {
          // The PTY can disappear while dispatching an operation.
        }
        if (applied) return { kind: "ok" };
        if (session.exit) return { kind: "stale" };
        session.pty.clearQueuedActions();
        delete session.attachment;
        emit({ kind: "detached", terminal, attachment: message.attachment });
        return { kind: "unavailable" };
      }
      case "close":
        close(session, message.reason);
        return { kind: "ok" };
      case "discard":
        session.discarded = true;
        delete session.attachment;
        ring.clear();
        void session.pty.discard().then(() => {
          if (sessions.get(terminal) === session) sessions.delete(terminal);
          emit({ kind: "discarded", terminal });
        }, disconnect);
        // The keeper reports the first pass of HUP delivery independently of reaping.
        await session.pty.cleanupStarted;
        return { kind: "ok" };
    }
  }
  const receive = (message: WorkerRequest) => {
    if (stopping) return;
    void execute(message).catch((): TerminalWorkerResult => ({ kind: "unavailable" })).then(result => {
      if (message.request !== undefined) emit({ kind: "reply", request: message.request, result });
    });
  };

  try {
    process.on("message", receive);
    emit({ kind: "ready", version: IPC_VERSION });
    await disconnected;
  } finally {
    stopping = true;
    process.off("message", receive);
    for (const session of sessions.values()) {
      session.discarded = true;
      session.ring.clear();
    }
    // The daemon may have disconnected after a close acknowledgement timed
    // out. Drop the keeper IPC and PTY master even for an already-closing PTY.
    await Promise.allSettled([...sessions.values()].map(session => session.pty.discard(true)));
    release();
  }
  return 0;
}

if (import.meta.main) process.exit(await runTerminalSupervisor(process.argv[2] ?? "", process.argv[3]));
