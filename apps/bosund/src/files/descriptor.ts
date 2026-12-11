// Bun has no directory-relative filesystem API. Use held descriptors to confine file lookups.
import { dlopen, ptr, read, toArrayBuffer, type Pointer } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { constants as os } from "node:os";
import { birthtime, type DirectoryIdentity } from "../terminal/cwd.ts";

const darwin = process.platform === "darwin";
const closeOnExec = darwin ? 0x01000000 : 0o2000000;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | closeOnExec;
const directoryFlags = readFlags | constants.O_DIRECTORY;
const fileFlags = readFlags | constants.O_NONBLOCK;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
let libc: ReturnType<typeof openLibc> | undefined;

export class FileLookupError extends Error {
  constructor(readonly errno: number) {
    super("Project file lookup failed");
  }
}

function openLibc() {
  const common = {
    openat: { args: ["int", "ptr", "int", "int"], returns: "int" },
    closedir: { args: ["ptr"], returns: "int" },
  } as const;
  const opendir = { args: ["int"], returns: "ptr" } as const;
  const readdir = { args: ["ptr"], returns: "ptr" } as const;
  if (darwin) {
    const fstatat = { args: ["int", "ptr", "ptr", "int"], returns: "int" } as const;
    const commonDarwin = { ...common, __error: { args: [], returns: "ptr" } } as const;
    // Intel libSystem's unsuffixed calls use the legacy inode layout. Select the ABI
    // version with the same dirent and stat structs that arm64 uses unsuffixed.
    const fs = process.arch === "x64"
      ? (() => {
        const e = dlopen("libSystem.B.dylib", {
          ...commonDarwin, "fdopendir$INODE64": opendir, "readdir$INODE64": readdir, "fstatat$INODE64": fstatat,
        }).symbols;
        return { ...e, fdopendir: e["fdopendir$INODE64"], readdir: e["readdir$INODE64"], fstatat: e["fstatat$INODE64"] };
      })()
      : dlopen("libSystem.B.dylib", { ...commonDarwin, fdopendir: opendir, readdir, fstatat }).symbols;
    return {
      ...fs,
      errnoPointer: fs.__error,
      direntTypeOffset: 20,
      typeAt(parent: number, name: Pointer) {
        const buffer = new Uint8Array(256);
        if (fs.fstatat(parent, name, ptr(buffer), 0x0020) < 0) throw lookupError();
        return read.u16(ptr(buffer), 4) & 0xf000;
      },
    };
  }
  if (process.platform !== "linux") throw new FileLookupError(os.errno.ENOSYS);
  const fs = dlopen("libc.so.6", {
    ...common, fdopendir: opendir, readdir, __errno_location: { args: [], returns: "ptr" },
    statx: { args: ["int", "ptr", "int", "u32", "ptr"], returns: "int" },
  }).symbols;
  return {
    ...fs,
    errnoPointer: fs.__errno_location,
    direntTypeOffset: 18,
    typeAt(parent: number, name: Pointer) {
      // Linux statx has a fixed ABI. Ask only for STATX_TYPE, without following symlinks.
      const buffer = new Uint8Array(256);
      if (fs.statx(parent, name, 0x0100, 1, ptr(buffer)) < 0) throw lookupError();
      return read.u16(ptr(buffer), 28) & 0xf000;
    },
  };
}

function errno(): Pointer {
  const fs = libc ??= openLibc();
  return fs.errnoPointer() as Pointer;
}

function lookupError(): FileLookupError {
  return new FileLookupError(read.i32(errno()));
}

function openAt(parent: number, name: string, flags: number): number {
  const fs = libc ??= openLibc();
  const encoded = encoder.encode(name + "\0");
  const fd = fs.openat(parent, ptr(encoded), flags, 0);
  if (fd < 0) throw lookupError();
  return fd;
}

/** Classify a directory entry with metadata only, including filesystems that return DT_UNKNOWN. */
export function entryKind(parent: number, name: string): "directory" | "file" | undefined {
  const fs = libc ??= openLibc();
  const encoded = encoder.encode(name + "\0");
  switch (fs.typeAt(parent, ptr(encoded))) {
    case 0x4000: return "directory";
    case 0x8000: return "file";
    default: return undefined;
  }
}

