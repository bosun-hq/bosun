import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { hmacSha256 } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { b64u, fromB64u } from "@bosun/protocol";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs";
import { constants as os } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { entries, entryKind, FileLookupError, openBelow } from "../files/descriptor.ts";

const ROOT = "scratch";
const MARKER = ".bosun-allocation";
const MAX_BYTES = 1_073_741_824n;
const MAX_ENTRIES = 100_000;
const REMOVAL_BATCH = 128;
// Bound retained stages after repeated interrupted writes for one reservation.
const MAX_STAGE_ATTEMPTS = 8;
const darwin = process.platform === "darwin";
const linux = process.platform === "linux";
const closeOnExec = darwin ? 0x01000000 : 0o2000000;
const encoder = new TextEncoder();
// Directory list/search, read attributes and security, and synchronization only.
const ACL_READ_PERMISSIONS = [1n, 3n, 7n, 9n, 11n, 20n].reduce((mask, bit) => mask | (1n << bit), 0n);

export interface ScratchPin {
  path: string;
  dev: string;
  ino: string;
  birthtimeNs: string;
  rootDev: string;
  rootIno: string;
  rootBirthtimeNs: string;
}

export type ScratchRemovalPosition = "original" | "detached" | "absent" | "unsafe";
export interface ScratchMeasurement { bytes: number | null; entries: number }

class ScratchUnavailable extends Error {
  constructor() { super("Scratch directory is unavailable"); }
}

function unavailable(): never {
  throw new ScratchUnavailable();
}

function encodeName(name: string): Uint8Array {
  return encoder.encode(name + "\0");
}

