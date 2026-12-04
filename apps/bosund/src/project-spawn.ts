import { dlopen } from "bun:ffi";
// Node child_process is used only for the Claude SDK transport, which requires Node ChildProcess streams and events.
import {
  spawn as spawnNode,
  type ChildProcess,
  type ChildProcessByStdio,
  type SpawnOptionsWithoutStdio,
  type StdioOptions,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { closeSync, constants as fsConstants, writeSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const PROJECT_EXEC_ARG = "__project-exec";

const STATUS_FD = 3;
const F_SETFD = 2;
const F_GETFL = 3;
const F_SETFL = 4;
const FD_CLOEXEC = 1;
const SIG_DFL = 0;
const SIG_IGN = 1;
const MAX_STATUS_BYTES = 256;

const POSIX_ERRNO_MESSAGES: Record<string, string> = {
  EACCES: "permission denied",
  EAGAIN: "resource temporarily unavailable",
  EBADF: "bad file descriptor",
  EFAULT: "bad address",
  EINVAL: "invalid argument",
  EIO: "i/o error",
  EISDIR: "illegal operation on a directory",
  ELOOP: "too many symbolic links encountered",
  EMFILE: "too many open files",
  ENAMETOOLONG: "name too long",
  ENFILE: "file table overflow",
  ENOENT: "no such file or directory",
  ENOEXEC: "exec format error",
  ENOMEM: "not enough memory",
  ENOTDIR: "not a directory",
  EPERM: "operation not permitted",
  ETXTBSY: "text file is busy",
};

interface LaunchFailurePayload {
  code: string;
  errno?: number;
}

export type ProjectSubprocess<
  In extends Bun.SpawnOptions.Writable = "ignore",
  Out extends Bun.SpawnOptions.Readable = "pipe",
  Err extends Bun.SpawnOptions.Readable = "inherit",
> = Bun.Subprocess<In, Out, Err> & {
  /** Resolves once the child has entered `cwd` and replaced itself via `execve`, or rejects with a native errno error. */
  readonly launched: Promise<void>;
};

export function absoluteLaunchDirectory(cwd: string): string {
  return isAbsolute(cwd) ? cwd : resolve(cwd);
}

/** Keep the parent's posix_spawn cwd handling away from project filesystems. */
export function projectLaunch(
  argv: readonly string[],
  cwd?: string,
  path?: string,
  statusFd?: number,
  blockingStdout = false,
): { argv: string[]; cwd: string | undefined; wrapped: boolean } {
  if (!cwd || cwd === "/") return { argv: [...argv], cwd, wrapped: false };
  const entry = import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath, PROJECT_EXEC_ARG]
    : [process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "project-spawn.ts")];
  const directory = absoluteLaunchDirectory(cwd);
  const searchPath = path || process.env.PATH || "/usr/bin:/bin";
  // Keep user-controlled command and arguments after `--`, never through a shell.
  return {
    argv: [...entry, statusFd === STATUS_FD ? String(STATUS_FD) : "0", directory, searchPath,
      ...(blockingStdout ? ["--blocking-stdout"] : []), "--", ...argv],
    cwd: "/",
    wrapped: true,
  };
}

function createLaunchError(payload: LaunchFailurePayload): NodeJS.ErrnoException {
  const code = /^[A-Z][A-Z0-9_]{1,31}$/.test(payload.code) ? payload.code : "ENOENT";
  const tableErrno = (constants.errno as Record<string, number | undefined>)[code];
  const rawErrno = typeof payload.errno === "number" && Number.isInteger(payload.errno) && payload.errno !== 0
    ? payload.errno
    : tableErrno;
  const errno = rawErrno !== undefined ? -Math.abs(rawErrno) : undefined;
  const detail = POSIX_ERRNO_MESSAGES[code] ?? "spawn failed";
  const error = new Error(`${code}: ${detail}, spawn`) as NodeJS.ErrnoException;
  error.code = code;
  if (errno !== undefined) error.errno = errno;
  error.syscall = "spawn";
  return error;
}

function parseLaunchFailure(text: string): NodeJS.ErrnoException | undefined {
  if (!text) return;
  try {
    const parsed = JSON.parse(text) as Partial<LaunchFailurePayload> | null;
    if (parsed && typeof parsed.code === "string") {
      return createLaunchError({
        code: parsed.code,
        ...(typeof parsed.errno === "number" && { errno: parsed.errno }),
      });
    }
  } catch {
    // Truncated or malformed status still indicates launch failed before execve.
  }
  return createLaunchError({ code: "EIO" });
}

async function readLaunchStatus(fd: number): Promise<void> {
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8");
  try {
    const reader = Bun.file(fd).stream().getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = MAX_STATUS_BYTES - bytes;
        if (remaining > 0) {
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          text += decoder.decode(slice, { stream: true });
          bytes += slice.byteLength;
        }
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  } finally {
    try { closeSync(fd); } catch { /* Already closed. */ }
  }
  const error = parseLaunchFailure(text);
  if (error) throw error;
}

