// What the daemon can prove about a process that received a turn (the stop proof of a cancelled paused attempt,
// protocol §5.7). Every read is synchronous: one kernel call or one file read, so an answer and the write that depends
// on it happen without anything running between them. Bun has no API for the boot session or a process's identity.
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { dlopen, ptr } from "bun:ffi";
import { linuxProcVisible } from "./ports/system.ts";
import type { RuntimeId } from "./runtimes/registry.ts";

/** How the daemon started the runtime: in its own process group (today), or in a new one. */
export type LaunchMode = "inherited" | "group";

/** A runtime build whose turn receiver and agent loop were shown, by a real turn, to stay in processes the daemon sees. */
export interface VerifiedContainment {
  readonly runtime: RuntimeId;
  readonly version: string;
  readonly platform: "darwin" | "linux";
  readonly launchMode: LaunchMode;
}

/**
 * Empty in this release: a process that has exited proves nothing, so a submission settles only by a refusal, a proven
 * non-write, the runtime's own end of that turn, or a reboot. An entry is added only after a real-turn check of that
 * exact build on that platform.
 */
export const VERIFIED_CONTAINMENT: readonly VerifiedContainment[] = Object.freeze([]);

/** The receiving process of one submission, as bound before the first byte of the turn was written. */
export interface BoundProcess {
  pid: number;
  /** Exact on macOS (`u:<p_uniqueid>`); on Linux a conservative match (`t:<start ticks>`). */
  key: string;
  group: number;
  /** The process namespace the pid belongs to. */
  ns: string;
  /** Diagnostic only: the launcher's in-place exec changes it. */
  exe: string;
  mode: LaunchMode;
  /** The runtime build, when the host knows it exactly. Without it no verified entry covers the process. */
  version?: string;
}

export type ProcessKey =
  | { kind: "absent" }
  | { kind: "present"; key: string; group: number; exe: string }
  /** Another user's process, a restricted procfs, an FFI or parse failure. Never settles anything. */
  | { kind: "unreadable" };

export interface ProofSystem {
  platform: NodeJS.Platform;
  bootId(): string | null;
  pidNamespace(): string | null;
  processKey(pid: number): ProcessKey;
}

const ABSENT: ProcessKey = { kind: "absent" };
const UNREADABLE: ProcessKey = { kind: "unreadable" };

const BOOT_ID = /^[0-9a-fA-F][0-9a-fA-F-]{15,63}$/;

function loadSysctl() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
  }).symbols;
}

function loadProc() {
  return dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidpath: { args: ["i32", "ptr", "u32"], returns: "i32" },
  }).symbols;
}

let sysctl: ReturnType<typeof loadSysctl> | undefined;
let libproc: ReturnType<typeof loadProc> | undefined;

function darwinBootId(): string | null {
  const name = new TextEncoder().encode("kern.bootsessionuuid\0");
  const value = new Uint8Array(64);
  const length = new BigUint64Array([BigInt(value.length)]);
  if ((sysctl ??= loadSysctl()).sysctlbyname(ptr(name), ptr(value), ptr(length), null, 0n) !== 0) return null;
  return new TextDecoder().decode(value.subarray(0, Number(length[0]))).replace(/\0.*$/s, "");
}