function openLibc() {
  if (!(darwin || linux) || (process.arch !== "arm64" && process.arch !== "x64")) return unavailable();
  const common = {
    openat: { args: ["int", "ptr", "int", "int"], returns: "int" },
    mkdirat: { args: ["int", "ptr", "int"], returns: "int" },
    unlinkat: { args: ["int", "ptr", "int"], returns: "int" },
  } as const;
  const rename = { args: ["int", "ptr", "int", "ptr", "u32"], returns: "int" } as const;
  if (darwin) {
    const fstatat = { args: ["int", "ptr", "ptr", "int"], returns: "int" } as const;
    const fstat = process.arch === "x64"
      ? dlopen("libSystem.B.dylib", { "fstatat$INODE64": fstatat }).symbols["fstatat$INODE64"]
      : dlopen("libSystem.B.dylib", { fstatat }).symbols.fstatat;
    const fs = dlopen("libSystem.B.dylib", {
      ...common, renameatx_np: rename, __error: { args: [], returns: "ptr" },
      acl_get_fd_np: { args: ["int", "int"], returns: "ptr" },
      acl_get_entry: { args: ["ptr", "int", "ptr"], returns: "int" },
      acl_get_tag_type: { args: ["ptr", "ptr"], returns: "int" },
      acl_get_permset_mask_np: { args: ["ptr", "ptr"], returns: "int" },
      acl_free: { args: ["ptr"], returns: "int" },
    }).symbols;
    return {
      ...fs,
      errno: fs.__error,
      rename(parent: number, from: Pointer, to: Pointer) {
        return fs.renameatx_np(parent, from, parent, to, 0x00000004); // RENAME_EXCL
      },
      stat(parent: number, name: Pointer, result: Pointer, _mounted = false) {
        // Darwin's 64-bit inode ABI puts mode at byte 4 and logical size at byte 96.
        if (fstat(parent, name, result, 0x0020) < 0) return unavailable(); // AT_SYMLINK_NOFOLLOW
        return { type: read.u16(result, 4) & 0xf000, ino: read.u64(result, 8), size: read.i64(result, 96), mount: BigInt(read.i32(result, 0)) };
      },
      mount(_fd: number, stat: BigIntStats) { return BigInt.asIntN(32, stat.dev); },
      born(_fd: number, stat: BigIntStats) { return stat.birthtimeNs; },
      safeAcl(fd: number, ownerOnly: boolean): boolean {
        // Unlike Linux POSIX ACLs, Darwin grants may exceed the mode bits.
        const acl = fs.acl_get_fd_np(fd, 0x100); // ACL_TYPE_EXTENDED
        if (!acl) return read.i32(fs.__error()!) === os.errno.ENOENT;
        const entry = new Uint8Array(8);
        const tag = new Int32Array(1);
        const permissions = new BigUint64Array(1);
        try {
          let next = 0; // ACL_FIRST_ENTRY
          while (fs.acl_get_entry(acl, next, ptr(entry)) === 0) {
            next = -1; // ACL_NEXT_ENTRY
            const record = read.ptr(ptr(entry)) as Pointer;
            if (!record || fs.acl_get_tag_type(record, ptr(tag)) !== 0) return false;
            if (tag[0] === 2) continue; // ACL_EXTENDED_DENY
            if (ownerOnly || tag[0] !== 1 || fs.acl_get_permset_mask_np(record, ptr(permissions)) !== 0 ||
                (permissions[0]! & ~ACL_READ_PERMISSIONS) !== 0n) return false;
          }
          return read.i32(fs.__error()!) === os.errno.EINVAL;
        } finally { fs.acl_free(acl); }
      },
    };
  }
  const fs = dlopen("libc.so.6", {
    ...common, renameat2: rename, __errno_location: { args: [], returns: "ptr" },
    statx: { args: ["int", "ptr", "int", "u32", "ptr"], returns: "int" },
  }).symbols;
  return {
    ...fs,
    errno: fs.__errno_location,
    rename(parent: number, from: Pointer, to: Pointer) {
      return fs.renameat2(parent, from, parent, to, 1); // RENAME_NOREPLACE
    },
    stat(parent: number, name: Pointer, result: Pointer, mounted = false) {
      const mask = mounted ? 0x1301 : 0x0301; // STATX_TYPE | STATX_INO | STATX_SIZE, plus STATX_MNT_ID
      if (fs.statx(parent, name, 0x0100, mask, result) < 0 || (read.u32(result, 0) & mask) !== mask) return unavailable();
      return { type: read.u16(result, 28) & 0xf000, ino: read.u64(result, 32), size: read.u64(result, 40), mount: read.u64(result, 0x90) };
    },
    mount(fd: number, _stat: BigIntStats) {
      // Linux bind mounts can share a device number. Obtain the actual mount ID.
      const result = new Uint8Array(256);
      const empty = encodeName("");
      const mask = 0x1000; // STATX_MNT_ID
      if (fs.statx(fd, ptr(empty), 0x1000, mask, ptr(result)) < 0 || (read.u32(ptr(result), 0) & mask) !== mask) return unavailable();
      return read.u64(ptr(result), 0x90);
    },
    born(fd: number, _stat: BigIntStats) {
      // Bun's Linux birthtime can read as ctime. Read the kernel's creation time
      // from the held descriptor so normal writes and inode reuse are distinct.
      const result = new Uint8Array(256);
      const empty = encodeName("");
      const mask = 0x0800; // STATX_BTIME
      if (fs.statx(fd, ptr(empty), 0x1000, mask, ptr(result)) < 0 || (read.u32(ptr(result), 0) & mask) !== mask) return 0n;
      const raw = new DataView(result.buffer);
      return raw.getBigInt64(0x50, true) * 1_000_000_000n + BigInt(raw.getUint32(0x58, true));
    },
    safeAcl(_fd: number, _ownerOnly: boolean) { return true; },
  };
}

let native: ReturnType<typeof openLibc> | undefined;
function libc() { return native ??= openLibc(); }
function errno(): number { return read.i32(libc().errno() as Pointer); }

function basenameOf(thread: string, token: Uint8Array): string {
  if (!/^thr_[a-z2-7]{26}$/u.test(thread) || token.byteLength !== 32) return unavailable();
  return "scr_" + base32(hmacSha256(token, encoder.encode("bosun/scratch-dir/v0\0" + thread)));
}

function identity(stat: BigIntStats): string { return `${stat.dev}:${stat.ino}`; }

function birthtime(fd: number, stat: BigIntStats): string {
  const value = libc().born(fd, stat);
  if (value <= 0n) return unavailable();
  return String(value);
}

function durableIdentity(fd: number, stat: BigIntStats): string { return `${identity(stat)}:${birthtime(fd, stat)}`; }

