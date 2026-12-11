// The file system as the update checks see it (protocol §5.16): metadata, and the one bounded open of `read-beneath.ts`.
// Tests replace parts of it to stand in for other owners, such as root.
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync,
} from "node:fs"; // Bun has no synchronous metadata or descriptor reads; publication is one synchronous step.

export interface FsStat {
  uid: number;
  gid: number;
  mode: number;
  dev: number;
  ino: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface UpdateFs {
  /** The daemon's effective user. */
  readonly uid: number;
  readonly platform: NodeJS.Platform;
  lstat(path: string): FsStat;
  stat(path: string): FsStat;
  realpath(path: string): string;
  readlink(path: string): string;
  writable(path: string): boolean;
  /** Open for reading without following a final link and without blocking on a FIFO. */
  open(path: string): number;
  fstat(descriptor: number): FsStat;
  read(descriptor: number, buffer: Uint8Array, offset: number, length: number): number;
  close(descriptor: number): void;
}

export const hostFs: UpdateFs = {
  uid: process.geteuid?.() ?? process.getuid?.() ?? -1,
  platform: process.platform,
  lstat: path => lstatSync(path),
  stat: path => statSync(path),
  realpath: path => realpathSync(path),
  readlink: path => readlinkSync(path),
  writable: path => {
    try {
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  // The runtime adds O_CLOEXEC to every open.
  open: path => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  fstat: descriptor => fstatSync(descriptor),
  read: (descriptor, buffer, offset, length) => readSync(descriptor, buffer, offset, length, null),
  close: descriptor => closeSync(descriptor),
};

/** Owned by the daemon or root, and not writable by a group or by others. */
export function trusted(fs: UpdateFs, stat: FsStat): boolean {
  return (stat.uid === 0 || stat.uid === fs.uid) && (stat.mode & 0o022) === 0;
}

/** macOS's `admin` group, compared by number: a lookup by name could be answered by something else. */
const DARWIN_ADMIN_GID = 80;

/**
 * Whether a directory above a manifest or receipt is acceptable (§5.16.2). On macOS alone it may also be writable by the
 * `admin` group: a standard Homebrew prefix is, together with the programs the daemon launches from it, so a file there
 * is no less trustworthy than the program it describes.
 */
export function trustedDirectory(fs: UpdateFs, stat: FsStat): boolean {
  if (!stat.isDirectory()) return false;
  if (trusted(fs, stat)) return true;
  return fs.platform === "darwin" && stat.gid === DARWIN_ADMIN_GID &&
    (stat.uid === 0 || stat.uid === fs.uid) && (stat.mode & 0o022) === 0o020;
}
