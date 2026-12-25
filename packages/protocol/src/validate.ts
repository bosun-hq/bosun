import { foldReasoningDuration } from "./reasoning.ts";
import { parseArtifactRecord, sanitizeUserMessageVia } from "./artifact.ts";
import { sanitizeUserMessageNotAfter } from "./send.ts";
import { parseWorkspaceAttachment, parseWorkspaceNotice, parseWorkspaceRecord } from "./workspace.ts";
import { parseThreadMovedRecord } from "./thread-move.ts";
import { parseTaskRequest } from "./task-policy.ts";
import { parseTaskOutputRecord, parseTaskRecord, parseTaskResultNotice } from "./task-orchestration.ts";
// Dependency-free validators for wire objects. Every entry point from the network must call these.
import { ProtocolError } from "./errors.ts";
import { sanitizeBodyTokens } from "./tokens.ts";
import {
  FAILURE_CLASSES, ITEM_KINDS, LIMIT_ITEM, LIMIT_MAX_POSTPONEMENTS, LIMIT_SLOTS, LIMIT_STATUSES, LIMIT_WINDOW_KINDS,
  LIMIT_WINDOW_MINUTES, type Failure, type LimitResume, type LimitState, type LimitWindow, type RecordBody, type RecordEnvelope,
} from "./types.ts";

export { ProtocolError };

import { canonicalBase64urlByteLength } from "./b64.ts";

/** Fixed binary widths (§3.1): sha256 prev, XChaCha20 nonce, Ed25519 signature, Poly1305 tag. */
export const WIDTH = { prev: 32, nonce: 24, sig: 64, tag: 16 } as const;
export const MAX_RECORD_ID_LENGTH = 128;
export const RECORD_FIELDS: ReadonlySet<string> = new Set(["v", "t", "thread", "epoch", "seq", "key", "prev", "author", "nonce", "ct", "sig"]);
const MAX_CT = 16 * 1024 * 1024;
const ID = /^[A-Za-z0-9_.:-]+$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (o: Record<string, unknown>, k: string) => {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) throw new ProtocolError("invalid", `field ${k} must be a non-empty string`);
  return v;
};
const id = (o: Record<string, unknown>, k: string) => {
  const v = str(o, k);
  if (v.length > MAX_RECORD_ID_LENGTH || !ID.test(v)) throw new ProtocolError("invalid", `field ${k} must be an id of at most ${MAX_RECORD_ID_LENGTH} characters`);
  return v;
};
/** Strict base64url with an exact byte width, or a minimum width when `min` is set. */
const bin = (o: Record<string, unknown>, k: string, width: number, opts: { min?: boolean; max?: number } = {}) => {
  const v = str(o, k);
  const n = canonicalBase64urlByteLength(v);
  if (n < 0) throw new ProtocolError("invalid", `field ${k} must be canonical base64url`);
  if (opts.min ? n < width : n !== width) throw new ProtocolError("invalid", `field ${k} must be ${opts.min ? "at least " : ""}${width} bytes`);
  if (opts.max !== undefined && n > opts.max) throw new ProtocolError("invalid", `field ${k} exceeds ${opts.max} bytes`);
  return v;
};
const int = (o: Record<string, unknown>, k: string, min = 0) => {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw new ProtocolError("invalid", `field ${k} must be an integer >= ${min}`);
  return v;
};

