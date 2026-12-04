import { MAX_ENVELOPE_BYTES } from "@bosun/protocol";
import { closeSync, fstatSync, readSync, realpathSync, type BigIntStats } from "node:fs"; // Bun lacks descriptor-relative reads
import { isAbsolute, join, relative, resolve } from "node:path";
import { openBelow, openProjectRoot } from "../../files/descriptor.ts";
import { validProjectComponent } from "../../files/path-policy.ts";

// The sealed record adds fixed-size AEAD data and a bounded header and expands the
// remaining bytes by 4/3. Bosund still checks the exact serialized envelope.
export const PLAN_RECORD_BYTES = Math.floor((MAX_ENVELOPE_BYTES - 2048) * 3 / 4);
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FILENAME = /^[a-z0-9][a-z0-9-]*\.md$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface PlanSource {
  configDir: string;
  transcript: string;
  session: string;
}

export interface PlanSnapshot {
  path: string;
  identity: string;
  markdown: string;
}

type PlanRead = { plan: PlanSnapshot } | { reason: "plan_unavailable" | "record_too_large" };

function inside(root: string, path: string, depth: number): string[] | undefined {
  const parts = relative(root, path).split("/");
  if (parts.length === depth && parts.every(validProjectComponent) && join(root, ...parts) === path) return parts;
}

function lookup(configDir: string, physical: string, section: string, path: string, depth: number): string[] | undefined {
  if (!isAbsolute(path) || path.length > 4096) return;
  return inside(join(configDir, section), path, depth) ?? inside(join(physical, section), path, depth);
}

function readBytes(fd: number, start: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, start + offset);
    if (count === 0) throw new Error("file shortened");
    offset += count;
  }
  return bytes;
}

// The CLI's top-level plan_mode attachment identifies the file, even before its first
// Write. A slug, tool argument, directory listing or mtime is not a session binding.
function findPlan(root: number, transcript: string[], session: string): string | null {
  const fd = openBelow(root, ["projects", ...transcript], false);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const bytes = readBytes(fd, start, stat.size - start);
    const from = start === 0 ? 0 : bytes.indexOf(10) + 1;
    const to = bytes.lastIndexOf(10);
    if ((start > 0 && from === 0) || to < from) return null;
    let file: string | null = null;
    for (const line of utf8.decode(bytes.subarray(from, to)).split("\n").reverse()) {
      let row: { sessionId?: unknown; type?: unknown; isSidechain?: unknown;
        attachment?: { type?: unknown; isSubAgent?: unknown; planFilePath?: unknown } };
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type !== "attachment" || row.sessionId !== session || row.isSidechain !== false) continue;
      const attachment = row.attachment;
      if (attachment?.type === "plan_mode_exit") break;
      if (attachment?.type !== "plan_mode" || attachment.isSubAgent !== false) continue;
      const candidate = attachment.planFilePath;
      if (typeof candidate !== "string" || (file !== null && candidate !== file)) return null;
      file = candidate;
    }
    return file;
  } finally {
    closeSync(fd);
  }
}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

/** Read the exact plan the active SDK session named. No path from a tool input is used. */
export function readSessionPlan(source: PlanSource): PlanRead {
  if (!SESSION.test(source.session) || !isAbsolute(source.configDir)) return { reason: "plan_unavailable" };
  const configDir = resolve(source.configDir);
  let root: number | undefined;
  let fd: number | undefined;
  try {
    const physical = realpathSync(configDir);
    const transcript = lookup(configDir, physical, "projects", source.transcript, 2);
    if (transcript?.[1] !== `${source.session}.jsonl`) return { reason: "plan_unavailable" };
    root = openProjectRoot(physical);
    const candidate = findPlan(root, transcript, source.session);
    if (!candidate) return { reason: "plan_unavailable" };
    const filename = lookup(configDir, physical, "plans", candidate, 1)?.[0];
    if (!filename || !FILENAME.test(filename)) return { reason: "plan_unavailable" };
    fd = openBelow(root, ["plans", filename], false);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return { reason: "plan_unavailable" };
    if (before.size > BigInt(PLAN_RECORD_BYTES)) return { reason: "record_too_large" };
    const bytes = readBytes(fd, 0, Number(before.size));
    const after = fstatSync(fd, { bigint: true });
    const stamp = identity(before);
    if (after.nlink !== 1n || identity(after) !== stamp) return { reason: "plan_unavailable" };
    const markdown = utf8.decode(bytes);
    if (!markdown.trim()) return { reason: "plan_unavailable" };
    return { plan: { path: candidate, identity: stamp, markdown } };
  } catch {
    return { reason: "plan_unavailable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (root !== undefined) closeSync(root);
  }
}
