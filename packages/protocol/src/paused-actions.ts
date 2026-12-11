// Wire shapes of the actions on work paused at a usage limit (§8.1b, §8.8): reassign, carried context and give-up.
// Parsers are closed: a reader that cannot parse a field must not offer the action it describes.
import { fromB64u } from "./b64.ts";
import { commandDigest } from "./envelopes.ts";
import { ProtocolError } from "./errors.ts";
import { PERMISSION_MODES, type PermissionMode } from "./permissions.ts";
import { runtimeProfile, isChildProfile } from "./profiles.ts";
import { parseAnyRetryAction, TASK_USER_RETRY_LIMIT, type RetryAction, type RetryActionV2 } from "./task-orchestration.ts";

/** The destination a signed reassign names. */
export type ReassignDestination = { target: string; project: string; runtime: string };

/** The signed position of the paused child thread's history that carried context is built at. */
export type HandoffBoundary = { epoch: number; seq: number; hash: string };

/** The `carry` of a signed reassign. `excerpt` is the digest of the reviewed bytes; required across machines. */
export type TaskCarry = { pauseId: string; boundary: HandoffBoundary; excerpt?: string };

/** `task_spawn.handoff`: historical context the new attempt's first turn receives as data. */
export type TaskHandoff = { fromAttempt: string; excerpt: string; text: string };

/** The private result of `task_handoff_preview`. */
export type HandoffPreview = {
  fromAttempt: string;
  pauseId: string;
  boundary: HandoffBoundary;
  text: string;
  bytes: number;
  entries: number;
  excerpt: string;
};

export const HANDOFF_ENTRY_KINDS = ["header", "user", "assistant", "assistant_partial", "files"] as const;
export type HandoffEntryKind = (typeof HANDOFF_ENTRY_KINDS)[number];
export type HandoffEntry = { kind: HandoffEntryKind; content: string };

/** The cap on the whole framed text. */
export const HANDOFF_MAX_BYTES = 64 * 1024;
export const HANDOFF_HEADER_MAX_BYTES = 1024;

/** The card's `reassign`: the base action of the paused or given-up attempt, before a destination is chosen. */
export type TaskReassign = {
  used: number;
  limit: number;
  mode: PermissionMode;
  action: RetryAction | RetryActionV2;
  noCarry?: "secret_request";
};
export type TaskRetirement = { attempt: string; target?: string; proof: "awaited" | "unobtainable" };
export type TaskGiveUp = { attempt: string; target: string };
export type TaskAbandoned = { attempt: string; target: string; at: number };

/** `data` of the `task_handoff` notice in the new child thread. An empty `delivered` means nothing was delivered. */
export type TaskHandoffNotice = {
  code: "task_handoff";
  level: "info";
  text: string;
  fromAttempt: string;
  excerpt: string;
  bytes: number;
  entries: number;
  dropped: number;
  delivered: string;
};

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

function fail(message = "invalid"): never { throw new ProtocolError("invalid", message); }

function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail();
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || !keys.every(key => required.includes(key) || optional.includes(key))) return fail();
  return value as Record<string, unknown>;
}

/** A 43-character base64url SHA-256. */
export function isHandoffDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 43) return false;
  try { return fromB64u(value).length === 32; } catch { return false; }
}

export function parseReassignDestination(value: unknown): ReassignDestination {
  const { target, project, runtime } = record(value, ["target", "project", "runtime"]);
  if (!isId(target) || !isId(project) || !isId(runtime)) return fail();
  return { target, project, runtime };
}

export function parseHandoffBoundary(value: unknown): HandoffBoundary {
  const { epoch, seq, hash } = record(value, ["epoch", "seq", "hash"]);
  if (!isCount(epoch) || !isCount(seq) || !isHandoffDigest(hash)) return fail();
  return { epoch, seq, hash };
}

export function parseTaskCarry(value: unknown): TaskCarry {
  const { pauseId, boundary, excerpt } = record(value, ["pauseId", "boundary"], ["excerpt"]);
  if (!isId(pauseId) || excerpt !== undefined && !isHandoffDigest(excerpt)) return fail();
  return { pauseId, boundary: parseHandoffBoundary(boundary), ...(excerpt !== undefined && { excerpt }) };
}

/** One framed entry: `[[bosun-handoff v1 entry=<n> kind=<kind> bytes=<b>]]\n<b bytes>\n`. */
export function frameHandoff(entries: readonly HandoffEntry[]): string {
  return entries.map((entry, index) =>
    `[[bosun-handoff v1 entry=${index} kind=${entry.kind} bytes=${byteLength(entry.content)}]]\n${entry.content}\n`).join("");
}

const FRAME = /^\[\[bosun-handoff v1 entry=(0|[1-9][0-9]{0,6}) kind=([a-z_]+) bytes=(0|[1-9][0-9]{0,6})\]\]$/;

/** Parse a framed text exactly: entry 0 is the only header, and every byte belongs to a frame. */
export function parseHandoffText(text: string): HandoffEntry[] {
  const bytes = encoder.encode(text);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const entries: HandoffEntry[] = [];
  for (let at = 0; at < bytes.length;) {
    const line = bytes.indexOf(10, at);
    if (line < 0) return fail("handoff framing");
    let content: string;
    let kind: HandoffEntryKind;
    try {
      const match = FRAME.exec(decoder.decode(bytes.subarray(at, line)));
      if (!match || Number(match[1]) !== entries.length) return fail("handoff framing");
      const found = HANDOFF_ENTRY_KINDS.find(value => value === match[2]);
      const end = line + 1 + Number(match[3]);
      if (!found || (found === "header") !== (entries.length === 0) || end >= bytes.length || bytes[end] !== 10) {
        return fail("handoff framing");
      }
      kind = found;
      content = decoder.decode(bytes.subarray(line + 1, end));
      at = end + 1;
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      return fail("handoff framing");
    }
    entries.push({ kind, content });
  }
  if (!entries.length || byteLength(entries[0]!.content) > HANDOFF_HEADER_MAX_BYTES || frameHandoff(entries) !== text) {
    return fail("handoff framing");
  }
  return entries;
}