export function spawnProject<
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(options: Bun.SpawnOptions.SpawnOptions<In, Out, Err> & {
  cmd: string[];
  blockingStdout?: boolean;
}): ProjectSubprocess<In, Out, Err> {
  const { cmd, cwd, stdin, stdout, stderr, blockingStdout, ...rest } = options;
  if (cmd.length === 0) throw new TypeError("cmd must not be empty");
  if (rest.ipc && cwd && cwd !== "/") throw new Error("An IPC child must enter its project directory itself");
  if (!cwd || cwd === "/") {
    const proc = Bun.spawn(cmd, {
      ...rest,
      ...(stdin !== undefined && { stdin }),
      ...(stdout !== undefined && { stdout }),
      ...(stderr !== undefined && { stderr }),
      ...(cwd === "/" && { cwd: "/" }),
    }) as Bun.Subprocess<In, Out, Err>;
    return Object.assign(proc, { launched: Promise.resolve() });
  }
  const launch = projectLaunch(cmd, cwd, rest.env?.PATH, STATUS_FD, blockingStdout);
  const stdio = [
    stdin ?? "ignore",
    stdout ?? "pipe",
    stderr ?? "inherit",
    "pipe",
  ] as [In, Out, Err, "pipe"];
  const proc = Bun.spawn(launch.argv, {
    ...(rest as Omit<Bun.SpawnOptions.SpawnOptions<In, Out, Err>, "stdin" | "stdout" | "stderr" | "cwd">),
    cwd: "/",
    stdio,
  } as unknown as Bun.SpawnOptions.SpawnOptions<In, Out, Err>);
  const statusFd = (proc as unknown as { stdio: unknown[] }).stdio[STATUS_FD];
  const launched = typeof statusFd === "number" ? readLaunchStatus(statusFd) : Promise.resolve();
  // Prevent unhandled rejections when callers only inspect `exited` or kill before awaiting `launched`.
  void launched.catch(() => {});
  return Object.assign(proc, { launched });
}

export type NodeProjectSpawnOptions = Omit<SpawnOptionsWithoutStdio, "stdio"> & {
  stdio?: [StdioOptions, StdioOptions, StdioOptions] | "pipe" | "ignore" | "inherit";
};

function normalizeNodeStdio(stdio: NodeProjectSpawnOptions["stdio"]): [unknown, unknown, unknown] {
  if (Array.isArray(stdio)) return [stdio[0] ?? "pipe", stdio[1] ?? "pipe", stdio[2] ?? "pipe"];
  const fill = stdio ?? "pipe";
  return [fill, fill, fill];
}

/** Node ChildProcess counterpart of `spawnProject` that preserves async `'error'` vs `'exit'` semantics. */
export function spawnNodeProject(
  command: string,
  args: readonly string[],
  options: Omit<NodeProjectSpawnOptions, "stdio"> & { stdio: ["pipe", "pipe", "ignore"] },
): ChildProcessByStdio<Writable, Readable, null>;
export function spawnNodeProject(
  command: string,
  args: readonly string[],
  options?: NodeProjectSpawnOptions,
): ChildProcess;
export function spawnNodeProject(
  command: string,
  args: readonly string[],
  options: NodeProjectSpawnOptions = {},
): ChildProcess {
  const { cwd, stdio, ...rest } = options;
  const cwdPath = typeof cwd === "string" ? cwd : cwd?.pathname;
  if (!cwdPath || cwdPath === "/") {
    return spawnNode(command, args, {
      ...rest,
      ...(cwdPath === "/" && { cwd: "/" }),
      ...(stdio !== undefined && { stdio: stdio as StdioOptions }),
    });
  }
  const launch = projectLaunch([command, ...args], cwdPath, rest.env?.PATH, STATUS_FD);
  const [s0, s1, s2] = normalizeNodeStdio(stdio);
  const child = spawnNode(launch.argv[0]!, launch.argv.slice(1), {
    ...rest,
    cwd: "/",
    stdio: [s0, s1, s2, "pipe"] as StdioOptions,
  });
  const statusStream = child.stdio[STATUS_FD];
  if (!statusStream) return child;

  const rawEmit = child.emit.bind(child);
  let statusDone = false;
  let launchFailure: NodeJS.ErrnoException | undefined;
  let pendingExit: [number | null, NodeJS.Signals | null] | undefined;
  let pendingClose: [number | null, NodeJS.Signals | null] | undefined;

  child.emit = ((event: string | symbol, ...emitArgs: unknown[]) => {
    if (event === "exit" && !statusDone) {
      pendingExit = emitArgs as [number | null, NodeJS.Signals | null];
      return false;
    }
    if (event === "close" && !statusDone) {
      pendingClose = emitArgs as [number | null, NodeJS.Signals | null];
      return false;
    }
    if ((event === "exit" || event === "close") && launchFailure) return false;
    return rawEmit(event, ...emitArgs);
  }) as typeof child.emit;

  const chunks: Buffer[] = [];
  let bytes = 0;
  statusStream.on("data", (chunk: Buffer | string) => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const remaining = MAX_STATUS_BYTES - bytes;
    if (remaining > 0) {
      chunks.push(buffer.byteLength > remaining ? buffer.subarray(0, remaining) : buffer);
      bytes += Math.min(buffer.byteLength, remaining);
    }
  });
  const finish = () => {
    if (statusDone) return;
    statusDone = true;
    const text = Buffer.concat(chunks).toString("utf8");
    const failure = parseLaunchFailure(text);
    if (failure) {
      launchFailure = failure;
      rawEmit("error", failure);
      return;
    }
    if (pendingExit) rawEmit("exit", ...pendingExit);
    if (pendingClose) rawEmit("close", ...pendingClose);
  };
  statusStream.once("end", finish);
  statusStream.once("close", finish);
  statusStream.once("error", finish);
  return child;
}

