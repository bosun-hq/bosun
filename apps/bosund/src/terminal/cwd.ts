import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, normalize } from "node:path";
import { watchSynchronousPhase } from "../event-loop-watchdog.ts";
import { folderProbeRoot, protectedFolderRoot, runFolderProbeWorker, scheduleFolderProbe, type FolderProbeDelay } from "../projects/folder-probe.ts";

export interface DirectoryIdentity {
  device: string;
  inode: string;
  birthtimeNs: string;
}

export interface TerminalDirectory extends DirectoryIdentity {
  path: string;
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const UNAVAILABLE = "Registered terminal directory is unavailable";

export function readDirectoryIdentity(value: unknown): DirectoryIdentity | undefined {
  if (typeof value !== "object" || !value) return;
  const { device, inode, birthtimeNs } = value as Partial<DirectoryIdentity>;
  if (typeof device === "string" && /^\d{1,20}$/.test(device) &&
      typeof inode === "string" && /^\d{1,20}$/.test(inode) &&
      typeof birthtimeNs === "string" && /^[1-9]\d{0,28}$/.test(birthtimeNs)) {
    return { device, inode, birthtimeNs };
  }
}

export function sameTerminalDirectory(a: TerminalDirectory, b: TerminalDirectory): boolean {
  return a.path === b.path && a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;
}

function linuxStatx() {
  return dlopen("libc.so.6", {
    statx: { args: ["i32", "ptr", "i32", "u32", "ptr"], returns: "i32" },
  }).symbols.statx;
}

let statx: ReturnType<typeof linuxStatx> | undefined;

export function birthtime(fd: number, stat: BigIntStats, path?: string): bigint {
  if (process.platform === "darwin") return stat.birthtimeNs;
  // Bun exposes ctime as birthtime on Linux. Ask the kernel for the creation
  // timestamp on this fd so normal edits do not invalidate it and inode reuse
  // cannot silently authorize a new directory.
  const AT_EMPTY_PATH = 0x1000;
  const AT_SYMLINK_NOFOLLOW = 0x100;
  const STATX_BTIME = 0x0800;
  const data = new Uint8Array(256);
  statx ??= linuxStatx();
  const name = path === undefined ? Uint8Array.of(0) : Buffer.from(path + "\0");
  if (statx(fd, name, path === undefined ? AT_EMPTY_PATH : AT_SYMLINK_NOFOLLOW, STATX_BTIME, data) !== 0) return 0n;
  const view = new DataView(data.buffer);
  if (!(view.getUint32(0, true) & STATX_BTIME) || view.getBigUint64(0x20, true) !== stat.ino) return 0n;
  // Linux statx ABI: stx_btime at 0x50, a signed 64-bit seconds field
  // followed by unsigned 32-bit nanoseconds.
  return view.getBigInt64(0x50, true) * 1_000_000_000n + BigInt(view.getUint32(0x58, true));
}

class InvalidDirectory extends Error {}

function openTerminalDirectory(path: string, classifyErrors = false): { fd: number; directory: TerminalDirectory } {
  if ((process.platform !== "darwin" && process.platform !== "linux") || !isAbsolute(path)) {
    throw new Error(UNAVAILABLE);
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, DIRECTORY_FLAGS);
    const opened = fstatSync(fd, { bigint: true });
    if (realpathSync(path) !== path) throw new InvalidDirectory();
    const named = statSync(path, { bigint: true });
    const born = birthtime(fd, opened);
    if (!opened.isDirectory() || opened.dev !== named.dev || opened.ino !== named.ino || born <= 0n) {
      throw new InvalidDirectory();
    }
    return { fd, directory: { path, device: opened.dev.toString(), inode: opened.ino.toString(), birthtimeNs: born.toString() } };
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (classifyErrors) throw error;
    throw new Error(UNAVAILABLE);
  }
}

/** Capture a pin during trusted registry registration or migration, never on terminal open. */
export function terminalDirectory(path: string): TerminalDirectory | undefined {
  try {
    const { fd, directory } = openTerminalDirectory(path);
    closeSync(fd);
    return directory;
  } catch {
    return undefined;
  }
}

export function verifyTerminalDirectory(expected: TerminalDirectory): boolean {
  const current = terminalDirectory(expected.path);
  return !!current && sameTerminalDirectory(expected, current);
}

