import { ProtocolError } from "./validate.ts";

export const SCRATCH_DIRECTORY_OPS: ReadonlySet<string> = new Set(["scratch_list", "scratch_remove"]);
export const MAX_SCRATCH_DIRECTORIES = 64;
export const MAX_SCRATCH_BYTES = 1024 * 1024 * 1024;
export const MAX_SCRATCH_REMOVAL_TTL = 300_000;
const THREAD_ID = /^thr_[a-z2-7]{26}$/u;

export type ScratchCommand = { op: "scratch_list" } | { op: "scratch_remove"; thread: string; expiresAt: number };

export interface ScratchDirectory {
  thread: string;
  bytes: number | null;
  state: "idle" | "busy" | "removing";
}

export function parseScratchCommand(body: Record<string, unknown>): ScratchCommand {
  const fields = Object.keys(body);
  if (body.op === "scratch_list" && fields.every(key => key === "op" || key === "ckpt")) return { op: body.op };
  if (body.op === "scratch_remove" && fields.every(key => ["op", "thread", "expiresAt", "ckpt"].includes(key)) &&
      typeof body.thread === "string" && THREAD_ID.test(body.thread) &&
      typeof body.expiresAt === "number" && Number.isSafeInteger(body.expiresAt)) {
    return { op: body.op, thread: body.thread, expiresAt: body.expiresAt };
  }
  throw new ProtocolError("invalid", "Invalid scratch command");
}

export function parseScratchDirectories(value: unknown): ScratchDirectory[] {
  if (!Array.isArray(value) || value.length > MAX_SCRATCH_DIRECTORIES) {
    throw new ProtocolError("invalid", "Invalid scratch directory list");
  }
  const seen = new Set<string>();
  return value.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        Object.keys(entry).length !== 3 || typeof entry.thread !== "string" ||
        !THREAD_ID.test(entry.thread) || seen.has(entry.thread) ||
        (entry.state !== "idle" && entry.state !== "busy" && entry.state !== "removing") ||
        (entry.bytes !== null && (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > MAX_SCRATCH_BYTES))) {
      throw new ProtocolError("invalid", "Invalid scratch directory entry");
    }
    seen.add(entry.thread);
    return { thread: entry.thread, bytes: entry.bytes, state: entry.state };
  });
}
