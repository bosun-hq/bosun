// The only file contents the update checks read (protocol §5.16): an npm package's manifest and a Homebrew receipt,
// beneath an installation directory no other user can write. Contents never leave this module; only named fields do.
import { dirname, join, sep } from "node:path";
import { hasUniqueJsonMembers } from "@bosun/identity";
import { trusted, type UpdateFs } from "./host-fs.ts";

export const MAX_METADATA_BYTES = 64 * 1024;

/** `root` and every directory above it, resolved and writable by nobody but the daemon and root. */
function trustedRoot(fs: UpdateFs, root: string): boolean {
  if (fs.realpath(root) !== root) return false;
  for (let directory = root; ; directory = dirname(directory)) {
    const stat = fs.lstat(directory);
    if (!stat.isDirectory() || !trusted(fs, stat)) return false;
    if (directory === dirname(directory)) return true;
  }
}

/**
 * The text of the regular file `relative` beneath `root`, or undefined: a link anywhere below `root`, a directory, a
 * FIFO or device, a file swapped under the check, more than `maxBytes` or invalid UTF-8 all fail without blocking.
 */
export function readBoundedBeneath(
  fs: UpdateFs, root: string, relative: readonly string[], maxBytes = MAX_METADATA_BYTES,
): string | undefined {
  try {
    if (!relative.length || relative.some(part => !part || part === "." || part === ".." || part.includes(sep)) ||
        !trustedRoot(fs, root)) return;
    let path = root;
    for (const part of relative.slice(0, -1)) {
      path = join(path, part);
      const stat = fs.lstat(path);
      if (!stat.isDirectory() || !trusted(fs, stat)) return;
    }
    path = join(path, relative.at(-1)!);
    const named = fs.lstat(path);
    if (!named.isFile()) return;
    const descriptor = fs.open(path);
    try {
      const opened = fs.fstat(descriptor);
      if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return;
      const buffer = new Uint8Array(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = fs.read(descriptor, buffer, length, buffer.length - length);
        if (read === 0) break;
        length += read;
      }
      if (length > maxBytes) return;
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    } finally {
      fs.close(descriptor);
    }
  } catch {
    return;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Parsed JSON whose members on every named path appear once; undefined makes the metadata ambiguous. */
function parseNamed(text: string | undefined, paths: readonly (readonly string[])[]): Record<string, unknown> | undefined {
  if (text === undefined) return;
  try {
    const value = object(JSON.parse(text));
    return value && hasUniqueJsonMembers(text, paths) ? value : undefined;
  } catch {
    return;
  }
}

/** `name` and `version` of `<package>/package.json`. */
export function readManifest(fs: UpdateFs, packageRoot: string): { name: string; version: string } | undefined {
  const manifest = parseNamed(readBoundedBeneath(fs, packageRoot, ["package.json"]), [["name"], ["version"]]);
  const { name, version } = manifest ?? {};
  if (typeof name === "string" && typeof version === "string") return { name, version };
}

/** `source.tap` of the install receipt beneath `root` (a cask's or a formula's directory). */
export function readReceiptTap(fs: UpdateFs, root: string, relative: readonly string[]): string | undefined {
  const receipt = parseNamed(readBoundedBeneath(fs, root, relative), [["source", "tap"], ["source", "versions"]]);
  const source = object(receipt?.source);
  if (!source || (source.versions !== undefined && !object(source.versions))) return;
  if (typeof source.tap === "string") return source.tap;
}
