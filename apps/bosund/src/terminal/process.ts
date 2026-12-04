import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { terminalAccount, type TerminalAccount } from "./account.ts";
import { withTerminalCwd, type TerminalDirectory } from "./cwd.ts";
import { TERMINAL_SESSION_ARG, TERMINAL_SESSION_CWD, TERMINAL_SESSION_ENV, type SessionEvent } from "./session.ts";
import { absoluteLaunchDirectory, spawnProject } from "../project-spawn.ts";

export const MAX_PTY_WRITE_BYTES = 8 * 1024;
const MAX_PENDING_INPUT_BYTES = 64 * 1024;
const MAX_PENDING_ACTIONS = 64;
// Bun 1.4.3 on Linux can flush a page-sized write without firing drain.
const NATIVE_WRITE_BYTES = process.platform === "linux" ? 1024 : MAX_PTY_WRITE_BYTES;

type PtyAction = { data: Uint8Array; offset: number } | { cols: number; rows: number };

interface TerminalOptions {
  cols: number;
  rows: number;
  /** Consume bytes synchronously. Return false when the sink cannot accept more output. */
  onData(bytes: Uint8Array): boolean;
}

interface TerminalExit {
  code: number | null;
  signal: string | null;
}

function validateSize(cols: number, rows: number): void {
  if (![cols, rows].every((value) => Number.isInteger(value) && value >= 1 && value <= 500)) {
    throw new RangeError("Invalid terminal dimensions");
  }
}

/** Invoked only by the isolated supervisor. */
export function openVerifiedTerminal(
  directory: TerminalDirectory, options: TerminalOptions, account: TerminalAccount = terminalAccount(),
) {
  const { shell, homedir, username } = account;
  try {
    if (!username || !isAbsolute(homedir) || !shell || !isAbsolute(shell) || !statSync(shell).isFile()) throw new Error();
    accessSync(shell, constants.X_OK);
  } catch {
    throw new Error("Daemon login shell is unavailable");
  }

  const env = projectTerminalEnvironment(account, directory.path);
  return withTerminalCwd(directory, () => spawnLocalPty([shell, "-l"], undefined, env, options));
}

export function projectTerminalEnvironment(
  { homedir, username, shell }: TerminalAccount,
  cwd: string,
): Record<string, string> {
  return {
    HOME: homedir,
    USER: username,
    SHELL: shell,
    // Use the system xterm entry and a UTF-8 locale independently of the daemon's environment.
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    PWD: cwd,
  };
}

/** Low-level spawn for trusted daemon code and local fixtures. */
export function spawnLocalPty(
  argv: string[],
  cwd: string | undefined,
  env: Record<string, string>,
  { cols, rows, onData }: TerminalOptions,
) {
  validateSize(cols, rows);
  let closing = false;
  let pendingWriteBytes = 0;
  let queuedInputBytes = 0;
  const queuedActions: PtyAction[] = [];
  const { promise: streamEnded, resolve: finishStream } = Promise.withResolvers<void>();

  const startup = Promise.withResolvers<boolean>();
  const cleanup = Promise.withResolvers<void>();
  let ready = false;
  let loginExit: TerminalExit | undefined;
  // The keeper starts in the project root. Keep Bun's project config
  // autoload disabled here and in the compiled daemon build.
  const entry = import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath, TERMINAL_SESSION_ARG]
    : [process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "session.ts")];
  const child = spawnProject({
    cmd: [...entry, ...argv],
    ...(cwd !== undefined && { cwd: "/" }),
    env: {
      [TERMINAL_SESSION_ENV]: JSON.stringify(env),
      ...(cwd !== undefined && { [TERMINAL_SESSION_CWD]: absoluteLaunchDirectory(cwd) }),
    },
    ipc(event: SessionEvent) {
      if (event.kind === "ready") {
        ready = true;
        startup.resolve(true);
        if (closing) requestClose();
      } else if (event.kind === "closing") {
        cleanup.resolve();
      } else {
        loginExit = { code: event.code, signal: event.signal };
        disconnect();
      }
    },
    terminal: {
      cols,
      rows,
      data(_terminal, bytes) {
        if (closing) return;
        try {
          if (onData(bytes) === true) return;
        } catch {
          // Sink errors can contain terminal data. Stop the session without logging them.
        }
        close();
      },
      drain() {
        pendingWriteBytes = 0;
        try { flushActions(); }
        catch { void close(); }
      },
      exit() { finishStream(); },
    },
  });
  const terminal = child.terminal!;

  function clearQueuedActions(): void {
    queuedActions.length = 0;
    queuedInputBytes = 0;
  }

  function flushActions(): void {
    while (!closing && !terminal.closed && pendingWriteBytes === 0 && queuedActions.length > 0) {
      const action = queuedActions[0]!;
      if ("data" in action) {
        const chunk = action.data.subarray(action.offset, action.offset + NATIVE_WRITE_BYTES);
        action.offset += chunk.byteLength;
        queuedInputBytes -= chunk.byteLength;
        if (action.offset === action.data.byteLength) queuedActions.shift();
        // Only one chunk can be waiting in Bun's internal buffer.
        pendingWriteBytes = chunk.byteLength;
        terminal.write(chunk);
      } else {
        queuedActions.shift();
        terminal.resize(action.cols, action.rows);
      }
    }
  }

  function enqueue(action: PtyAction): boolean {
    if (closing || terminal.closed) return false;
    const bytes = "data" in action ? action.data.byteLength : 0;
    if (pendingWriteBytes + queuedInputBytes + bytes > MAX_PENDING_INPUT_BYTES ||
        queuedActions.length >= MAX_PENDING_ACTIONS) return false;
    queuedActions.push(action);
    queuedInputBytes += bytes;
    try { flushActions(); }
    catch (error) {
      void close();
      throw error;
    }
    return true;
  }

  function closeTerminal(): void {
    if (!terminal.closed) terminal.close();
    finishStream();
  }

  function disconnect(): void {
    try { child.disconnect(); } catch { /* Already gone. */ }
  }

  function requestClose(): void {
    try { child.send({ close: true }); }
    catch { disconnect(); }
  }

  function close(): Promise<TerminalExit> {
    if (!closing) {
      closing = true;
      clearQueuedActions();
      if (ready) requestClose();
    }
    return exited;
  }

  const exited = (async (): Promise<TerminalExit> => {
    try {
      await child.exited;
      // Drain pending PTY reads even if a disassociated process still holds the slave open.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([streamEnded, new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 100);
        })]);
      } finally {
        clearTimeout(deadline);
      }
      return loginExit ?? { code: child.exitCode, signal: null };
    } finally {
      startup.resolve(false);
      cleanup.resolve();
      closing = true;
      clearQueuedActions();
      closeTerminal();
    }
  })();

  return {
    ready: startup.promise,
    cleanupStarted: cleanup.promise,
    exited,
    close,
    clearQueuedActions,
    discard(force = false): Promise<TerminalExit> {
      const result = close();
      if (force || !ready) disconnect();
      if (force) closeTerminal();
      return result;
    },
    /** False means this chunk was not accepted. */
    write(bytes: Uint8Array): boolean {
      if (bytes.byteLength > MAX_PTY_WRITE_BYTES) throw new RangeError("Terminal input is too large");
      if (bytes.byteLength === 0) return !closing && !terminal.closed;
      return enqueue({ data: new Uint8Array(bytes), offset: 0 });
    },
    resize(cols: number, rows: number): boolean {
      validateSize(cols, rows);
      return enqueue({ cols, rows });
    },
  };
}
