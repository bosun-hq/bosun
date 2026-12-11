// Bun has no descriptor-relative open API. Use openat to keep every lookup anchored
// to a directory we already opened, even if a checked path is replaced with a symlink.
import { holdsIdentity } from "../files/descriptor.ts";
import { deniedProjectComponent } from "../files/path-policy.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export type RefErrorCode = "invalid_ref" | "not_found" | "invalid_range" | "unavailable" | "too_large" | "unsupported_content" | "denied";

export class RefError extends Error {
  constructor(readonly code: RefErrorCode) {
    super(code);
    this.name = "RefError";
  }
}

const safeOpen = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const directory = safeOpen | constants.O_DIRECTORY;
const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";

let openAt: ((fd: number, name: Uint8Array, flags: number) => number) | undefined;

export function projectPath(path: string): string[] {
  if (typeof path !== "string" || path.length > 4096 || /[\\:\u0000-\u001f\u007f]/.test(path)) throw new RefError("invalid_ref");
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new RefError("invalid_ref");
  return parts;
}

export function readProjectFile(root: string, path: string, limit: number, identity?: DirectoryIdentity): Uint8Array {
  const parts = projectPath(path);
  if (parts.some(deniedProjectComponent)) throw new RefError("denied");
  if (!root.startsWith("/")) throw new RefError("invalid_ref");
  const rootParts = root.split("/").filter(Boolean);
  if (rootParts.some((part) => part === "." || part === ".." || part.includes("\0"))) throw new RefError("invalid_ref");
  const encoder = new TextEncoder();
  let fd: number | undefined;
  try {
    // The project registry supplies a canonical root. Walk it without following links too.
    openAt ??= dlopen(libc, { openat: { args: ["i32", "cstring", "i32"], returns: "i32" } }).symbols.openat;
    fd = openSync("/", directory);
    for (const [index, part] of [...rootParts, ...parts.slice(0, -1)].entries()) {
      // The root just reached must be the one that was verified.
      if (identity && index === rootParts.length && !holdsIdentity(fd, identity)) throw new RefError("unavailable");
      const next = openAt(fd, encoder.encode(part + "\0"), directory);
      if (next < 0) throw new RefError("unavailable");
      closeSync(fd);
      fd = next;
    }
    if (identity && parts.length === 1 && !holdsIdentity(fd, identity)) throw new RefError("unavailable");
    const file = openAt(fd, encoder.encode(parts.at(-1)! + "\0"), safeOpen);
    if (file < 0) throw new RefError("unavailable");
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) throw new RefError("unavailable");
      // An inode with other directory entries may also be reachable outside the root.
      if (stat.nlink !== 1) throw new RefError("denied");
      if (stat.size > limit) throw new RefError("too_large");
      const buffer = new Uint8Array(Math.min(stat.size + 1, limit + 1));
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(file, buffer, size, buffer.length - size, null);
        if (count === 0) break;
        size += count;
      }
      if (size > limit) throw new RefError("too_large");
      if (size !== stat.size) throw new RefError("unavailable");
      return buffer.subarray(0, size);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof RefError) throw error;
    throw new RefError("unavailable");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