/** The identifier of this boot. A different readable value means every process of the earlier boot is gone. */
export function bootId(platform: NodeJS.Platform = process.platform, proc = "/proc"): string | null {
  try {
    const value = platform === "darwin" ? darwinBootId()
      : platform === "linux" ? readFileSync(`${proc}/sys/kernel/random/boot_id`, "utf8").trim()
      : null;
    return value && BOOT_ID.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function pidNamespace(platform: NodeJS.Platform = process.platform, proc = "/proc"): string | null {
  if (platform === "darwin") return "host";
  if (platform !== "linux") return null;
  try {
    return String(statSync(`${proc}/self/ns/pid`, { bigint: true }).ino);
  } catch {
    return null;
  }
}

function noSuchProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function darwinProcessKey(pid: number): ProcessKey {
  const lib = libproc ??= loadProc();
  // struct proc_bsdinfo (PROC_PIDTBSDINFO): pid, uid and process group.
  const bsd = new Uint8Array(136);
  const info = new DataView(bsd.buffer);
  const bsdBytes = lib.proc_pidinfo(pid, 3, 0n, ptr(bsd), bsd.length);
  // struct proc_uniqidentifierinfo (PROC_PIDUNIQIDENTIFIERINFO): p_uniqueid follows the 16-byte executable UUID.
  const unique = new Uint8Array(56);
  const uniqueBytes = bsdBytes > 0 ? lib.proc_pidinfo(pid, 17, 0n, ptr(unique), unique.length) : 0;
  if (bsdBytes <= 0) return noSuchProcess(pid) ? ABSENT : UNREADABLE;
  if (bsdBytes !== bsd.length || uniqueBytes !== unique.length ||
      info.getUint32(12, true) !== pid || info.getUint32(20, true) !== process.getuid!()) return UNREADABLE;
  const path = new Uint8Array(4096);
  const length = lib.proc_pidpath(pid, ptr(path), path.length);
  return {
    kind: "present",
    key: `u:${new DataView(unique.buffer).getBigUint64(16, true)}`,
    group: info.getUint32(100, true),
    exe: length > 0 ? new TextDecoder().decode(path.subarray(0, length)) : "",
  };
}

function linuxProcessKey(pid: number, proc: string, self: number): ProcessKey {
  const directory = `${proc}/${pid}`;
  let value: string;
  try {
    // Absence is only meaningful on a procfs that shows all of this user's processes in our own pid namespace.
    if (!linuxProcVisible(proc, self)) return UNREADABLE;
    const entry = statSync(directory, { throwIfNoEntry: false });
    if (!entry) return ABSENT;
    if (entry.uid !== process.getuid!()) return UNREADABLE;
    value = readFileSync(`${directory}/stat`, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return (code === "ENOENT" || code === "ESRCH") && !statSync(directory, { throwIfNoEntry: false }) ? ABSENT : UNREADABLE;
  }
  const end = value.lastIndexOf(")");
  const fields = value.slice(end + 2).trimEnd().split(" ");
  const [state, , group] = fields;
  const start = fields[19];
  if (end < 0 || !value.startsWith(`${pid} (`) || !state || !/^[A-Z]$/.test(state) ||
      !group || !/^\d+$/.test(group) || !start || !/^\d+$/.test(start)) return UNREADABLE;
  if (state === "Z") return ABSENT;
  let exe = "";
  try { exe = readlinkSync(`${directory}/exe`); } catch { /* diagnostic only */ }
  return { kind: "present", key: `t:${start}`, group: Number(group), exe };
}

export function processKey(pid: number, platform: NodeJS.Platform = process.platform, proc = "/proc",
  self = process.pid): ProcessKey {
  // A pid of zero or less names a process group to `kill`.
  if (!Number.isSafeInteger(pid) || pid <= 0) return UNREADABLE;
  try {
    if (platform === "darwin") return darwinProcessKey(pid);
    if (platform === "linux") return linuxProcessKey(pid, proc, self);
    return UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

export const HOST_PROOF: ProofSystem = {
  platform: process.platform,
  bootId: () => bootId(),
  pidNamespace: () => pidNamespace(),
  processKey: pid => processKey(pid),
};

/** What `evaluate` needs of a submission row. */
export interface ProofRow {
  runtime: string;
  purpose: string;
  /** Empty while the boot could not be read at capture; it is stamped from the first readable one. */
  boot: string;
  process: BoundProcess | null;
  delivery?: string;
}

export type ProofEvidence = "never_written" | "exited" | "rebooted";

/**
 * Whether a submission row is settled by something only this machine can see. A refusal and the runtime's own end of the
 * turn come from the adapter. `inFlight` is true while the start call that created the row has not returned and been
 * recorded: such a row may still be bound, so it is never classified as unwritten. Anything unreadable settles nothing.
 */
export function evaluate(row: ProofRow, inFlight: boolean, system: ProofSystem = HOST_PROOF,
  verified: readonly (Omit<VerifiedContainment, "runtime"> & { runtime: string })[] = VERIFIED_CONTAINMENT): ProofEvidence | null {
  // Binding is durable before the first byte of a turn and refused once its start call returned, so a row of this
  // feature that is still unbound afterwards was never written to any process. A legacy obligation was never bound.
  // A receipt means the turn was written, so such a row is never unwritten even if it was not bound.
  if (!row.process && !inFlight && row.purpose !== "legacy" && row.delivery !== "accepted") return "never_written";
  const boot = system.bootId();
  if (boot === null || row.boot === "") return null;
  if (boot !== row.boot) return "rebooted";
  const bound = row.process;
  if (!bound?.version || !verified.some(entry => entry.runtime === row.runtime && entry.version === bound.version &&
      entry.platform === system.platform && entry.launchMode === bound.mode)) return null;
  if (system.pidNamespace() !== bound.ns) return null;
  const now = system.processKey(bound.pid);
  return now.kind === "absent" || now.kind === "present" && now.key !== bound.key ? "exited" : null;
}