/** Recheck a canonical directory name without realpath, which opens the path on Linux. */
export function directoryNameStat(path: string): BigIntStats | undefined {
  if (!isAbsolute(path) || normalize(path) !== path || (path !== "/" && path.endsWith("/"))) return;
  return watchSynchronousPhase("directory_stat", () => {
    try {
      const named = lstatSync(path, { bigint: true });
      if (!named.isDirectory()) return;
      for (let parent = dirname(path); parent !== "/"; parent = dirname(parent)) {
        if (!lstatSync(parent).isDirectory()) return;
      }
      return named;
    } catch { return; }
  });
}

/** Inspect a directory name without opening the directory. Use a probe first when access is needed. */
export function terminalDirectoryName(path: string): TerminalDirectory | undefined {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  try {
    const named = directoryNameStat(path);
    if (!named) return;
    const born = birthtime(-100, named, path);
    if (born <= 0n) return;
    return { path, device: named.dev.toString(), inode: named.ino.toString(), birthtimeNs: born.toString() };
  } catch { return; }
}

/** Recheck a probed pin at use without a second blocking directory open. */
export function verifyDirectoryName(expected: TerminalDirectory): boolean {
  const named = terminalDirectoryName(expected.path);
  return !!named && sameTerminalDirectory(named, expected);
}

export type DirectoryProbe =
  | { status: "ready"; directory: TerminalDirectory }
  | { status: FolderProbeDelay | "missing" | "invalid" | "unavailable" };

const pending = new Map<string, Promise<DirectoryProbe | FolderProbeDelay>>();

function directoryProbeError(error: unknown): DirectoryProbe {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM") return { status: "folder_access" };
  if (code === "ENOENT") return { status: "missing" };
  if (code === "ENOTDIR" || code === "ELOOP" || error instanceof InvalidDirectory) return { status: "invalid" };
  return { status: "unavailable" };
}

/** Dedicated worker entry point. Never call on the daemon event loop. */
export function probeTerminalDirectorySync(path: string): DirectoryProbe {
  try {
    const { fd, directory } = openTerminalDirectory(path, true);
    closeSync(fd);
    return { status: "ready", directory };
  } catch (error) {
    return directoryProbeError(error);
  }
}

/** Keep a TCC-blocked open off the event loop. At most one open can hang for a given path. */
export async function probeTerminalDirectory(path: string, openDirectory: typeof open = open,
  root = folderProbeRoot(path)): Promise<DirectoryProbe> {
  if ((process.platform !== "darwin" && process.platform !== "linux") || !isAbsolute(path)) {
    return { status: "unavailable" };
  }
  const inspect = async (): Promise<DirectoryProbe> => {
    if (openDirectory === open && protectedFolderRoot(root)) {
      return runFolderProbeWorker({ kind: "directory", path }).catch(directoryProbeError);
    }
    try {
      const fd = await openDirectory(path, DIRECTORY_FLAGS);
      try {
        const opened = await fd.stat({ bigint: true });
        if (await realpath(path) !== path) return { status: "invalid" };
        const named = await stat(path, { bigint: true });
        const born = birthtime(fd.fd, opened);
        if (!opened.isDirectory() || opened.dev !== named.dev || opened.ino !== named.ino || born <= 0n) {
          return { status: "invalid" };
        }
        return { status: "ready", directory: { path, device: opened.dev.toString(), inode: opened.ino.toString(), birthtimeNs: born.toString() } };
      } finally {
        await fd.close();
      }
    } catch (error) { return directoryProbeError(error); }
  };
  const result = await scheduleFolderProbe(pending, path, root, inspect);
  return typeof result === "string" ? { status: result } : result;
}

function cwdApi() {
  return dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    fchdir: { args: ["i32"], returns: "i32" },
  }).symbols;
}

let cwd: ReturnType<typeof cwdApi> | undefined;

/** Use only in the isolated supervisor. The spawn callback must be synchronous and inherit cwd. */
export function withTerminalCwd<T>(expected: TerminalDirectory, spawn: () => T): T {
  const { fd, directory } = openTerminalDirectory(expected.path);
  try {
    if (!sameTerminalDirectory(expected, directory)) throw new Error(UNAVAILABLE);
    cwd ??= cwdApi();
    const previous = openSync(".", DIRECTORY_FLAGS);
    try {
      if (cwd.fchdir(fd) !== 0) throw new Error(UNAVAILABLE);
      try {
        return spawn();
      } finally {
        // The supervisor uses absolute paths. Fall back to a safe cwd if its
        // former directory was removed during launch.
        if (cwd.fchdir(previous) !== 0) process.chdir("/");
      }
    } finally {
      closeSync(previous);
    }
  } finally {
    closeSync(fd);
  }
}
