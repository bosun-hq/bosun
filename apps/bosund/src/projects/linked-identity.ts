// Directory identities for attached worktrees: reading and range-checking them, the file systems that give them, the
// ancestor chain of a directory, physical containment, and the opaque id of a user-made worktree.
import { dlopen } from "bun:ffi";
import { createHmac } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import { canonicalize } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { birthtime, type DirectoryIdentity } from "../terminal/cwd.ts";

const MAX_UINT64 = (1n << 64n) - 1n;
/** The largest signed 64-bit seconds count with 999 999 999 ns: the most `statx` or a 64-bit `timespec` can express. */
const MAX_BIRTHTIME_NS = ((1n << 63n) - 1n) * 1_000_000_000n + 999_999_999n;

function uint64(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= MAX_UINT64;
}

/**
 * A stored or derived identity, checked for shape and range; undefined means corrupt. `birthless` also accepts the
 * birth time "0" of a directory whose file system reports none, which a user-made worktree can never be bound to.
 */
export function readLinkedIdentity(value: unknown, { birthless = false } = {}): DirectoryIdentity | undefined {
  if (typeof value !== "object" || value === null) return;
  const { device, inode, birthtimeNs } = value as Partial<DirectoryIdentity>;
  if (!uint64(device) || !uint64(inode) || typeof birthtimeNs !== "string") return;
  if (birthless && birthtimeNs === "0") return { device, inode, birthtimeNs };
  if (!/^[1-9]\d{0,28}$/.test(birthtimeNs) || BigInt(birthtimeNs) > MAX_BIRTHTIME_NS) return;
  return { device, inode, birthtimeNs };
}

export interface IdentityReaders {
  lstat(path: string): BigIntStats;
  /** Creation time in nanoseconds; 0 when the file system does not report one. */
  birthtime(path: string, stat: BigIntStats): bigint;
  /** The `statfs` file system type: its name on macOS, its magic number on Linux. */
  fileSystem(path: string): string | number | undefined;
  /** Milliseconds, for the chain's time bound. */
  now(): number;
}

function statfsApi() {
  if (process.platform === "linux") {
    return dlopen("libc.so.6", { statfs: { args: ["ptr", "ptr"], returns: "i32" } }).symbols.statfs;
  }
  // The 64-bit-inode layout is the plain symbol on arm64 and a suffixed one on x64.
  const library = "/usr/lib/libSystem.B.dylib";
  return process.arch === "x64"
    ? dlopen(library, { "statfs$INODE64": { args: ["ptr", "ptr"], returns: "i32" } }).symbols["statfs$INODE64"]
    : dlopen(library, { statfs: { args: ["ptr", "ptr"], returns: "i32" } }).symbols.statfs;
}

let statfs: ReturnType<typeof statfsApi> | undefined;

function fileSystemType(path: string): string | number | undefined {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  statfs ??= statfsApi();
  const data = Buffer.alloc(4096);
  if (statfs(Buffer.from(path + "\0"), data) !== 0) return;
  // Linux: `f_type` is the first word. macOS: `char f_fstypename[16]` at offset 72.
  if (process.platform === "linux") return data.readUInt32LE(0);
  return data.toString("utf8", 72, 88).split("\0", 1)[0];
}

export const systemReaders: IdentityReaders = {
  lstat: path => lstatSync(path, { bigint: true }),
  // -100 is AT_FDCWD: on Linux the name is looked up without following a final link.
  birthtime: (path, stat) => birthtime(-100, stat, path),
  fileSystem: fileSystemType,
  now: () => performance.now(),
};

/** The identity of the directory named `path`, not following a link. Throws what `lstat` throws. */
export function directoryIdentityAt(path: string, readers: IdentityReaders = systemReaders): DirectoryIdentity | undefined {
  const stat = readers.lstat(path);
  if (!stat.isDirectory()) return;
  const born = readers.birthtime(path, stat);
  return { device: stat.dev.toString(10), inode: stat.ino.toString(10), birthtimeNs: born > 0n ? born.toString(10) : "0" };
}

const LOCAL_FILE_SYSTEMS: Partial<Record<NodeJS.Platform, ReadonlySet<string | number>>> = {
  darwin: new Set(["apfs", "hfs"]),
  // ext4 (shared by ext2 and ext3), btrfs, xfs. Network, user-space and memory file systems are not listed.
  linux: new Set([0xef53, 0x9123683e, 0x58465342]),
};

/** Whether the directory at `path` has an identity a binding can rely on: a birth time on a listed local file system. */
export function identityCapable(
  path: string, identity: DirectoryIdentity, readers: IdentityReaders = systemReaders, platform = process.platform,
): boolean {
  if (identity.birthtimeNs === "0") return false;
  const type = readers.fileSystem(path);
  return type !== undefined && !!LOCAL_FILE_SYSTEMS[platform]?.has(type);
}

export type ChainEntry = readonly [device: string, inode: string, birthtimeNs: string];
export interface AncestorChain {
  ancestors: ChainEntry[];
  /** False when "/" was not reached: an unreadable or out-of-range ancestor, or a bound. */
  complete: boolean;
}

export const CHAIN_MAX_ENTRIES = 64;
export const CHAIN_MAX_MS = 50;
export const CHAIN_MAX_BYTES = 4096;

/** The identities of `path` and each directory above it, up to "/". Synchronous and bounded. */
export function ancestorChain(path: string, readers: IdentityReaders = systemReaders): AncestorChain {
  const ancestors: ChainEntry[] = [];
  const incomplete = { ancestors, complete: false };
  if (!isAbsolute(path)) return incomplete;
  const started = readers.now();
  // The encoded size so far, counting the two brackets.
  let bytes = 2;
  for (let current = normalize(path); ; current = dirname(current)) {
    let identity: DirectoryIdentity | undefined;
    try { identity = readLinkedIdentity(directoryIdentityAt(current, readers), { birthless: true }); } catch { /* unreadable */ }
    if (!identity) return incomplete;
    const entry: ChainEntry = [identity.device, identity.inode, identity.birthtimeNs];
    bytes += JSON.stringify(entry).length + (ancestors.length ? 1 : 0);
    if (bytes > CHAIN_MAX_BYTES) return incomplete;
    ancestors.push(entry);
    if (dirname(current) === current) return { ancestors, complete: true };
    if (ancestors.length === CHAIN_MAX_ENTRIES || readers.now() - started >= CHAIN_MAX_MS) return incomplete;
  }
}

/**
 * Whether the directory with identity `root` is in the chain: the same device and inode, or, so that containment
 * survives a changed device number, the same inode and non-zero birth time on another device.
 */
export function chainContains(chain: readonly ChainEntry[], root: DirectoryIdentity): boolean {
  return chain.some(([device, inode, born]) =>
    inode === root.inode && (device === root.device || born !== "0" && born === root.birthtimeNs));
}

/** The opaque id of a user-made worktree. It changes with the project, the location, any identity and the key. */
export function linkedId(key: Uint8Array, worktree: {
  project: string; path: string; directory: DirectoryIdentity; gitDir: DirectoryIdentity; common: DirectoryIdentity;
}): string {
  const element = ({ device, inode, birthtimeNs }: DirectoryIdentity) => [device, inode, birthtimeNs];
  const mac = createHmac("sha256", key).update(canonicalize(["bosun/linked-worktree/v1", worktree.project, worktree.path,
    element(worktree.directory), element(worktree.gitDir), element(worktree.common)])).digest();
  return `wtl_${base32(mac).slice(0, 26)}`;
}
