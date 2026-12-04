// node:fs: Bun has no native readlink/rename/chmod; used for /proc/<pid>/exe and the atomic pid file swap.
import { chmodSync, readlinkSync, renameSync, rmSync } from "node:fs";
import type { BosunPaths } from "./config.ts";
import { type Runner, runArgv } from "./exec.ts";

/**
 * What identifies a process beyond its (recyclable) pid: the executable it runs
 * and when it started. A pid reused after a crash or reboot has a different
 * start time, and usually a different executable.
 */
export interface ProcessIdentity {
  exe: string;
  /** Opaque, compared for equality only. Linux: `<boot_id>:<starttime ticks>`; macOS: `ps -o lstart=` in UTC. */
  startedAt: string;
}

export interface PidRecord extends ProcessIdentity {
  pid: number;
  /** Random per daemon start, so a daemon only ever removes its own pid file. */
  nonce: string;
}

/** Reads a process identity; null when it cannot be read (gone, or not inspectable). */
export type IdentityReader = (pid: number) => Promise<ProcessIdentity | null>;

const DELETED = " (deleted)";

async function linuxIdentity(pid: number): Promise<ProcessIdentity | null> {
  try {
    let exe = readlinkSync(`/proc/${pid}/exe`);
    // The binary was replaced (e.g. an upgrade) while the process kept running.
    if (exe.endsWith(DELETED)) exe = exe.slice(0, -DELETED.length);
    const stat = await Bun.file(`/proc/${pid}/stat`).text();
    // Field 2 (comm) may contain spaces and parentheses; fields 3.. follow the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const starttime = fields[22 - 3];
    const bootId = (await Bun.file("/proc/sys/kernel/random/boot_id").text()).trim();
    if (!starttime || !/^\d+$/.test(starttime) || bootId === "") return null;
    return { exe, startedAt: `${bootId}:${starttime}` };
  } catch {
    return null;
  }
}

let procPidPath: ((pid: number) => string | null) | null | undefined;

/**
 * Executable path of a process via libproc's proc_pidpath (bun:ffi). `ps -o comm=`
 * is not used: on macOS it reports argv[0] ("bun", "sleep"), not the executable.
 */
async function darwinExe(pid: number): Promise<string | null> {
  if (procPidPath === undefined) {
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const lib = dlopen("/usr/lib/libproc.dylib", {
        proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      });
      procPidPath = (p) => {
        const buf = new Uint8Array(4096); // PROC_PIDPATHINFO_MAXSIZE
        const n = lib.symbols.proc_pidpath(p, ptr(buf), buf.length);
        return n > 0 ? new TextDecoder().decode(buf.subarray(0, n)) : null;
      };
    } catch {
      procPidPath = null;
    }
  }
  return procPidPath ? procPidPath(pid) : null;
}

async function darwinIdentity(pid: number, run: Runner): Promise<ProcessIdentity | null> {
  const exe = await darwinExe(pid);
  if (exe === null) return null;
  // Fixed locale and zone: the daemon (launchd env) and `bosun status` (shell env) must agree.
  const res = await run(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
    timeoutMs: 5_000,
  });
  const startedAt = res.stdout.trim().replace(/\s+/g, " ");
  return res.exitCode === 0 && startedAt !== "" ? { exe, startedAt } : null;
}

export function processIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: Runner = runArgv,
): Promise<ProcessIdentity | null> {
  if (platform === "linux") return linuxIdentity(pid);
  if (platform === "darwin") return darwinIdentity(pid, run);
  return Promise.resolve(null);
}

/** Strict parse; anything else (including the old bare-number format) is null. */
export function parsePidRecord(text: string): PidRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "exe,nonce,pid,startedAt") return null;
  if (typeof v.pid !== "number" || !Number.isSafeInteger(v.pid) || v.pid <= 0) return null;
  for (const k of ["exe", "startedAt", "nonce"] as const) {
    if (typeof v[k] !== "string" || v[k] === "") return null;
  }
  return v as unknown as PidRecord;
}

/** Record this process as the daemon. Written to a temp file and renamed, so readers never see half a record. */
export async function writePidFile(
  paths: BosunPaths,
  nonce: string = crypto.randomUUID(),
  identity: IdentityReader = processIdentity,
): Promise<PidRecord> {
  const self = await identity(process.pid);
  if (self === null) throw new Error("cannot read this process's executable and start time");
  const record: PidRecord = { pid: process.pid, exe: self.exe, startedAt: self.startedAt, nonce };
  const tmp = `${paths.pidFile}.${process.pid}.tmp`;
  await Bun.write(tmp, `${JSON.stringify(record)}\n`);
  chmodSync(tmp, 0o600);
  renameSync(tmp, paths.pidFile);
  return record;
}

/** Remove the pid file, but only if `text` is still its content (another daemon may have replaced it). */
async function removeIfUnchanged(paths: BosunPaths, text: string): Promise<void> {
  try {
    const file = Bun.file(paths.pidFile);
    if ((await file.exists()) && (await file.text()) === text) rmSync(paths.pidFile);
  } catch {
    // Already gone or not ours to remove.
  }
}

/** Remove the pid file if it belongs to the daemon that wrote `nonce`. */
export async function removeOwnPidFile(paths: BosunPaths, nonce: string): Promise<void> {
  try {
    const file = Bun.file(paths.pidFile);
    if (!(await file.exists())) return;
    const text = await file.text();
    if (parsePidRecord(text)?.nonce === nonce) rmSync(paths.pidFile);
  } catch {
    // ignore
  }
}

export interface DaemonPidOptions {
  identity?: IdentityReader;
}

/**
 * PID of the live daemon recorded in the pid file, or null. The record only
 * counts while a process with that pid runs the recorded executable and started
 * at the recorded time; after a crash or reboot the pid can belong to anything
 * (even another `bun … daemon`). Stale or old-format files are removed.
 */
export async function daemonPid(paths: BosunPaths, options: DaemonPidOptions = {}): Promise<number | null> {
  const file = Bun.file(paths.pidFile);
  if (!(await file.exists())) return null;
  const text = await file.text();
  const record = parsePidRecord(text);
  if (record === null) {
    await removeIfUnchanged(paths, text);
    return null;
  }
  let otherUser = false;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") {
      await removeIfUnchanged(paths, text);
      return null;
    }
    otherUser = true;
  }
  const current = await (options.identity ?? processIdentity)(record.pid);
  if (current === null) {
    // Our own process we cannot inspect: keep the conservative answer and leave the file.
    // Another user's process cannot be our daemon, which runs as this user.
    if (!otherUser) return record.pid;
    await removeIfUnchanged(paths, text);
    return null;
  }
  if (current.exe === record.exe && current.startedAt === record.startedAt) return record.pid;
  await removeIfUnchanged(paths, text);
  return null;
}
