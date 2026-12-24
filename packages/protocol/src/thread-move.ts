// §5.17: a thread moves to another machine. A new thread there continues it, and the old one is closed.
import type { BlobReference } from "@bosun/crypto";
import type { Hlc } from "./hlc.ts";
import { parseHlc, THREAD_ID } from "./meta.ts";
import { parseBlobReference } from "./storage-s3.ts";
import type { RecordBody } from "./types.ts";
import { ProtocolError } from "./validate.ts";

export const THREAD_MOVE = "thread_move";
export const THREAD_MOVED_KIND = "thread_moved";
/** The one item of a thread that holds its move. */
export const THREAD_MOVED_ITEM = "itm_moved";
export const MAX_CONTINUES_HISTORY_BYTES = 32 * 1024;
const MAX_LISTED_PATHS = 200;

export type ThreadMoveCommand = { op: typeof THREAD_MOVE; thread: string; to: string } & (
  | { phase: "prepare"; expiresAt: number }
  /** `hlc` is the clock of the `movedTo` update that names `to`, so that the newest of several choices counts. */
  | { phase: "commit"; hlc: Hlc }
  | { phase: "cancel" }
);

export type ThreadMoveState = "moving" | "moved" | "cancelled";
export type ThreadMovedData = { state: ThreadMoveState; to: string };

/** What a machine reports about a move. `package` is what the new thread's `continues` passes on. */
export type ThreadMoveResult = {
  /** The thread that takes over. A machine that already chose another one names that. */
  to: string;
  package?: BlobReference;
  /** Credential files that stayed behind. */
  skipped: string[];
  /** How many more there are. */
  skippedMore?: number;
  schedules: number;
  queued: number;
};

/** The `continues` field of `thread_create`. */
export type ThreadContinues = { thread: string; history: string; package?: BlobReference };

const invalid = (what: string) => new ProtocolError("invalid", `Invalid ${what}`);
const isThreadId = (value: unknown): value is string => typeof value === "string" && THREAD_ID.test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));

export function parseThreadMove(body: Record<string, unknown>): ThreadMoveCommand {
  const { op, thread, to, phase, expiresAt, hlc } = body;
  if (op !== THREAD_MOVE || !isThreadId(thread) || !isThreadId(to) || thread === to ||
      !hasOnly(body, ["op", "thread", "to", "phase", "expiresAt", "hlc", "ckpt"])) throw invalid("thread move");
  const dated = Object.hasOwn(body, "expiresAt");
  const clocked = Object.hasOwn(body, "hlc");
  if (phase === "prepare" && isCount(expiresAt) && !clocked) return { op, thread, to, phase, expiresAt };
  if (phase === "commit" && !dated) return { op, thread, to, phase, hlc: parseHlc(hlc) };
  if (phase === "cancel" && !dated && !clocked) return { op, thread, to, phase };
  throw invalid("thread move");
}

export function parseThreadContinues(raw: unknown): ThreadContinues {
  if (!isObject(raw) || !hasOnly(raw, ["thread", "history", "package"]) || !isThreadId(raw.thread) ||
      typeof raw.history !== "string" || new TextEncoder().encode(raw.history).length > MAX_CONTINUES_HISTORY_BYTES) {
    throw invalid("continued thread");
  }
  const { thread, history } = raw;
  return { thread, history, ...(raw.package !== undefined ? { package: parseBlobReference(raw.package) } : {}) };
}

export function parseThreadMoveResult(raw: unknown): ThreadMoveResult {
  if (!isObject(raw) || !hasOnly(raw, ["to", "package", "skipped", "skippedMore", "schedules", "queued"])) throw invalid("move result");
  const { to, skipped, skippedMore, schedules, queued } = raw;
  if (!isThreadId(to) || !isCount(schedules) || !isCount(queued) || (skippedMore !== undefined && !isCount(skippedMore)) ||
      !Array.isArray(skipped) || skipped.length > MAX_LISTED_PATHS || !skipped.every(path => typeof path === "string")) {
    throw invalid("move result");
  }
  return {
    to, skipped, schedules, queued,
    ...(raw.package !== undefined ? { package: parseBlobReference(raw.package) } : {}),
    ...(skippedMore !== undefined ? { skippedMore } : {}),
  };
}

export function parseThreadMovedRecord(body: RecordBody): RecordBody {
  const { state, to } = body.data;
  if (body.kind !== THREAD_MOVED_KIND || body.item !== THREAD_MOVED_ITEM || !isThreadId(to) ||
      (state !== "moving" && state !== "moved" && state !== "cancelled")) throw invalid("moved thread");
  return { ...body, data: { state, to } satisfies ThreadMovedData };
}