/** Descend from a held directory, with O_NOFOLLOW on every component. */
export function openBelow(root: number, parts: string[], directory: boolean, check?: (fd: number) => void): number {
  let fd = root;
  try {
    for (const [index, name] of parts.entries()) {
      const openDirectory = directory || index < parts.length - 1;
      if (!openDirectory && entryKind(fd, name) !== "file") throw new FileLookupError(os.errno.EACCES);
      const next = openAt(fd, name, openDirectory ? directoryFlags : fileFlags);
      if (fd !== root) closeSync(fd);
      fd = next;
      check?.(fd);
    }
    if (fd !== root) return fd;
    if (!directory) throw new FileLookupError(os.errno.EACCES);
    fd = openAt(root, ".", directoryFlags);
    check?.(fd);
    return fd;
  } catch (error) {
    if (fd !== root) closeSync(fd);
    throw error;
  }
}

/** The directory opened for a root is not the one that was verified (§5.11): nothing may be read through it. */
export class RootChangedError extends Error {
  constructor() {
    super("the project directory changed");
    this.name = "RootChangedError";
  }
}

/** Whether an open directory is the one `expected` names. A birth time of "0" was never reported and is not compared. */
export function holdsIdentity(fd: number, expected: DirectoryIdentity): boolean {
  const stat = fstatSync(fd, { bigint: true });
  return stat.isDirectory() && String(stat.dev) === expected.device && String(stat.ino) === expected.inode &&
    (expected.birthtimeNs === "0" || String(birthtime(fd, stat)) === expected.birthtimeNs);
}

/** Open a canonical root without following links; with `expected`, refuse any other directory found there. */
export function openProjectRoot(canonical: string, expected?: DirectoryIdentity): number {
  const slash = openSync("/", directoryFlags);
  let root: number;
  try {
    root = openBelow(slash, canonical.split("/").filter(Boolean), true);
  } finally {
    closeSync(slash);
  }
  if (expected && !holdsIdentity(root, expected)) {
    closeSync(root);
    throw new RootChangedError();
  }
  return root;
}

/** The metadata check prevents opening known special files; recheck the held descriptor after open. */
export function regularFileSize(fd: number): number {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new FileLookupError(os.errno.EACCES);
  return stat.size;
}

export function* entries(fd: number): Generator<{ name: string | null; kind: "directory" | "file" | undefined }> {
  const fs = libc ??= openLibc();
  const copy = openAt(fd, ".", directoryFlags);
  const stream = fs.fdopendir(copy);
  if (!stream) {
    const failure = lookupError();
    closeSync(copy);
    throw failure;
  }
  try {
    for (;;) {
      // POSIX readdir reports EOF with errno unchanged.
      const error = errno();
      new DataView(toArrayBuffer(error, 0, 4)).setInt32(0, 0, true);
      const entry = fs.readdir(stream);
      if (!entry) {
        if (read.i32(error)) throw lookupError();
        return;
      }
      const offset = fs.direntTypeOffset + 1;
      // Read the native bytes before decoding. Replacing malformed bytes could advertise a different file.
      const length = darwin ? read.u16(entry, 18) : read.u16(entry, 16) - offset;
      const raw = new Uint8Array(toArrayBuffer(entry, offset, length));
      const end = raw.indexOf(0);
      let name: string;
      try {
        name = decoder.decode(end < 0 ? raw : raw.subarray(0, end));
      } catch {
        yield { name: null, kind: undefined };
        continue;
      }
      if (name === "." || name === "..") continue;
      const type = read.u8(entry, fs.direntTypeOffset);
      if (type !== 0) {
        yield { name, kind: type === 4 ? "directory" : type === 8 ? "file" : undefined };
        continue;
      }
      let kind: "directory" | "file" | undefined;
      try {
        kind = entryKind(fd, name);
      } catch (error) {
        if (!(error instanceof FileLookupError) || ![os.errno.ENOENT, os.errno.EACCES, os.errno.EPERM].includes(error.errno)) throw error;
      }
      yield { name, kind };
    }
  } finally {
    fs.closedir(stream);
  }
}