export function parseRecordEnvelope(value: unknown): RecordEnvelope {
  if (!isObj(value)) throw new ProtocolError("invalid", "record must be an object");
  if (value.v !== 0) throw new ProtocolError("unsupported_version", `unsupported protocol version ${String(value.v)}`);
  if (value.t !== "rec") throw new ProtocolError("invalid", "t must be rec");
  // v0: an authenticated envelope is exactly the enumerated fields. Unknown top-level fields are rejected, never
  // stripped, so writer, relay and readers always hash, sign and verify the same bytes (§2, §3.1).
  for (const k of Object.keys(value)) if (!RECORD_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown envelope field ${k}`);
  return {
    v: 0, t: "rec",
    thread: id(value, "thread"), epoch: int(value, "epoch"), seq: int(value, "seq", 1),
    key: id(value, "key"), prev: bin(value, "prev", WIDTH.prev), author: id(value, "author"),
    nonce: bin(value, "nonce", WIDTH.nonce), ct: bin(value, "ct", WIDTH.tag, { min: true, max: MAX_CT }), sig: bin(value, "sig", WIDTH.sig),
  };
}

const STATUSES = new Set(["pending", "running", "waiting", "completed", "failed", "cancelled", "interrupted", "declined"]);
const KINDS = new Set<string>(ITEM_KINDS);

export function parseRecordBody(value: unknown): RecordBody {
  if (!isObj(value)) throw new ProtocolError("invalid", "body must be an object");
  const kind = str(value, "kind");
  if (!KINDS.has(kind)) throw new ProtocolError("unknown_kind", `unknown item kind ${kind}`);
  const status = str(value, "status");
  if (!STATUSES.has(status)) throw new ProtocolError("unknown_status", `unknown status ${status}`);
  if (!isObj(value.data)) throw new ProtocolError("invalid", "data must be an object");
  const body: RecordBody = { item: str(value, "item"), kind: kind as RecordBody["kind"], ts: int(value, "ts"), status: status as RecordBody["status"], data: value.data };
  if (value.run !== undefined) body.run = str(value, "run");
  if (value.native !== undefined) {
    if (!isObj(value.native)) throw new ProtocolError("invalid", "native must be an object");
    body.native = value.native;
  }
  // Every current reader signs the profile that a request names (§8.6), and knows a withdrawn request.
  if (kind === "task_request") return parseTaskRequest(body, { profiles: true });
  if (kind === "task") return parseTaskRecord(body);
  if (kind === "task_output") return parseTaskOutputRecord(body);
  if (kind === "workspace") return parseWorkspaceRecord(body);
  if (kind === "workspace_attachment") return parseWorkspaceAttachment(body);
  if (kind === "artifact") return parseArtifactRecord(body) as RecordBody;
  if (kind === "thread_moved") return parseThreadMovedRecord(body);
  if (kind === "notice" && body.data.code === "worktree_cleaned") return parseWorkspaceNotice(body);
  if (kind === "notice" && body.data.code === "task_result_delivered" && Object.hasOwn(body.data, "task")) {
    return parseTaskResultNotice(body);
  }
  // Optional highlight tokens nested in `data` (§3.5) are validated here, at the decrypted entry point.
  return sanitizeBodyTokens(sanitizeUserMessageNotAfter(sanitizeUserMessageVia(foldReasoningDuration(body))));
}

// Usage limits (§3.3 `failure` and `limit`, §5.2 `limit_resume`). Record data follows §2: unknown fields are
// ignored and dropped. The signed command body is closed: unknown fields are rejected.

const bool = (o: Record<string, unknown>, k: string) => {
  const v = o[k];
  if (typeof v !== "boolean") throw new ProtocolError("invalid", `field ${k} must be a boolean`);
  return v;
};
const oneOf = <T extends string>(o: Record<string, unknown>, k: string, allowed: readonly T[]): T => {
  const v = o[k];
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw new ProtocolError("invalid", `field ${k} must be one of ${allowed.join(", ")}`);
  }
  return v as T;
};
/** A required key whose value is a millisecond timestamp (safe integer >= 0) or null. */
const timeOrNull = (o: Record<string, unknown>, k: string) => {
  if (!(k in o)) throw new ProtocolError("invalid", `field ${k} is required (a timestamp or null)`);
  return o[k] === null ? null : int(o, k);
};

const WINDOW_FIELDS: ReadonlySet<string> = new Set(["kind", "minutes", "bucket", "slot"]);
const MAX_BUCKET = 128;

/** `failure.window` / `limit.window` (§3.3). Closed, because it is compared as an identity. */
export function parseLimitWindow(value: unknown): LimitWindow {
  if (!isObj(value)) throw new ProtocolError("invalid", "window must be an object");
  for (const k of Object.keys(value)) if (!WINDOW_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown window field ${k}`);
  const window: LimitWindow = { kind: oneOf(value, "kind", LIMIT_WINDOW_KINDS) };
  if (value.minutes !== undefined) window.minutes = int(value, "minutes", 1);
  if (window.kind === "other" && window.minutes === undefined) throw new ProtocolError("invalid", "window of kind other needs minutes");
  if (window.kind === "unknown" && window.minutes !== undefined) throw new ProtocolError("invalid", "window of kind unknown has no minutes");
  if ((window.kind === "five_hour" || window.kind === "weekly") && window.minutes !== undefined && window.minutes !== LIMIT_WINDOW_MINUTES[window.kind]) {
    throw new ProtocolError("invalid", `window of kind ${window.kind} must be ${LIMIT_WINDOW_MINUTES[window.kind]} minutes`);
  }
  if (window.kind === "other" && Object.values(LIMIT_WINDOW_MINUTES).includes(window.minutes as never)) {
    throw new ProtocolError("invalid", "a 300 or 10080 minute window has a named kind");
  }
  if (value.bucket !== undefined) {
    window.bucket = str(value, "bucket");
    if (window.bucket.length > MAX_BUCKET) throw new ProtocolError("invalid", `field bucket exceeds ${MAX_BUCKET} characters`);
  }
  if (value.slot !== undefined) window.slot = oneOf(value, "slot", LIMIT_SLOTS);
  return window;
}

