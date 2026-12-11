import { dlopen } from "bun:ffi";
import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importDevice, isAccountId, isDeviceId } from "@bosun/identity";
import { type BosunPaths, prepareSlot, validateSlotState } from "./config.ts";
import { daemonPid } from "./pidfile.ts";

const markerName = "enrollment-wipe.json";
const LOCK_EX = 2;
const LOCK_NB = 4;
let flock: ((fd: number, operation: number) => number) | undefined;

/** Keep lock files in place so all processes contend on the same inode. The kernel releases locks on exit. */
export function slotLock(paths: BosunPaths, name: "operator" | "daemon" | "terminal" | "pairing"): (() => void) | null {
  prepareSlot(paths);
  return privateFileLock(join(paths.home, `.${name}.lock`));
}

export function privateFileLock(path: string): (() => void) | null {
  return takeFileLock(path, constants.O_CREAT);
}

/** Probe an older daemon's lock without creating or changing the file. */
export function existingFileLockHeld(path: string): boolean {
  try {
    const release = takeFileLock(path, 0);
    release?.();
    return release === null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function takeFileLock(path: string, flags: number): (() => void) | null {
  flock ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  }).symbols.flock;
  const fd = openSync(path,
    flags | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
    closeSync(fd);
    throw new Error("unsafe enrollment lock");
  }
  if (flock(fd, LOCK_EX | LOCK_NB) === 0) return () => closeSync(fd);
  closeSync(fd);
  return null;
}

export function wipePending(paths: BosunPaths): boolean {
  return lstatSync(join(paths.home, markerName), { throwIfNoEntry: false }) !== undefined;
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function persistWipe(paths: BosunPaths, scope: { account: string; device: string }): void {
  const staging = join(paths.home, markerName + ".tmp");
  rmSync(staging, { force: true });
  writeFileSync(staging, JSON.stringify({ version: 1, ...scope }), { flag: "wx", mode: 0o600, flush: true });
  renameSync(staging, join(paths.home, markerName));
  syncDirectory(paths.home);
}

/** Requires both slot locks. The marker reserves the single enrollment in this home during retries. */
export function resumeWipe(paths: BosunPaths): void {
  if (!wipePending(paths)) return;
  try {
    const marker = join(paths.home, markerName);
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let scope;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
        throw new Error("unsafe marker");
      }
      scope = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
    if (scope?.version !== 1 || typeof scope.account !== "string" || !isAccountId(scope.account) ||
      !isDeviceId(scope.device)) throw new Error("invalid marker");
    syncDirectory(paths.home);

    const entries = [
      "machine-key.json", "relay-token", "github-token", "editor-machine-id", "terminal-access.json", "terminal-policy.json",
      "s3-storage.json",
      "state.db", "state.db-wal", "state.db-shm", "state.db-journal",
      "usage.db", "usage.db-wal", "usage.db-shm", "usage.db-journal",
      "inventory.json", "accounts.json", "ratelimits.json", "artifact-ipc.json", "bosund.pid", markerName + ".tmp",
    ];
    for (const name of readdirSync(paths.home)) {
      if (/^(?:machine-key\.json|editor-machine-id|accounts\.json|ratelimits\.json|terminal-access\.json|terminal-policy\.json|artifact-ipc\.json)\.[\da-f-]{36}(?:\.tmp)?$/.test(name) ||
        /^(?:editor-\d+\.sock|bosund\.pid\.\d+\.tmp)$/.test(name) ||
        name.startsWith("s3-storage.json.tmp-")) entries.push(name);
    }
    for (const name of entries) rmSync(join(paths.home, name), { force: true });
    for (const name of ["secrets", "runtime-attachments"]) {
      rmSync(join(paths.home, name), { force: true, recursive: true });
    }
    const logs = lstatSync(paths.logsDir, { throwIfNoEntry: false });
    if (logs) {
      if (!logs.isDirectory() || logs.uid !== process.geteuid?.() || (logs.mode & 0o077) !== 0) {
        throw new Error("unsafe daemon log directory");
      }
      rmSync(paths.daemonLog, { force: true });
      syncDirectory(paths.logsDir);
    }
    syncDirectory(paths.home);
    rmSync(marker);
    try { syncDirectory(paths.home); } catch (error) {
      persistWipe(paths, scope);
      throw error;
    }
  } catch {
    throw new Error("local sign-out cleanup is pending");
  }
}

/**
 * Reads only the pinned account, without the local fence check (protocol §8.8): sign-out uses it to persist a wipe
 * intent and delete the store, so it must work on any store, including one this build refuses to open.
 */
function binding(paths: BosunPaths): { account: string; device: string } | undefined {
  validateSlotState(paths);
  if (!lstatSync(paths.stateDb, { throwIfNoEntry: false })) return;
  const db = new Database(paths.stateDb, { readonly: true });
  try {
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'identity_state'").get();
    const account = table ? db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'account'").get()?.v : undefined;
    if (!account) return;
    const machine = importDevice(JSON.parse(readFileSync(join(paths.home, "machine-key.json"), "utf8")));
    return { account, device: machine.device };
  } finally {
    db.close();
  }
}

export async function signOut(paths: BosunPaths): Promise<void> {
  const release = slotLock(paths, "operator");
  if (!release) throw new Error("another Bosun operation is using this enrollment");
  let releaseDaemon: (() => void) | null = null;
  try {
    releaseDaemon = slotLock(paths, "daemon");
    if (releaseDaemon && await daemonPid(paths) !== null) {
      throw new Error("a daemon without enrollment fencing is running");
    }
    if (!wipePending(paths)) {
      const scope = binding(paths);
      if (!scope) return;
      persistWipe(paths, scope);
    }
    // Startup and CLI writers are excluded by the operator lock. Wait for the
    // daemon process to exit, which also fences callbacks outside its shutdown chain.
    if (!releaseDaemon) {
      const pid = await daemonPid(paths);
      if (pid !== null) {
        try { process.kill(pid, "SIGTERM"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      const deadline = performance.now() + 15_000;
      while (!releaseDaemon && performance.now() < deadline) {
        await Bun.sleep(50);
        releaseDaemon = slotLock(paths, "daemon");
      }
    }
    if (!releaseDaemon) throw new Error("daemon shutdown is pending");
    resumeWipe(paths);
  } catch {
    throw new Error("local sign-out did not complete. Retry 'bosun sign-out'.");
  } finally {
    releaseDaemon?.();
    release();
  }
}