function childLibc() {
  return dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
    signal: { args: ["i32", "usize"], returns: "usize" },
  }).symbols;
}

function writeLaunchFailure(fd: number | undefined, error: unknown): void {
  if (fd === undefined) return;
  const err = error as { code?: unknown; errno?: unknown } | null | undefined;
  const code = typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code) ? err.code : "EIO";
  const errno = typeof err?.errno === "number" && Number.isInteger(err.errno) && err.errno !== 0 ? -Math.abs(err.errno) : undefined;
  const payload = JSON.stringify(errno !== undefined ? { code, errno } : { code });
  try { writeSync(fd, payload); } catch { /* Parent may have timed out and closed the pipe. */ }
  try { closeSync(fd); } catch { /* Ignore close errors on exit. */ }
}

/** Run only in the child. Replacing it preserves the PID, PGID, pipes, signal dispositions, and errno refusals. */
export function runProjectExec(args: string[]): number {
  const [statusFdRaw, cwd, searchPath] = args;
  const blockingStdout = args[3] === "--blocking-stdout";
  const [separator, command, ...argv] = args.slice(blockingStdout ? 4 : 3);
  const statusFd = statusFdRaw === String(STATUS_FD) ? STATUS_FD : undefined;
  const libc = process.platform === "darwin" || process.platform === "linux" ? childLibc() : undefined;
  if (statusFd !== undefined && libc) {
    // The kernel closes FD_CLOEXEC automatically when execve succeeds so the target never inherits it.
    libc.fcntl(statusFd, F_SETFD, FD_CLOEXEC);
  }
  if (separator !== "--" || !cwd || !isAbsolute(cwd) || searchPath === undefined || !command) {
    writeLaunchFailure(statusFd, { code: "EINVAL", errno: constants.errno.EINVAL });
    return 126;
  }
  try {
    process.chdir(cwd);
  } catch (error) {
    writeLaunchFailure(statusFd, error);
    return 126;
  }
  const executable = command.includes("/") ? command : Bun.which(command, { PATH: searchPath });
  if (!executable) {
    writeLaunchFailure(statusFd, { code: "ENOENT", errno: constants.errno.ENOENT });
    return 127;
  }
  if (blockingStdout) {
    // Compiled Bun can mark stdout nonblocking during startup, even for an
    // inherited POSIX pipe. Restore the mode after startup, immediately before exec.
    const flags = libc?.fcntl(1, F_GETFL, 0) ?? -1;
    if (flags < 0 || ((flags & fsConstants.O_NONBLOCK) !== 0 &&
        libc?.fcntl(1, F_SETFL, flags & ~fsConstants.O_NONBLOCK) !== 0)) {
      writeLaunchFailure(statusFd, { code: "EIO", errno: constants.errno.EIO });
      return 126;
    }
  }
  // Bun's runtime ignores SIGPIPE and SIGXFSZ, and POSIX preserves SIG_IGN across execve.
  // Restore default dispositions immediately before execve to match direct posix_spawn launches.
  const sigpipe = constants.signals.SIGPIPE;
  const sigxfsz = constants.signals.SIGXFSZ;
  if (libc) {
    if (sigpipe) libc.signal(sigpipe, SIG_DFL);
    if (sigxfsz) libc.signal(sigxfsz, SIG_DFL);
  }
  try {
    if (!process.execve) throw Object.assign(new Error("execve unavailable"), { code: "ENOSYS" });
    process.execve(executable, [command, ...argv], process.env);
  } catch (error) {
    if (libc && sigpipe) libc.signal(sigpipe, SIG_IGN);
    writeLaunchFailure(statusFd, error);
    return 126;
  }
  writeLaunchFailure(statusFd, { code: "EIO", errno: constants.errno.EIO });
  return 126;
}

if (import.meta.main) process.exit(runProjectExec(process.argv.slice(2)));
