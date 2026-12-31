import { canonicalBytes, canonicalize, sha256 } from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import { TASK_STATES, type RecordBody, type TaskState } from "./types.ts";
import { PERMISSION_MODES, type PermissionMode } from "./permissions.ts";
import { isChildProfile, PROFILE_RUNTIMES, type ProfileId } from "./profiles.ts";
import { parseReassignDestination, parseTaskCarry, type ReassignDestination, type TaskCarry } from "./paused-actions.ts";

export const TASK_SCHEMA_MAX_CHARACTERS = 32_000;
export const TASK_SCHEMA_MAX_DEPTH = 32;
export const TASK_SCHEMA_MAX_NODES = 2_000;
export const TASK_RESULT_MAX_DEPTH = 64;
export const TASK_RESULT_INLINE_BYTES = 16 * 1024;
export const TASK_OUTPUT_VALUE_BYTES = 256 * 1024;
export const TASK_OUTPUT_ENVELOPE_BYTES = 384 * 1024;

export type TaskJson = null | boolean | number | string | TaskJson[] | { [key: string]: TaskJson };
export type TaskReturnSchema = boolean | { [key: string]: TaskJson };
export type TaskOrchestrationSpawn = { orchestrationVersion?: 1; returns?: TaskReturnSchema };
export type TaskProjectionState = TaskState | "blocked" | "blocked_failed" | "queued";
export type TaskStartFailure = "runtime_missing" | "runtime_logged_out" | "native_start_refused";
export type TaskResultOverflow = { item: string; bytes: number; digest: string };
export type TaskOutputData = Omit<TaskResultOverflow, "item"> & { task: string; attempt: string; result: TaskJson };
export type TaskTypedResult =
  | { resultFormat: "json"; result: TaskJson; resultOverflow?: never }
  | { resultFormat: "json"; result?: never; resultOverflow: TaskResultOverflow };

export type TaskOrchestrationAck = {
  resultFormat?: "json";
  resultOverflow?: TaskResultOverflow;
  startFailure?: TaskStartFailure;
  followupsClosed?: true;
  destroyed?: true;
};

export type TaskOrchestrationView = {
  isolation?: "shared" | "worktree";
  queue?: { reason: "fan_out"; position: number; limit: number };
  breaker?: { chain: string; failedStarts: number; state: "closed" | "open" };
  lifecycle?: { attemptState: TaskProjectionState; settled: boolean; ended: boolean; destroyed: boolean };
};

const idPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const projectionStates: readonly TaskProjectionState[] = [...TASK_STATES, "blocked", "blocked_failed", "queued"];
const startFailures: readonly TaskStartFailure[] = ["runtime_missing", "runtime_logged_out", "native_start_refused"];
const terminalAckStates: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "declined", "not_started"]);
const ackExtensions = ["resultFormat", "resultOverflow", "startFailure", "followupsClosed", "destroyed"];

const fail = (code: string): never => { throw new ProtocolError(code, code); };
const isId = (value: unknown): value is string => typeof value === "string" && idPattern.test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function closed(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function isTaskPair(task: unknown, attempt: unknown): boolean {
  return isId(task) && isId(attempt) && attempt.startsWith(`${task}.`) && attempt.length > task.length + 1;
}

function isDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 43) return false;
  try { return fromB64u(value).length === 32; } catch { return false; }
}

function boundTree(root: unknown, maxDepth: number, maxNodes: number, depthError: string, sizeError = depthError): void {
  let nodes = 0;
  function visit(value: unknown, depth: number): void {
    if (depth > maxDepth) fail(depthError);
    if (++nodes > maxNodes) fail(sizeError);
    if (value === null || typeof value !== "object") return;
    for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child, depth + 1);
  }
  visit(root, 1);
}

/** Shared document bounds before daemon-level JSON Schema compilation (§8.7). */
export function parseTaskReturnSchema(input: unknown): TaskReturnSchema {
  if (typeof input !== "boolean" && !object(input)) return fail("invalid_schema");
  boundTree(input, TASK_SCHEMA_MAX_DEPTH, TASK_SCHEMA_MAX_NODES, "invalid_schema");
  let encoded: string;
  try { encoded = canonicalize(input); } catch { return fail("invalid_schema"); }
  let characters = 0;
  for (const _character of encoded) if (++characters > TASK_SCHEMA_MAX_CHARACTERS) return fail("too_large");
  return input as TaskReturnSchema;
}

