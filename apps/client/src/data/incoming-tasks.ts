import { isDeviceId } from "@bosun/identity";
import { isChildProfile, isImplementedProfile, parseTaskRequest, PROFILE_RUNTIMES, ProtocolError, type ProfileId, type RecordBody, type TaskDecisionBinding } from "@bosun/protocol";
import type { RuntimeMode } from "../commands/types";
import { isSubtaskRuntime, type SubtaskRuntimeId } from "./runtime-registry";

export const TASK_MODE_LABELS: Record<RuntimeMode, string> = {
  read_only: "只读",
  approval_required: "需审批",
  auto: "自动",
  auto_edit: "自动编辑",
  full_access: "完全放行",
};

export type TaskDecision = "accept" | "decline";

type TaskRequestData = Omit<TaskDecisionBinding, "target"> & {
  source: string;
  project: string;
  runtime: SubtaskRuntimeId;
  mode: RuntimeMode;
  textPreview: string;
  expiresAt: number;
  policyRevision: number;
  /** The subtask profile the attempt would run under (§8.6): decided once, with this exact profile, and never remembered. */
  profile?: ProfileId;
  unsupportedProfile?: true;
};

export type IncomingTask = Readonly<TaskRequestData & { target: string; thread: string }>;
export type IncomingTaskState =
  | { state: "pending" }
  | { state: "resolved"; decision: TaskDecision; decidedBy: string; at: number }
  /** Ended without a decision: it expired, or (`withdrawn`) the request was withdrawn before anyone decided. */
  | { state: "expired"; withdrawn?: true };
export type TaskDecisionResult = "confirmed" | "remember_skipped" | "stale" | "not_sent" | "unknown";
export type IncomingTaskEntry = Readonly<IncomingTaskState & {
  request: IncomingTask;
  availability: "ready" | "offline" | "forbidden";
  canRemember: boolean;
}>;
export type IncomingTaskScope = Pick<IncomingTask, "target" | "source" | "task" | "attempt">;

export type IncomingTaskFocus = IncomingTaskScope & { parentThread: string; itemId: string };
export type IncomingTaskSubmission = {
  request: IncomingTask;
  decision: TaskDecision;
  remember: boolean;
  focus?: IncomingTaskFocus;
  stillViewing?: () => boolean;
};

export function matchesIncomingTaskScope(request: IncomingTask, scope: IncomingTaskScope): boolean {
  return request.target === scope.target && request.source === scope.source &&
    request.task === scope.task && request.attempt === scope.attempt;
}

export interface IncomingTaskSource {
  snapshot(): readonly IncomingTaskEntry[];
  /** Submits only an exact current request. A missing target disposition is indeterminate. */
  focusReady?(focus: IncomingTaskFocus): boolean;
  decide(input: IncomingTaskSubmission): Promise<TaskDecisionResult>;
}

export const wireTaskId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

export function taskAttempt(task: string, attempt: unknown): attempt is string {
  return wireTaskId(attempt) && attempt.startsWith(task + ".a") && /^[1-9][0-9]*$/.test(attempt.slice(task.length + 2));
}

/** The caller supplies the writer and thread from a committed, authenticated incoming stream. */
export function incomingTaskRecord(
  owner: { target: string; thread: string }, body: RecordBody,
): { request: IncomingTask } & IncomingTaskState | undefined {
  if (body.kind !== "task_request" || body.run !== undefined || body.native !== undefined || !isDeviceId(owner.target)) return;
  try {
    const { profile: named, ...withoutProfile } = body.data;
    const unsupportedProfile = Object.hasOwn(body.data, "profile") &&
      (!isChildProfile(named) || !isImplementedProfile(named) || PROFILE_RUNTIMES[named] !== body.data.runtime);
    // Validate the rest of an unsupported offer for display, while keeping its decision controls unavailable.
    const record = parseTaskRequest(unsupportedProfile ? { ...body, data: withoutProfile } : body, { profiles: true });
    const { request, source, task, attempt, spawnDigest, project, runtime, mode, textPreview, expiresAt, policyRevision, profile } = record.data;
    if (!isDeviceId(source) || !taskAttempt(task, attempt) ||
        !isSubtaskRuntime(runtime)) return;
    const subject: IncomingTask = { ...owner, request, source, task, attempt, spawnDigest, project, runtime, mode, textPreview, expiresAt, policyRevision,
      ...(profile !== undefined && { profile }), ...(unsupportedProfile && { unsupportedProfile: true }) };
    switch (record.status) {
      case "pending": return { request: subject, state: "pending" };
      case "completed": {
        const { decision, decidedBy, at } = record.data;
        if (isDeviceId(decidedBy)) return { request: subject, state: "resolved", decision, decidedBy, at };
        return;
      }
      case "cancelled": return record.data.reason === "withdrawn"
        ? { request: subject, state: "expired", withdrawn: true } : { request: subject, state: "expired" };
    }
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
  }
}

export function incomingAttemptKey(request: Pick<IncomingTask, "target" | "task" | "attempt">): string {
  return JSON.stringify([request.target, request.task, request.attempt]);
}

/** Replace the decision controls when any part of the reviewed request changes. */
export function incomingReviewKey(request: IncomingTask): string {
  return JSON.stringify([
    incomingAttemptKey(request), request.source, request.thread, request.request, request.spawnDigest,
    request.policyRevision, request.expiresAt, request.project, request.runtime, request.mode, request.textPreview,
    request.profile ?? null, request.unsupportedProfile === true,
  ]);
}

export function currentIncomingTask(
  entries: readonly IncomingTaskEntry[], request: IncomingTask, now = Date.now(),
): IncomingTaskEntry | undefined {
  if (request.expiresAt <= now) return;
  const matches = entries.filter(entry => incomingAttemptKey(entry.request) === incomingAttemptKey(request));
  if (matches.length !== 1) return;
  const current = matches[0]!;
  if (current.state === "pending" && incomingReviewKey(current.request) === incomingReviewKey(request)) return current;
}