function privateDirectory(fd: number, uid: bigint): BigIntStats {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777n) !== 0o700n || !libc().safeAcl(fd, true)) return unavailable();
  return stat;
}

function readDirectory(parent: number, name: string, uid: bigint): number | undefined {
  let fd: number;
  try { fd = openBelow(parent, [name], true); }
  catch (error) {
    if (error instanceof FileLookupError && error.errno === os.errno.ENOENT) return;
    return unavailable();
  }
  try { privateDirectory(fd, uid); return fd; }
  catch (error) { closeSync(fd); throw error; }
}

function makeDirectory(parent: number, name: string): boolean {
  if (libc().mkdirat(parent, ptr(encodeName(name)), 0o700) === 0) return true;
  if (errno() === os.errno.EEXIST) return false;
  return unavailable();
}

function renameExclusive(parent: number, source: string, destination: string): number {
  const from = encodeName(source);
  const to = encodeName(destination);
  return libc().rename(parent, ptr(from), ptr(to));
}

function removeProbeDirectory(parent: number, name: string, expected: ReadonlySet<string>, uid: bigint): void {
  const fd = readDirectory(parent, name, uid);
  if (fd === undefined) return;
  try {
    if (!expected.has(durableIdentity(fd, privateDirectory(fd, uid)))) return unavailable();
    // Removal is empty-only, including after any concurrent change beneath this descriptor.
    if (libc().unlinkat(parent, ptr(encodeName(name)), darwin ? 0x0080 : 0x0200) !== 0) return unavailable();
  } finally { closeSync(fd); }
}

function probeExclusiveRename(parent: number, uid: bigint): boolean {
  // Separate capability-only namespace. A probe never uses a thread's reserved name or marker.
  const name = ".scratch-capability-" + crypto.randomUUID();
  if (!makeDirectory(parent, name)) return unavailable();
  const probe = readDirectory(parent, name, uid);
  if (probe === undefined) return unavailable();
  const probeIdentity = durableIdentity(probe, privateDirectory(probe, uid));
  const owned = new Set<string>();
  const pin = (entry: string) => {
    const fd = readDirectory(probe, entry, uid);
    if (fd === undefined) return unavailable();
    try { return durableIdentity(fd, privateDirectory(fd, uid)); }
    finally { closeSync(fd); }
  };
  try {
    if (!makeDirectory(probe, "source")) return unavailable();
    const source = pin("source");
    owned.add(source);
    if (!makeDirectory(probe, "destination")) return unavailable();
    const destination = pin("destination");
    owned.add(destination);
    if (renameExclusive(probe, "source", "destination") >= 0 || errno() !== os.errno.EEXIST ||
        pin("source") !== source || pin("destination") !== destination) return false;
    if (renameExclusive(probe, "source", "published") !== 0 || pin("published") !== source ||
        pin("destination") !== destination) return false;
    fsyncSync(probe);
    return true;
  } finally {
    try {
      for (const child of ["source", "destination", "published"]) removeProbeDirectory(probe, child, owned, uid);
      removeProbeDirectory(parent, name, new Set([probeIdentity]), uid);
      fsyncSync(parent);
    } finally { closeSync(probe); }
  }
}