export function parseTaskSpawnOrchestration(body: object): TaskOrchestrationSpawn {
  const fields = body as { orchestrationVersion?: unknown; returns?: unknown };
  if (!Object.hasOwn(body, "orchestrationVersion")) {
    return Object.hasOwn(body, "returns") ? fail("invalid") : {};
  }
  if (fields.orchestrationVersion !== 1) return fail("invalid");
  return { orchestrationVersion: 1, ...(Object.hasOwn(body, "returns") && { returns: parseTaskReturnSchema(fields.returns) }) };
}

/** Apply the current value depth and canonical UTF-8 byte bounds before schema evaluation. */
export function encodeTaskJson(input: unknown, maxBytes = TASK_OUTPUT_VALUE_BYTES): Uint8Array {
  // Every node takes at least one byte. Stop walking an impossible value before canonicalizing it.
  boundTree(input, TASK_RESULT_MAX_DEPTH, maxBytes, "result_invalid", "too_large");
  let bytes: Uint8Array;
  try { bytes = canonicalBytes(input); } catch { return fail("result_invalid"); }
  if (bytes.length > maxBytes) return fail("too_large");
  return bytes;
}

function parseOverflow(value: unknown): TaskResultOverflow {
  if (!closed(value, ["item", "bytes", "digest"]) || !isId(value.item) || !isCount(value.bytes) ||
      value.bytes <= TASK_RESULT_INLINE_BYTES || value.bytes > TASK_OUTPUT_VALUE_BYTES || !isDigest(value.digest)) return fail("invalid");
  return { item: value.item, bytes: value.bytes, digest: value.digest };
}

function parseTypedResult(body: Record<string, unknown>): TaskTypedResult {
  if (body.state !== "done" || body.resultFormat !== "json") return fail("invalid");
  const inline = Object.hasOwn(body, "result");
  if (inline === Object.hasOwn(body, "resultOverflow")) return fail("invalid");
  if (inline) {
    encodeTaskJson(body.result, TASK_RESULT_INLINE_BYTES);
    return { resultFormat: "json", result: body.result as TaskJson };
  }
  return { resultFormat: "json", resultOverflow: parseOverflow(body.resultOverflow) };
}

/** Parse ack extensions against the stored attempt before applying state or end proof (§§8.4, 8.7–8.8). */
export function parseTaskAckOrchestration(
  body: Record<string, unknown>,
  attempt: { orchestrationVersion?: 1; structured?: boolean },
): TaskOrchestrationAck & { result?: TaskJson } {
  if (attempt.orchestrationVersion !== 1) {
    return ackExtensions.some(field => Object.hasOwn(body, field)) ? fail("invalid") : {};
  }
  if (typeof body.state !== "string" || !(TASK_STATES as readonly string[]).includes(body.state) ||
      body.state === "stalled" || body.state === "requested" || body.state === "not_delivered" || body.state === "cancelling") return fail("invalid");
  const ack: TaskOrchestrationAck & { result?: TaskJson } = {};
  if (body.state === "done" && attempt.structured) Object.assign(ack, parseTypedResult(body));
  else if (Object.hasOwn(body, "resultFormat") || Object.hasOwn(body, "resultOverflow")) return fail("invalid");
  if (Object.hasOwn(body, "startFailure")) {
    const startFailure = startFailures.find(failure => failure === body.startFailure);
    if (body.state !== "not_started" || !startFailure) return fail("invalid");
    ack.startFailure = startFailure;
  }
  if (Object.hasOwn(body, "followupsClosed")) {
    if (body.state !== "done" || body.followupsClosed !== true) return fail("invalid");
    ack.followupsClosed = true;
  }
  if (Object.hasOwn(body, "destroyed")) {
    if (body.destroyed !== true || !terminalAckStates.has(body.state)) return fail("invalid");
    ack.destroyed = true;
  }
  return ack;
}

type TaskClientCommandBase = { thread: string; task: string; attempt: string; origin: "user" };
/**
 * §8.8 user retry: `action` is `commandDigest` of the card's `retry.action` (with `to`, of the reassign action), `mode`
 * the signed ceiling. `to` reassigns; `carry` takes the paused attempt's context with it.
 */
