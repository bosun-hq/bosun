import { b64u, fromB64u } from "./b64.ts";
import { parsePolicyProfiles, parseTaskRequestProfile, type ProfileId } from "./profiles.ts";
import type { RecordBody } from "./types.ts";
import { ProtocolError } from "./validate.ts";

export interface TaskDecisionBinding {
  target: string;
  task: string;
  attempt: string;
  request: string;
  spawnDigest: string;
}

export interface TaskPolicyRule {
  decision: "accept" | "ask" | "reject";
  maxMode: "read_only" | "approval_required" | "auto";
  projects: "all" | string[];
  runtimes: "all" | string[];
  /** Subtask profiles this rule accepts (§8.6). `"all"` runtimes never imply one. */
  profiles?: ProfileId[];
}

export interface VersionedTaskPolicy { rule: TaskPolicyRule; revision: number }

export type TaskPolicySummary = Pick<TaskPolicyRule, "decision"> & { source: string };

export const TASK_POLICY_CLIENT_OPS = new Set<string>(["policy_set", "task_decide"]) as ReadonlySet<string>;

type TaskRequestData = Omit<TaskDecisionBinding, "target"> & {
  source: string;
  project: string;
  runtime: string;
  mode: TaskPolicyRule["maxMode"];
  textPreview: string;
  /** The whole task. Without it, a preview that was cut is all there is. */
  text?: string;
  expiresAt: number;
  policyRevision: number;
  /** Present only for an attempt that names a subtask profile (§8.6). */
  profile?: ProfileId;
};

export type IncomingTaskRequest = RecordBody & { kind: "task_request" } & (
  | { status: "pending"; data: TaskRequestData }
  | { status: "completed"; data: TaskRequestData & { decision: "accept" | "decline"; decidedBy: string; at: number } }
  | { status: "cancelled"; data: TaskRequestData & { reason: "expired" | "withdrawn" } }
);

export const isPolicyRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isAttempt = (value: unknown): value is string => {
  if (!isId(value)) return false;
  const separator = value.indexOf(".", 1);
  return separator > 0 && separator < value.length - 1;
};

export function isSpawnDigest(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try { return b64u(fromB64u(value)) === value; } catch { return false; }
}

const BASE_FIELDS = ["request", "source", "task", "attempt", "spawnDigest", "project", "runtime", "mode",
  "textPreview", "expiresAt", "policyRevision"] as const;

/**
 * §8.6 records are closed because the signed client decision echoes this binding. A record naming a subtask profile is
 * accepted only when the reader passes `profiles`, because deciding it needs the profile in the signed decision. That
 * reader also accepts a card the target withdrew (`cancelled` with `reason: "withdrawn"`).
 */
export function parseTaskRequest(record: RecordBody, options: { profiles?: boolean } = {}): IncomingTaskRequest {
  const { item, kind, status, data } = record;
  const extra = status === "completed" ? ["decision", "decidedBy", "at"]
    : status === "cancelled" ? ["reason"] : [];
  const profiled = options.profiles === true && Object.hasOwn(data, "profile");
  const fields = [...BASE_FIELDS, ...extra, ...(profiled ? ["profile"] : []), ...(Object.hasOwn(data, "text") ? ["text"] : [])];
  if (profiled) {
    try { parseTaskRequestProfile(data.runtime, data.profile); }
    catch { throw new ProtocolError("invalid", "invalid task request record"); }
  }
  if (kind !== "task_request" || (status !== "pending" && status !== "completed" && status !== "cancelled") ||
    Object.keys(data).length !== fields.length || !fields.every(field => Object.hasOwn(data, field)) ||
    !isId(data.request) || item !== data.request || !isId(data.source) || !isId(data.task) ||
    !isAttempt(data.attempt) || !data.attempt.startsWith(data.task + ".") || data.attempt.length <= data.task.length + 1 ||
    !isSpawnDigest(data.spawnDigest) || !isId(data.project) || !isId(data.runtime) ||
    (data.mode !== "read_only" && data.mode !== "approval_required" && data.mode !== "auto") ||
    typeof data.textPreview !== "string" ||
    (data.text !== undefined && (typeof data.text !== "string" || !data.text.startsWith(data.textPreview))) || !isPolicyRevision(data.expiresAt) || !isPolicyRevision(data.policyRevision) ||
    (status === "completed" && ((data.decision !== "accept" && data.decision !== "decline") ||
      !isId(data.decidedBy) || !isPolicyRevision(data.at))) ||
    (status === "cancelled" && data.reason !== "expired" && !(options.profiles === true && data.reason === "withdrawn"))) {
    throw new ProtocolError("invalid", "invalid task request record");
  }
  return record as IncomingTaskRequest;
}

export type TaskPolicyResultFields = {
  revision: number;
  attempt?: string;
  state?: "accepted" | "declined";
  rememberSkipped?: true;
};

/** A task policy rule's `profiles` as stored or sent: absent reads as none. */
export function parseTaskPolicyProfiles(value: unknown): ProfileId[] {
  try { return parsePolicyProfiles(value); }
  catch { throw new ProtocolError("invalid", "invalid task policy profiles"); }
}

/** Accept only the two closed §8.6 success shapes, optionally bound to the originating operation. */
export function parseTaskPolicyResult(
  body: Record<string, unknown>, op?: string, expectedAttempt?: unknown,
): TaskPolicyResultFields | undefined {
  const hasDetails = ["revision", "attempt", "state", "rememberSkipped"].some(key => Object.hasOwn(body, key));
  const policyOp = op !== undefined && TASK_POLICY_CLIENT_OPS.has(op);
  const common = ["op", "replyTo", "at", "outcome", "ckpt"];
  if (policyOp && body.outcome === "rejected") {
    if (Object.keys(body).some(key => ![...common, "reason"].includes(key))) {
      throw new ProtocolError("invalid", "invalid task policy rejection");
    }
    return undefined;
  }
  if (!hasDetails && !policyOp) return undefined;
  const { revision, attempt, state, rememberSkipped } = body;
  const decision = op === "task_decide" || (op === undefined && attempt !== undefined);
  const fields = [...common, "disposition", "revision",
    ...(decision ? ["attempt", "state", "rememberSkipped"] : [])];
  if (body.outcome !== "accepted" || body.disposition !== "applied" || !isPolicyRevision(revision) ||
    (op !== undefined && !policyOp) || Object.keys(body).some(key => !fields.includes(key)) ||
    (decision && (!isAttempt(attempt) || (expectedAttempt !== undefined && expectedAttempt !== attempt) ||
      (state !== "accepted" && state !== "declined") || (rememberSkipped !== undefined && rememberSkipped !== true)))) {
    throw new ProtocolError("invalid", "invalid task policy result");
  }
  return { revision, ...(decision && { attempt: attempt as string, state: state as "accepted" | "declined",
    ...(rememberSkipped === true && { rememberSkipped }) }) };
}
