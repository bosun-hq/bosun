// The parent launches this worker inside the Codex sandbox. All project opens
// stay below a held root and the sandbox decides which entries can be opened.
import { closeSync, constants, fstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { entries, FileLookupError, openBelow } from "../../files/descriptor.ts";
import { deniedProjectComponent, validProjectComponent, validProjectPath } from "../../files/path-policy.ts";

import type { ProjectReadRoot } from "../types.ts";

export const READ_TEXT = "read_project_text";
export const LIST_ROOT = "list_project_root";
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_ENTRIES = 128;
const MAX_SCANNED = 1024;
export const MAX_READ_RESULT = 48 * 1024;
export const READ_ERROR = "Project read unavailable or denied.";

export type ProjectReadDeny = { path: string; identity: string };

export function projectEntryIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

export function readArguments(tool: unknown, args: unknown): { path?: string } | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const keys = Object.keys(args);
  if (tool === LIST_ROOT && keys.length === 0) return {};
  if (tool !== READ_TEXT || keys.length !== 1 || keys[0] !== "path") return;
  const { path } = args as { path: unknown };
  if (!validProjectPath(path, false) || /[\u0000-\u001f\u007f]/.test(path) ||
      path.split("/").some(deniedProjectComponent)) return;
  return { path };
}

function openRegular(root: number, parts: string[], check: (fd: number) => void) {
  const fd = openBelow(root, parts, false, check);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(READ_ERROR);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readText(root: number, path: string, check: (fd: number) => void): string {
  const fd = openRegular(root, path.split("/"), check);
  try {
    const bytes = new Uint8Array(MAX_TEXT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const truncated = size > MAX_TEXT_BYTES;
    const preview = bytes.subarray(0, Math.min(size, MAX_TEXT_BYTES));
    if (preview.includes(0)) throw new Error(READ_ERROR);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(preview, { stream: truncated });
    if (fstatSync(fd).nlink !== 1) throw new Error(READ_ERROR);
    return truncated ? text + "\n[Truncated]" : text;
  } finally {
    closeSync(fd);
  }
}

function listRoot(root: number, denied: (name: string) => boolean, check: (fd: number) => void): string {
  const visible: { name: string; kind: "directory" | "file" }[] = [];
  let scanned = 0;
  let bytes = 0;
  let truncated = false;
  for (const entry of entries(root)) {
    if (++scanned > MAX_SCANNED || visible.length >= MAX_ENTRIES || bytes >= MAX_TEXT_BYTES) {
      truncated = true;
      break;
    }
    const { name, kind } = entry;
    if (!kind || !name || !validProjectComponent(name) || deniedProjectComponent(name) || denied(name) ||
        /[\u0000-\u001f\u007f]/.test(name)) continue;
    try {
      // readdir can expose names denied by the sandbox. Check the descriptor
      // before returning each name, including directories.
      const fd = kind === "directory" ? openBelow(root, [name], true, check) : openRegular(root, [name], check);
      closeSync(fd);
    } catch (error) {
      if (!(error instanceof FileLookupError) && !(error instanceof Error && error.message === READ_ERROR)) throw error;
      continue;
    }
    visible.push({ name, kind });
    bytes += Buffer.byteLength(JSON.stringify(name)) + 40;
  }
  visible.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  return JSON.stringify({ entries: visible, truncated });
}

export function projectRead(root: ProjectReadRoot, tool: unknown, args: unknown, denies: readonly ProjectReadDeny[]) {
  const normalize = (path: string) => path.normalize("NFD").toLowerCase();
  const prefixes = denies.map(({ path }) => normalize(path));
  const identities = new Set(denies.map(({ identity }) => identity));
  // The filesystem resolves names before opening their descriptors. Check its
  // identity at every component, including directories we would descend into.
  const check = (fd: number) => {
    if (identities.size && identities.has(projectEntryIdentity(fstatSync(fd, { bigint: true })))) {
      throw new Error(READ_ERROR);
    }
  };
  const denied = (relativePath: string) => {
    const path = normalize(join(root.path, relativePath));
    return prefixes.some(prefix => path === prefix || path.startsWith(prefix === "/" ? prefix : prefix + "/"));
  };
  const input = readArguments(tool, args);
  if (!input || root.path !== process.cwd() || denied(input.path ?? "")) throw new Error(READ_ERROR);
  const fd = openSync(".", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    if (String(dev) !== root.dev || String(ino) !== root.ino) throw new Error(READ_ERROR);
    check(fd);
    return input.path === undefined ? listRoot(fd, denied, check) : readText(fd, input.path, check);
  } finally {
    closeSync(fd);
  }
}