export type TaskRetryCommand = TaskClientCommandBase &
  { op: "task_retry"; action: string; mode: PermissionMode; to?: ReassignDestination; carry?: TaskCarry };
export type TaskClientCommand = TaskClientCommandBase &
  ({ op: "task_cancel"; abandon?: { target: string } } | { op: "task_reopen"; chain: string } |
    { op: "task_retry"; action: string; mode: PermissionMode; to?: ReassignDestination; carry?: TaskCarry } |
    { op: "task_handoff_preview" } | TaskIntegrateAction);

/** §8.10: what the user decides about the commits of a task. `head` and `target` are those that the card showed. */
export type TaskIntegrateAction = { op: "task_integrate" } &
  ({ action: "merge"; head: string; target: string } | { action: "return"; head: string; target: string; reason: string } | { action: "start" });

/** §8.10: when the machine asks about the stages of a thread's tasks. */
export const STAGE_LEVELS = ["each", "merge", "auto"] as const;
export type TaskStagesCommand = { op: "task_stages_set"; thread: string; level: (typeof STAGE_LEVELS)[number]; origin: "user" };

/** The reason of a `return`, in UTF-8. */
export const TASK_RETURN_MAX_BYTES = 16 * 1024;

/** User retries one task may spend (§8.8). */
export const TASK_USER_RETRY_LIMIT = 3;

/** Reasons `task_retry` adds to the §5.5 set; the rest of its rejections reuse existing names. */
export const TASK_RETRY_REASONS = [
  "retry_limit", "queue_full", "breaker_open", "read_only", "child_spawn_denied", "unknown_target", "policy_rejected",
] as const;

/** The closed object a parent writer publishes on an ended task's card and recomputes when applying `task_retry` (§8.8). */
export type RetryAction = {
  v: 1;
  orchestrationVersion: 1;
  thread: string;
  task: string;
  from: string;
  target: string;
  project: string;
  runtime: string;
  model: string;
  modelSource: "sent" | "default";
  workspace: "shared" | "worktree";
  base: string | null;
  returns: string | null;
  text: string;
  attachments: [];
  refs: [];
  dependencies: [];
  peers: [];
  includeResults: false;
};

/** The retry action of an attempt that runs under a subtask profile (§8.8): 20 keys, all present. */
export type RetryActionV2 = Omit<RetryAction, "v" | "orchestrationVersion"> & {
  v: 2;
  orchestrationVersion: 2;
  profile: ProfileId;
};

/** The card's `retry` field (§8.8). */
export type TaskRetry = { used: number; limit: number; mode: PermissionMode; action: RetryAction };

export const RETRY_ACTION_KEYS = [
  "v", "orchestrationVersion", "thread", "task", "from", "target", "project", "runtime", "model", "modelSource",
  "workspace", "base", "returns", "text", "attachments", "refs", "dependencies", "peers", "includeResults",
] as const;

export const RETRY_ACTION_V2_KEYS = [...RETRY_ACTION_KEYS, "profile"] as const;

const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const anyCommit = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const MAX_MODEL_CHARACTERS = 256;

function isWords(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0") && new TextEncoder().encode(value).length <= maxBytes;
}