/** `run.data.failure` (§3.3). */
export function parseFailure(value: unknown): Failure {
  if (!isObj(value)) throw new ProtocolError("invalid", "failure must be an object");
  const cls = oneOf(value, "class", FAILURE_CLASSES);
  const retryable = bool(value, "retryable");
  const message = str(value, "message");
  if (cls !== "usage_limit") {
    for (const k of ["window", "account", "resetAt"]) {
      if (k in value) throw new ProtocolError("invalid", `field ${k} is only allowed for usage_limit`);
    }
    return { class: cls, retryable, message };
  }
  return { class: cls, retryable, message, window: parseLimitWindow(value.window), account: id(value, "account"), resetAt: timeOrNull(value, "resetAt") };
}

/** `data` of a `limit` record, `task_ack.limit` and `task.data.limit` (§3.3, §8.2). */
export function parseLimit(value: unknown): LimitState {
  if (!isObj(value)) throw new ProtocolError("invalid", "limit must be an object");
  const limit: LimitState = {
    pauseId: id(value, "pauseId"), account: id(value, "account"), window: parseLimitWindow(value.window), resetAt: timeOrNull(value, "resetAt"),
    autoResume: bool(value, "autoResume"), resumeAt: timeOrNull(value, "resumeAt"), postponed: int(value, "postponed"),
  };
  if (value.attempt !== undefined) limit.attempt = id(value, "attempt");
  if (value.dispatch !== undefined) {
    const d = value.dispatch;
    if (!isObj(d)) throw new ProtocolError("invalid", "dispatch must be an object");
    if (d.state !== "unknown") throw new ProtocolError("invalid", "dispatch state must be unknown");
    limit.dispatch = { state: "unknown", run: id(d, "run") };
  }
  if (value.noCarry !== undefined) {
    if (value.noCarry !== "secret_request") throw new ProtocolError("invalid", "noCarry must be secret_request");
    limit.noCarry = "secret_request";
  }
  if (limit.postponed > LIMIT_MAX_POSTPONEMENTS) throw new ProtocolError("invalid", `postponed exceeds ${LIMIT_MAX_POSTPONEMENTS}`);
  if ((limit.resumeAt !== null) !== limit.autoResume) throw new ProtocolError("invalid", "resumeAt must be set exactly when autoResume is true");
  if (limit.autoResume && limit.resetAt === null) throw new ProtocolError("invalid", "autoResume needs a resetAt");
  if (limit.autoResume && limit.dispatch) throw new ProtocolError("invalid", "autoResume is off while dispatch is unknown");
  if (limit.resumeAt !== null && limit.resetAt !== null && limit.resumeAt < limit.resetAt) throw new ProtocolError("invalid", "resumeAt is before resetAt");
  return limit;
}

const LIMIT_STATUS_SET: ReadonlySet<string> = new Set(LIMIT_STATUSES);

/** A whole `limit` record body (§3.3): fixed item id, a run, a limit status, valid data. */
export function parseLimitRecord(value: unknown): RecordBody<LimitState> {
  const body = parseRecordBody(value);
  if (body.kind !== "limit") throw new ProtocolError("invalid", "not a limit record");
  if (body.item !== LIMIT_ITEM) throw new ProtocolError("invalid", `limit item must be ${LIMIT_ITEM}`);
  if (body.run === undefined) throw new ProtocolError("invalid", "limit record needs run");
  if (!LIMIT_STATUS_SET.has(body.status)) throw new ProtocolError("invalid", `limit status must be one of ${LIMIT_STATUSES.join(", ")}`);
  return { ...body, data: parseLimit(body.data) };
}

const LIMIT_RESUME_FIELDS: ReadonlySet<string> = new Set(["op", "thread", "pauseId", "run", "attempt", "enabled", "now", "end", "origin"]);

/** Closed `limit_resume` operation body (§5.2), after verifying and removing `ckpt` under §5.1. */
export function parseLimitResume(value: unknown): LimitResume {
  if (!isObj(value)) throw new ProtocolError("invalid", "command body must be an object");
  for (const k of Object.keys(value)) if (!LIMIT_RESUME_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown limit_resume field ${k}`);
  if (value.op !== "limit_resume") throw new ProtocolError("invalid", "op must be limit_resume");
  if (value.origin !== "user") throw new ProtocolError("invalid", "origin must be user");
  const hasRun = value.run !== undefined, hasAttempt = value.attempt !== undefined;
  if (hasRun === hasAttempt) throw new ProtocolError("invalid", "exactly one of run and attempt is required");
  const thread = id(value, "thread");
  const pauseId = id(value, "pauseId");
  const enabled = bool(value, "enabled");
  const now = value.now === undefined ? undefined : bool(value, "now");
  if (now && !enabled) throw new ProtocolError("invalid", "now requires enabled");
  if (value.end !== undefined && (value.end !== true || enabled || value.now !== undefined || hasAttempt)) {
    throw new ProtocolError("invalid", "end ends a thread's own pause, without a continue");
  }
  const target = hasRun ? { run: id(value, "run") } : { attempt: id(value, "attempt") };
  return { op: "limit_resume", thread, pauseId, ...target, enabled, ...(now !== undefined && { now }),
    ...(value.end === true && { end: true as const }), origin: "user" };
}