function makeMarker(directory: number, token: Uint8Array): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | closeOnExec;
  const fd = libc().openat(directory, ptr(encodeName(MARKER)), flags, 0o600);
  if (fd < 0) return unavailable();
  try {
    // openat's variadic mode is platform-dependent. The empty file is already in
    // a private directory; set its exact mode on the descriptor before writing the token.
    fchmodSync(fd, 0o600);
    writeFileSync(fd, b64u(token), "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function readMarker(directory: number, token: Uint8Array, uid: bigint, recoveringStage = false): boolean {
  try { if (entryKind(directory, MARKER) !== "file") return unavailable(); }
  catch (error) {
    if (error instanceof FileLookupError && error.errno === os.errno.ENOENT) return false;
    return unavailable();
  }
  const flags = (recoveringStage ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
  const fd = libc().openat(directory, ptr(encodeName(MARKER)), flags, 0);
  if (fd < 0) {
    const reason = errno();
    if (reason === os.errno.ENOENT) return false;
    if (recoveringStage && reason === os.errno.EACCES) {
      // A crash may leave the marker empty before fchmod. Preserve it in place.
      const buffer = new Uint8Array(256);
      const stat = libc().stat(directory, ptr(encodeName(MARKER)), ptr(buffer));
      if (stat.type === 0x8000 && stat.size === 0n) return false;
    }
    return unavailable();
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== uid || before.nlink !== 1n) return unavailable();
    if (recoveringStage && before.size === 0n) return false;
    if (before.size > 43n || (!recoveringStage && before.size !== 43n) ||
        (before.mode & 0o7777n) !== 0o600n || !libc().safeAcl(fd, true)) return unavailable();
    const bytes = Buffer.alloc(44);
    const size = readSync(fd, bytes);
    if (size !== Number(before.size) || !Buffer.from(b64u(token)).subarray(0, size).equals(bytes.subarray(0, size))) return unavailable();
    const after = fstatSync(fd, { bigint: true });
    if (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return unavailable();
    if (size !== 43) return false;
    if (recoveringStage) fsyncSync(fd);
    return true;
  } finally { closeSync(fd); }
}

function prepareStage(root: number, basename: string, token: Uint8Array, uid: bigint): { fd: number; name: string } {
  const rootDev = privateDirectory(root, uid).dev;
  for (let attempt = 0; attempt < MAX_STAGE_ATTEMPTS; attempt++) {
    const name = ".stage-" + basename + (attempt ? "-" + attempt : "");
    const created = makeDirectory(root, name);
    const fd = readDirectory(root, name, uid);
    if (fd === undefined) return unavailable();
    let ready = false;
    try {
      if (privateDirectory(fd, uid).dev !== rootDev) return unavailable();
      for (const entry of entries(fd)) if (entry.name !== MARKER) return unavailable();
      if (created) makeMarker(fd, token);
      // The HMAC-derived stage identifies the reservation. An empty or
      // prefix-partial stage cannot prove publication provenance, so keep it
      // untouched and try the next private stage for the same final name.
      if (!readMarker(fd, token, uid, true)) continue;
      fsyncSync(fd);
      ready = true;
      return { fd, name };
    } finally { if (!ready) closeSync(fd); }
  }
  return unavailable();
}

function measureUsage(directory: number, limit: number, tally: ScratchMeasurement, checkMount: boolean): void {
  const initial = fstatSync(directory, { bigint: true });
  const scratchDev = initial.dev;
  const mount = checkMount ? libc().mount(directory, initial) : undefined;
  const visited = new Set<string>();
  const entryBuffer = new Uint8Array(256);
  let bytes = 0n;
  const walk = (fd: number): boolean => {
    const before = fstatSync(fd, { bigint: true });
    const key = identity(before);
    if (before.dev !== scratchDev || visited.has(key) || (mount !== undefined && libc().mount(fd, before) !== mount)) return false;
    visited.add(key);
    for (const { name } of entries(fd)) {
      if (tally.entries === limit) return false;
      tally.entries++;
      if (name === null) return false;
      const metadata = libc().stat(fd, ptr(encodeName(name)), ptr(entryBuffer), checkMount);
      const { type, size } = metadata;
      if (mount !== undefined && metadata.mount !== mount) return false;
      if (type === 0x8000) {
        if (size < 0n) return false;
        bytes += size;
      } else if (type === 0x4000) {
        const child = openBelow(fd, [name], true);
        try {
          if (checkMount && fstatSync(child, { bigint: true }).ino !== metadata.ino) return false;
          if (!walk(child)) return false;
        }
        finally { closeSync(child); }
      }
      if (bytes >= MAX_BYTES) break;
    }
    const after = fstatSync(fd, { bigint: true });
    return after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
  };
  if (walk(directory)) tally.bytes = Number(bytes >= MAX_BYTES ? MAX_BYTES : bytes);
}

function quarantineOf(nonce: string): string {
  if (!/^[A-Za-z0-9_-]{22}$/u.test(nonce) || b64u(fromB64u(nonce)) !== nonce) return unavailable();
  return ".scr-remove-" + nonce;
}

type RemovalEntry = ReturnType<ReturnType<typeof libc>["stat"]>;
type RemovalSlot = { fd: number; position: "original" | "detached" };
type RemovalRoot = { fd: number; uid: bigint; mount: bigint; original: string; quarantine: string };

function locateRemoval(root: RemovalRoot, pin: ScratchPin): RemovalSlot | undefined {
  const at = (name: string) => {
    try { if (entryKind(root.fd, name) !== "directory") return unavailable(); }
    catch (error) {
      if (error instanceof FileLookupError && error.errno === os.errno.ENOENT) return;
      return unavailable();
    }
    const buffer = new Uint8Array(256);
    const entry = libc().stat(root.fd, ptr(encodeName(name)), ptr(buffer), true);
    if (entry.type !== 0x4000 || entry.mount !== root.mount || String(entry.ino) !== pin.ino) return unavailable();
    return readDirectory(root.fd, name, root.uid) ?? unavailable();
  };
  const original = at(root.original);
  let detached: number | undefined;
  try {
    detached = at(root.quarantine);
    if (original !== undefined && detached !== undefined) return unavailable();
    const fd = original ?? detached;
    if (fd === undefined) return;
    const stat = privateDirectory(fd, root.uid);
    if (String(stat.dev) !== pin.dev || String(stat.ino) !== pin.ino || birthtime(fd, stat) !== pin.birthtimeNs ||
        libc().mount(fd, stat) !== root.mount) return unavailable();
    return { fd, position: original === undefined ? "detached" : "original" };
  } catch (error) {
    if (original !== undefined) closeSync(original);
    if (detached !== undefined) closeSync(detached);
    throw error;
  }
}

function removalWalk(mount: bigint, authorized: () => boolean, remove: boolean) {
  const buffer = new Uint8Array(256);
  const ancestry = new Set<string>();
  const metadata = (fd: number, name: string): RemovalEntry => {
    const entry = libc().stat(fd, ptr(encodeName(name)), ptr(buffer), true);
    if (entry.mount !== mount) return unavailable();
    return entry;
  };
  const checkEntry = (fd: number, name: string, expected: RemovalEntry) => {
    const current = metadata(fd, name);
    if (current.ino !== expected.ino || current.type !== expected.type) unavailable();
  };
  const inspect = function* (fd: number, checkPath: () => void): Generator<void> {
    const before = fstatSync(fd, { bigint: true });
    const key = identity(before);
    if (!before.isDirectory() || libc().mount(fd, before) !== mount || ancestry.has(key)) return unavailable();
    ancestry.add(key);
    try {
      let found: boolean;
      do {
        found = false;
        for (const { name } of entries(fd)) {
          found = true;
          yield;
          if (name === null) return unavailable();
          checkPath();
          const entry = metadata(fd, name);
          const directory = entry.type === 0x4000;
          if (directory) {
            const child = openBelow(fd, [name], true);
            try {
              const stat = fstatSync(child, { bigint: true });
              if (stat.ino !== entry.ino || libc().mount(child, stat) !== mount) return unavailable();
              yield* inspect(child, () => { checkPath(); checkEntry(fd, name, entry); });
            } finally { closeSync(child); }
          }
          if (remove) {
            checkPath();
            checkEntry(fd, name, entry);
            if (!authorized()) return unavailable();
            const flags = directory ? (darwin ? 0x0080 : 0x0200) : 0;
            // This unlinks symlinks themselves and never opens their targets.
            if (libc().unlinkat(fd, ptr(encodeName(name)), flags) !== 0) return unavailable();
          }
        }
      } while (remove && found);
      if (remove) fsyncSync(fd);
      else {
        const after = fstatSync(fd, { bigint: true });
        if (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) unavailable();
      }
    } finally { ancestry.delete(key); }
  };
  return inspect;
}

async function runRemovalWalk(work: Generator<void>, admit: () => void): Promise<void> {
  let batch = 0;
  admit();
  for (const _ of work) {
    if (++batch < REMOVAL_BATCH) continue;
    batch = 0;
    await Bun.sleep(0);
    admit();
  }
  admit();
}

export class ScratchWorkspace {
  readonly root: string;
  private readonly state: string;
  private stateIdentity?: string;
  private rootIdentity?: string;
  private publicationUnavailable = false;
  private probe?: { parent: string; available: boolean };

  constructor(stateHome: string) {
    this.state = normalize(stateHome);
    // These are fixed aliases of the Darwin system volume, not paths supplied by a client.
    if (darwin && /^\/(?:tmp|var)(?:\/|$)/u.test(this.state)) this.state = "/private" + this.state;
    this.root = join(this.state, ROOT);
  }

  path(thread: string, token: Uint8Array): string { return join(this.root, basenameOf(thread, token)); }

  available(): boolean {
    if (this.publicationUnavailable) return false;
    try {
      return this.withRoot(false, (root, uid, state) => this.canPublish(root ?? state, uid));
    } catch { return false; }
  }

  prepare(thread: string, token: Uint8Array): ScratchPin {
    if (!this.available()) return unavailable();
    const basename = basenameOf(thread, token);
    try {
      return this.withRoot(true, (root, uid) => {
        if (root === undefined || !this.canPublish(root, uid)) return unavailable();
        let published = readDirectory(root, basename, uid);
        if (published !== undefined) {
          try {
            if (!readMarker(published, token, uid)) return unavailable();
            fsyncSync(root);
            return this.checkedPin(root, published, thread, token, uid);
          } finally { closeSync(published); }
        }

        const { fd: stage, name: stageName } = prepareStage(root, basename, token, uid);
        try {
          fsyncSync(root);
          if (renameExclusive(root, stageName, basename) < 0) {
            const reason = errno();
            if (reason === os.errno.ENOSYS || reason === os.errno.ENOTSUP || reason === os.errno.EINVAL) {
              this.publicationUnavailable = true;
            }
            return unavailable();
          }
          fsyncSync(root);
          published = readDirectory(root, basename, uid);
          if (published === undefined) return unavailable();
          try {
            if (durableIdentity(stage, fstatSync(stage, { bigint: true })) !== durableIdentity(published, fstatSync(published, { bigint: true })) ||
                !readMarker(published, token, uid)) return unavailable();
            return this.checkedPin(root, published, thread, token, uid);
          } finally { closeSync(published); }
        } finally { closeSync(stage); }
      });
    } catch (error) {
      if (error instanceof ScratchUnavailable) throw error;
      return unavailable();
    }
  }

  retireMarker(thread: string, token: Uint8Array, pin: ScratchPin): void {
    try {
      this.withPin(thread, token, pin, (directory, uid) => {
        if (readMarker(directory, token, uid) && libc().unlinkat(directory, ptr(encodeName(MARKER)), 0) !== 0) unavailable();
        fsyncSync(directory);
      });
    } catch { unavailable(); }
  }

  validate(thread: string, token: Uint8Array, pin: ScratchPin): boolean {
    try { return this.withPin(thread, token, pin, () => true); }
    catch { return false; }
  }

  hasBudget(thread: string, token: Uint8Array, pin: ScratchPin): boolean {
    try {
      return this.withPin(thread, token, pin, directory => {
        const tally: ScratchMeasurement = { bytes: null, entries: 0 };
        measureUsage(directory, MAX_ENTRIES, tally, false);
        return tally.bytes !== null && tally.bytes < Number(MAX_BYTES);
      });
    }
    catch { return false; }
  }

  managementAvailable(): boolean {
    try {
      return this.withRoot(false, (root, uid, state) => {
        const stateMount = libc().mount(state, privateDirectory(state, uid));
        return root === undefined || libc().mount(root, privateDirectory(root, uid)) === stateMount;
      }) && this.available();
    } catch { return false; }
  }

  measure(thread: string, token: Uint8Array, pin: ScratchPin, maxEntries: number): ScratchMeasurement {
    const tally: ScratchMeasurement = { bytes: null, entries: 0 };
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) return tally;
    try {
      this.withPin(thread, token, pin, fd => measureUsage(fd, Math.min(maxEntries, MAX_ENTRIES), tally, true), true);
    } catch { tally.bytes = null; }
    return tally;
  }

  removalPosition(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string): ScratchRemovalPosition {
    try {
      return this.withRemovalRoot(thread, token, pin, nonce, root => {
        const entry = locateRemoval(root, pin);
        if (!entry) return "absent";
        closeSync(entry.fd);
        return entry.position;
      });
    } catch { return "unsafe"; }
  }

  async detach(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, authorized: () => boolean): Promise<boolean> {
    return this.runRemoval(thread, token, pin, nonce, authorized, async (root, admit) => {
      const slot = locateRemoval(root, pin);
      if (!slot) return false;
      try {
        if (slot.position === "original") {
          const check = () => this.requireRemovalPosition(root, pin, "original");
          const gate = () => { admit(); check(); };
          await runRemovalWalk(removalWalk(root.mount, authorized, false)(slot.fd, check), gate);
          gate();
          if (renameExclusive(root.fd, root.original, root.quarantine) !== 0) return false;
        }
        this.requireRemovalPosition(root, pin, "detached");
        fsyncSync(root.fd);
        admit();
        this.requireRemovalPosition(root, pin, "detached");
        return true;
      } finally { closeSync(slot.fd); }
    });
  }

  async purge(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, authorized: () => boolean): Promise<boolean> {
    return this.runRemoval(thread, token, pin, nonce, authorized, async (root, admit) => {
      const slot = locateRemoval(root, pin);
      if (slot) {
        try {
          if (slot.position !== "detached") return false;
          const check = () => this.requireRemovalPosition(root, pin, "detached");
          const gate = () => { admit(); check(); };
          await runRemovalWalk(removalWalk(root.mount, authorized, false)(slot.fd, check), gate);
          await runRemovalWalk(removalWalk(root.mount, authorized, true)(slot.fd, check), gate);
          gate();
          if (libc().unlinkat(root.fd, ptr(encodeName(root.quarantine)), darwin ? 0x0080 : 0x0200) !== 0) return false;
        } finally { closeSync(slot.fd); }
      }
      this.requireRemovalPosition(root, pin, "absent");
      fsyncSync(root.fd);
      admit();
      this.requireRemovalPosition(root, pin, "absent");
      return true;
    });
  }

  private requireRemovalPosition(root: RemovalRoot, pin: ScratchPin, position: ScratchRemovalPosition): void {
    const slot = locateRemoval(root, pin);
    if (slot) closeSync(slot.fd);
    if ((slot?.position ?? "absent") !== position) unavailable();
  }

  private withRemovalRoot<T>(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, fn: (opened: RemovalRoot) => T): T {
    const original = basenameOf(thread, token);
    const quarantine = quarantineOf(nonce);
    if (pin.path !== join(this.root, original)) return unavailable();
    return this.withRoot(false, (root, uid, state) => {
      if (root === undefined) return unavailable();
      const stat = privateDirectory(root, uid);
      const mount = libc().mount(root, stat);
      if (String(stat.dev) !== pin.rootDev || String(stat.ino) !== pin.rootIno || birthtime(root, stat) !== pin.rootBirthtimeNs ||
          mount !== libc().mount(state, privateDirectory(state, uid))) return unavailable();
      return fn({ fd: root, uid, mount, original, quarantine });
    });
  }

  private async runRemoval(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, authorized: () => boolean,
    work: (root: RemovalRoot, admit: () => void) => Promise<boolean>): Promise<boolean> {
    let held: RemovalRoot | undefined;
    try {
      if (!authorized()) return false;
      this.withRemovalRoot(thread, token, pin, nonce, root => { held = { ...root, fd: openBelow(root.fd, [], true) }; });
      const opened = held!;
      const admit = () => {
        if (!authorized()) return unavailable();
        this.withRemovalRoot(thread, token, pin, nonce, current => {
          if (current.mount !== opened.mount) unavailable();
        });
      };
      admit();
      return await work(opened, admit);
    } catch { return false; }
    finally { if (held) closeSync(held.fd); }
  }

  private canPublish(parent: number, uid: bigint): boolean {
    const identity = durableIdentity(parent, privateDirectory(parent, uid));
    if (this.probe?.parent !== identity) this.probe = { parent: identity, available: probeExclusiveRename(parent, uid) };
    return this.probe.available;
  }

  private checkedPin(root: number, directory: number, thread: string, token: Uint8Array, uid: bigint): ScratchPin {
    const stat = privateDirectory(directory, uid);
    const parent = privateDirectory(root, uid);
    if (stat.dev !== parent.dev) return unavailable();
    return { path: this.path(thread, token), dev: String(stat.dev), ino: String(stat.ino),
      birthtimeNs: birthtime(directory, stat), rootDev: String(parent.dev), rootIno: String(parent.ino),
      rootBirthtimeNs: birthtime(root, parent) };
  }

  private withPin<T>(thread: string, token: Uint8Array, pin: ScratchPin, action: (directory: number, uid: bigint) => T,
    checkMount = false): T {
    return this.withRoot(false, (root, uid, state) => {
      if (root === undefined) return unavailable();
      const directory = readDirectory(root, basenameOf(thread, token), uid);
      if (directory === undefined) return unavailable();
      try {
        const actual = this.checkedPin(root, directory, thread, token, uid);
        if (pin.path !== actual.path || pin.dev !== actual.dev || pin.ino !== actual.ino || pin.birthtimeNs !== actual.birthtimeNs ||
            pin.rootDev !== actual.rootDev || pin.rootIno !== actual.rootIno || pin.rootBirthtimeNs !== actual.rootBirthtimeNs) return unavailable();
        if (checkMount) {
          const mount = libc().mount(root, privateDirectory(root, uid));
          if (libc().mount(directory, privateDirectory(directory, uid)) !== mount ||
              libc().mount(state, privateDirectory(state, uid)) !== mount) return unavailable();
        }
        const result = action(directory, uid);
        const current = readDirectory(root, basenameOf(thread, token), uid);
        if (current === undefined) return unavailable();
        try {
          if (durableIdentity(current, fstatSync(current, { bigint: true })) !== durableIdentity(directory, fstatSync(directory, { bigint: true }))) return unavailable();
        } finally { closeSync(current); }
        return result;
      } finally { closeSync(directory); }
    });
  }

  private withRoot<T>(create: boolean, action: (root: number | undefined, uid: bigint, state: number) => T): T {
    const daemonUid = process.geteuid?.();
    if (daemonUid === undefined || !isAbsolute(this.state) || this.state === "/" || realpathSync(this.state) !== this.state) return unavailable();
    const uid = BigInt(daemonUid);
    const parts = this.state.split("/").filter(Boolean);
    const slash = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec);
    try {
      const openState = () => {
        let index = 0;
        return openBelow(slash, parts, true, fd => {
          if (++index === parts.length) { privateDirectory(fd, uid); return; }
          const info = fstatSync(fd, { bigint: true });
          if ((info.uid !== 0n && info.uid !== uid) || ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n) ||
              !libc().safeAcl(fd, false)) unavailable();
        });
      };
      const state = openState();
      try {
        const stateStat = privateDirectory(state, uid);
        const statePin = durableIdentity(state, stateStat);
        if (this.stateIdentity !== undefined && this.stateIdentity !== statePin) return unavailable();
        this.stateIdentity = statePin;
        let root = readDirectory(state, ROOT, uid);
        if (root === undefined) {
          if (this.rootIdentity !== undefined) return unavailable();
          if (!create) return action(undefined, uid, state);
          makeDirectory(state, ROOT);
          root = readDirectory(state, ROOT, uid);
          if (root === undefined) return unavailable();
        }
        try {
          const rootStat = privateDirectory(root, uid);
          if (rootStat.dev !== stateStat.dev) return unavailable();
          const rootPin = durableIdentity(root, rootStat);
          if (this.rootIdentity !== undefined && this.rootIdentity !== rootPin) return unavailable();
          this.rootIdentity = rootPin;
          if (create) fsyncSync(state);
          const result = action(root, uid, state);
          const currentState = openState();
          try {
            if (durableIdentity(currentState, privateDirectory(currentState, uid)) !== statePin) return unavailable();
            const current = readDirectory(currentState, ROOT, uid);
            if (current === undefined) return unavailable();
            try { if (durableIdentity(current, privateDirectory(current, uid)) !== rootPin) return unavailable(); }
            finally { closeSync(current); }
          } finally { closeSync(currentState); }
          return result;
        } finally { closeSync(root); }
      } finally { closeSync(state); }
    } finally { closeSync(slash); }
  }
}