/**
 * The receiver's check of `task_spawn.handoff` for attempt `attempt` of `task`. `too_large` for a text over the cap,
 * `invalid` for every other defect.
 */
export function parseTaskHandoff(value: unknown, task: string, attempt: string): TaskHandoff {
  const { fromAttempt, excerpt, text } = record(value, ["fromAttempt", "excerpt", "text"]);
  if (typeof text !== "string") return fail();
  if (byteLength(text) > HANDOFF_MAX_BYTES) throw new ProtocolError("too_large", "handoff is over the cap");
  if (!isId(fromAttempt) || !fromAttempt.startsWith(`${task}.`) || fromAttempt === attempt || !isHandoffDigest(excerpt) ||
      excerpt !== commandDigest(text)) return fail();
  parseHandoffText(text);
  return { fromAttempt, excerpt, text };
}

export function parseHandoffPreview(value: unknown): HandoffPreview {
  const { fromAttempt, pauseId, boundary, text, bytes, entries, excerpt } =
    record(value, ["fromAttempt", "pauseId", "boundary", "text", "bytes", "entries", "excerpt"]);
  if (!isId(fromAttempt) || !isId(pauseId) || typeof text !== "string" || bytes !== byteLength(text) ||
      bytes > HANDOFF_MAX_BYTES || excerpt !== commandDigest(text) || entries !== parseHandoffText(text).length) return fail();
  return { fromAttempt, pauseId, boundary: parseHandoffBoundary(boundary), text, bytes, entries: entries as number, excerpt };
}

export function parseTaskReassign(value: unknown): TaskReassign {
  const { used, limit, mode, action, noCarry } = record(value, ["used", "limit", "mode", "action"], ["noCarry"]);
  if (!isCount(used) || limit !== TASK_USER_RETRY_LIMIT || used >= limit ||
      !(PERMISSION_MODES as readonly unknown[]).includes(mode) || noCarry !== undefined && noCarry !== "secret_request") return fail();
  return { used, limit, mode: mode as PermissionMode, action: parseAnyRetryAction(action), ...(noCarry !== undefined && { noCarry }) };
}

export function parseTaskRetirement(value: unknown): TaskRetirement {
  const { attempt, target, proof } = record(value, ["attempt", "proof"], ["target"]);
  if (!isId(attempt) || target !== undefined && !isId(target) || proof !== "awaited" && proof !== "unobtainable") return fail();
  return { attempt, ...(target !== undefined && { target }), proof };
}

export function parseTaskGiveUp(value: unknown): TaskGiveUp {
  const { attempt, target } = record(value, ["attempt", "target"]);
  if (!isId(attempt) || !isId(target)) return fail();
  return { attempt, target };
}

export function parseTaskAbandoned(value: unknown): TaskAbandoned {
  const { attempt, target, at } = record(value, ["attempt", "target", "at"]);
  if (!isId(attempt) || !isId(target) || !isCount(at)) return fail();
  return { attempt, target, at };
}

export function parseTaskHandoffNotice(value: unknown): TaskHandoffNotice {
  const { code, level, text, fromAttempt, excerpt, bytes, entries, dropped, delivered } = record(value,
    ["code", "level", "text", "fromAttempt", "excerpt", "bytes", "entries", "dropped", "delivered"]);
  if (code !== "task_handoff" || level !== "info" || typeof text !== "string" || !isId(fromAttempt) ||
      !isHandoffDigest(excerpt) || !isCount(bytes) || !isCount(entries) || !isCount(dropped) || dropped > entries ||
      typeof delivered !== "string") return fail();
  return { code, level, text, fromAttempt, excerpt, bytes, entries, dropped, delivered };
}

/**
 * The action a reassign signs: the card's base action with the destination substituted (§8.8). The same runtime keeps
 * the model that was sent; otherwise the destination's single default for the runtime applies. A runtime that runs only
 * under a profile gets the version-2 action naming its subtask profile. Undefined when no model or profile applies.
 */
export function reassignAction(
  base: RetryAction | RetryActionV2, to: ReassignDestination, defaultModel: string | undefined,
): RetryAction | RetryActionV2 | undefined {
  const sent = base.runtime === to.runtime && base.modelSource === "sent";
  const model = sent ? base.model : defaultModel;
  const profile = runtimeProfile(to.runtime);
  if (model === undefined || profile !== undefined && !isChildProfile(profile)) return;
  const { v: _v, orchestrationVersion: _version, ...fields } = base;
  const { profile: _profile, ...rest } = fields as typeof fields & { profile?: unknown };
  const action = {
    ...rest, target: to.target, project: to.project, runtime: to.runtime, model, modelSource: sent ? "sent" : "default",
    workspace: "shared", base: null,
  };
  try {
    return parseAnyRetryAction(profile === undefined ? { v: 1, orchestrationVersion: 1, ...action }
      : { v: 2, orchestrationVersion: 2, ...action, profile });
  } catch {
    return;
  }
}