function isEmptyArray(value: unknown): value is [] {
  return Array.isArray(value) && value.length === 0;
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * Strict parser for the 19-key retry action: every key present, `null` only for `base` and `returns`,
 * and no other key. A reader that cannot parse it must not offer the retry.
 */
export function parseRetryAction(value: unknown): RetryAction {
  if (!closed(value, RETRY_ACTION_KEYS)) return fail("invalid");
  return parseRetryFields(value, 1);
}

/**
 * Strict parser for the 20-key retry action of an attempt that runs under a subtask profile (§8.8): the version-1 keys
 * with `v: 2` and `orchestrationVersion: 2`, plus `profile`, which must be the subtask profile of `runtime`.
 */
export function parseRetryActionV2(value: unknown): RetryActionV2 {
  if (!closed(value, RETRY_ACTION_V2_KEYS)) return fail("invalid");
  const { profile, ...rest } = value;
  const action = parseRetryFields(rest, 2);
  if (!isChildProfile(profile) || PROFILE_RUNTIMES[profile] !== action.runtime) return fail("invalid");
  return { ...action, v: 2, orchestrationVersion: 2, profile };
}

/** Either retry action version, chosen by `v`. A reader that knows only version 1 keeps using `parseRetryAction`. */
export function parseAnyRetryAction(value: unknown): RetryAction | RetryActionV2 {
  return object(value) && value.v === 2 ? parseRetryActionV2(value) : parseRetryAction(value);
}

function parseRetryFields(value: Record<string, unknown>, version: 1 | 2): RetryAction {
  const { v, orchestrationVersion, thread, task, from, target, project, runtime, model, modelSource, workspace, base,
    returns, text, attachments, refs, dependencies, peers, includeResults } = value;
  if (v !== version || orchestrationVersion !== version || !isId(thread) || !isTaskPair(task, from) || !isId(target) ||
      !isId(project) || !isId(runtime) || typeof model !== "string" || model.length === 0 ||
      model.length > MAX_MODEL_CHARACTERS || model.includes("\0") ||
      (modelSource !== "sent" && modelSource !== "default") ||
      (workspace === "shared" ? base !== null : workspace !== "worktree" || typeof base !== "string" || !fullCommit.test(base)) ||
      (returns !== null && !isDigest(returns)) || !isDigest(text) ||
      !isEmptyArray(attachments) || !isEmptyArray(refs) || !isEmptyArray(dependencies) || !isEmptyArray(peers) ||
      includeResults !== false) return fail("invalid");
  return { v: 1, orchestrationVersion: 1, thread: thread as string, task: task as string, from: from as string, target, project,
    runtime, model, modelSource, workspace: workspace as RetryAction["workspace"], base: base as string | null, returns: returns as string | null, text,
    attachments: [], refs: [], dependencies: [], peers: [], includeResults };
}

/** The `action` a `task_retry` command signs: base64url SHA-256 of the action's JCS bytes. */
export function retryActionDigest(action: RetryAction | RetryActionV2): string {
  return b64u(sha256(canonicalBytes(action)));
}

/** Strict parser for the card's `retry: { used, limit, mode, action }`. */
export function parseTaskRetry(value: unknown): TaskRetry {
  if (!closed(value, ["used", "limit", "mode", "action"]) || !isCount(value.used) || value.limit !== TASK_USER_RETRY_LIMIT ||
      value.used >= value.limit || !isPermissionMode(value.mode)) return fail("invalid");
  return { used: value.used, limit: value.limit, mode: value.mode, action: parseRetryAction(value.action) };
}

/** The client-only discriminator for the dual-form task_cancel operation. */
export function isClientTaskCancellation(body: Record<string, unknown>): boolean {
  return body.op === "task_cancel" && (Object.hasOwn(body, "thread") || Object.hasOwn(body, "origin"));
}

/** Parse the closed operation after removing the common identity checkpoint. */
export function parseTaskClientCommand(body: Record<string, unknown>): TaskClientCommand {
  const { op, thread, task, attempt, origin, chain, action, mode, abandon, to, carry, head, target, reason } = body;
  if (!isId(thread) || !isId(task) || !isId(attempt) || !isTaskPair(task, attempt) || origin !== "user") return fail("invalid");
  const fields = ["op", "thread", "task", "attempt", "origin"];
  if (op === "task_cancel" && closed(body, fields)) return { op, thread, task, attempt, origin };
  if (op === "task_cancel" && closed(body, [...fields, "abandon"]) && closed(abandon, ["target"]) && isId(abandon.target)) {
    return { op, thread, task, attempt, origin, abandon: { target: abandon.target } };
  }
  if (op === "task_handoff_preview" && closed(body, fields)) return { op, thread, task, attempt, origin };
  if (op === "task_reopen" && closed(body, [...fields, "chain"]) && isId(chain)) return { op, thread, task, attempt, chain, origin };
  if (op === "task_integrate") {
    const command = { op, thread, task, attempt, origin } as const;
    if (action === "start" && closed(body, [...fields, "action"])) return { ...command, action };
    if (typeof head !== "string" || !anyCommit.test(head) || !isWords(target, 1024)) return fail("invalid");
    if (action === "merge" && closed(body, [...fields, "action", "head", "target"])) return { ...command, action, head, target };
    if (action === "return" && closed(body, [...fields, "action", "head", "target", "reason"]) && isWords(reason, TASK_RETURN_MAX_BYTES)) {
      return { ...command, action, head, target, reason };
    }
    return fail("invalid");
  }
  const optional = ["to", "carry"].filter(key => Object.hasOwn(body, key));
  if (op === "task_retry" && closed(body, [...fields, "action", "mode", ...optional]) && isDigest(action) && isPermissionMode(mode)) {
    // `carry` takes context to a destination, so it never stands without one.
    if (Object.hasOwn(body, "carry") && !Object.hasOwn(body, "to")) return fail("invalid");
    return { op, thread, task, attempt, action, mode, origin,
      ...(Object.hasOwn(body, "to") && { to: parseReassignDestination(to) }),
      ...(Object.hasOwn(body, "carry") && { carry: parseTaskCarry(carry) }) };
  }
  return fail("invalid");
}

/** Parse the closed operation after removing the common identity checkpoint. */
export function parseTaskStagesCommand(body: Record<string, unknown>): TaskStagesCommand {
  const { op, thread, level, origin } = body;
  const known = STAGE_LEVELS.find(value => value === level);
  if (op !== "task_stages_set" || !closed(body, ["op", "thread", "level", "origin"]) || !isId(thread) || !known || origin !== "user") return fail("invalid");
  return { op, thread, level: known, origin };
}

export function makeTaskOutputData(task: string, attempt: string, result: TaskJson): TaskOutputData {
  if (!isTaskPair(task, attempt)) return fail("invalid");
  const encoded = encodeTaskJson(result);
  if (encoded.length <= TASK_RESULT_INLINE_BYTES) return fail("invalid");
  return { task, attempt, result, bytes: encoded.length, digest: b64u(sha256(encoded)) };
}

/** This only proves consistency; callers opening overflow also check child relation and writer (§8.7). */
export function parseTaskOutputRecord(body: RecordBody): RecordBody<TaskOutputData> {
  if (body.kind !== "task_output" || body.status !== "completed" || !isId(body.item) ||
      !closed(body.data, ["task", "attempt", "result", "bytes", "digest"])) return fail("invalid");
  const { task, attempt, result, bytes, digest } = body.data;
  if (!isId(task) || !isId(attempt) || !isCount(bytes) || !isDigest(digest)) return fail("invalid");
  const data = makeTaskOutputData(task, attempt, result as TaskJson);
  if (data.bytes !== bytes || data.digest !== digest) return fail("invalid");
  return { ...body, data };
}

/** Validate version-1 additions without changing old task record shapes (§3.3). */
export function parseTaskRecord(body: RecordBody): RecordBody {
  const { isolation, queue, breaker, lifecycle, state } = body.data;
  if (isolation !== undefined && isolation !== "shared" && isolation !== "worktree") return fail("invalid");
  if (queue !== undefined || state === "queued") {
    if (state !== "queued" || body.status !== "pending" || Object.hasOwn(body.data, "childThread") ||
        !closed(queue, ["reason", "position", "limit"]) || queue.reason !== "fan_out" ||
        !isCount(queue.position) || queue.position === 0 || !isCount(queue.limit) || queue.limit === 0) return fail("invalid");
  }
  if (breaker !== undefined) {
    if (!closed(breaker, ["chain", "failedStarts", "state"]) || !isId(breaker.chain) ||
        !isCount(breaker.failedStarts) || breaker.failedStarts > 3 ||
        (breaker.state !== "closed" && (breaker.state !== "open" || breaker.failedStarts !== 3))) return fail("invalid");
  }
  if (lifecycle !== undefined) {
    if (!closed(lifecycle, ["attemptState", "settled", "ended", "destroyed"]) ||
        !projectionStates.some(candidate => candidate === lifecycle.attemptState) || typeof lifecycle.settled !== "boolean" ||
        typeof lifecycle.ended !== "boolean" || typeof lifecycle.destroyed !== "boolean" ||
        (lifecycle.destroyed && !lifecycle.ended)) return fail("invalid");
  }
  if (Object.hasOwn(body.data, "resultFormat") || Object.hasOwn(body.data, "resultOverflow")) parseTypedResult(body.data);
  return body;
}

export function parseTaskResultNotice(body: RecordBody): RecordBody {
  const { data } = body;
  if (body.kind !== "notice" || body.status !== "completed" || !closed(data, ["code", "level", "task", "attempt"]) ||
      data.code !== "task_result_delivered" || data.level !== "info" || !isTaskPair(data.task, data.attempt)) return fail("invalid");
  return body;
}
