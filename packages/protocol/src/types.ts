// Types for docs/protocol.md v0. Every top-level wire object carries `v` and `t`.
export const PROTOCOL_VERSION = 0 as const;
/** Maximum command text length in UTF-16 code units, independent of transport byte limits. */
export const MAX_COMMAND_TEXT_UNITS = 256 * 1024;

export type ItemStatus = "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted" | "declined";

export const ITEM_KINDS = [
  "thread", "run", "user_message", "assistant_message", "reasoning", "command", "file_change", "tool_call",
  "approval_request", "question", "secret_request", "plan_review", "plan", "subagent", "task", "project_context", "thread_result", "thread_brief", "project_ticket", "notice", "error", "compaction", "usage", "ref", "snapshot",
  "limit", "task_request", "task_output", "workspace", "workspace_attachment", "run_progress", "artifact", "thread_moved", "thread_links",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface NativeIds { provider?: string; thread?: string; turn?: string; item?: string; requestId?: string | number }

/** Plaintext record body (§3.2): one version of one timeline item. */
export interface RecordBody<D = Record<string, unknown>> {
  item: string;
  kind: ItemKind;
  run?: string;
  ts: number;
  status: ItemStatus;
  native?: NativeIds;
  data: D;
}

/** Cleartext header of a persisted record (§3.1): everything except ct and sig. */
export interface RecordHeader {
  v: typeof PROTOCOL_VERSION;
  t: "rec";
  thread: string;
  epoch: number;
  seq: number;
  key: string;
  prev: string; // b64url sha256
  author: string;
  nonce: string; // b64url 24 bytes
}
export interface RecordEnvelope extends RecordHeader { ct: string; sig: string }

/** Frame (§4): signed by `author` over sha256(JCS(header) || ct), like records. */
export interface FrameEnvelope { v: 0; t: "frm"; thread: string; author: string; key: string; nonce: string; ct: string; sig: string }
export interface CommandEnvelope { v: 0; t: "cmd"; to: string; from: string; id: string; nonce: string; ct: string; sig: string }
export interface MetaEnvelope { v: 0; t: "meta"; thread: string; author: string; key: string; nonce: string; ct: string; sig: string }

export type Delivery = "new" | "queue" | "steer";
export type Origin = "user" | "agent";

/** Subtask states (§8.2). */
export const TASK_STATES = [
  "requested", "not_delivered", "accepted", "pending_policy", "not_started", "running", "waiting_approval",
  "waiting_input", "stalled", "paused", "cancelling", "done", "failed", "cancelled", "declined",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** `run.data.failure.class` (§3.3). */
export const FAILURE_CLASSES = [
  "usage_limit", "provider_error", "transport_error", "permission_error", "validation_error", "runtime_unavailable", "unknown",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** Window kind (§3.3), identified by duration: 300 min `five_hour`, 10080 min `weekly`, any other known duration `other`. */
export const LIMIT_WINDOW_KINDS = ["five_hour", "weekly", "other", "unknown"] as const;
export type LimitWindowKind = (typeof LIMIT_WINDOW_KINDS)[number];
/** Codex quota slot within a bucket. Not a duration. */
export const LIMIT_SLOTS = ["primary", "secondary"] as const;
export type LimitSlot = (typeof LIMIT_SLOTS)[number];
/** Fixed durations of the named kinds, in minutes. */
export const LIMIT_WINDOW_MINUTES = { five_hour: 300, weekly: 10_080 } as const;

/** Which usage window was hit (§3.3). Closed: it is compared as an identity (bucket scoping, push coalescing). */
export interface LimitWindow {
  kind: LimitWindowKind;
  /** Duration. Required for `other`; must match the kind for `five_hour` / `weekly`; absent for `unknown`. */
  minutes?: number;
  /** Runtime quota bucket: Codex `limitId`, Claude `rateLimitType`. */
  bucket?: string;
  /** Codex only. */
  slot?: LimitSlot;
}

/** `run.data.failure` (§3.3). `window`, `account` and `resetAt` exist only, and always, for `usage_limit`. */
export type Failure =
  | { class: Exclude<FailureClass, "usage_limit">; retryable: boolean; message: string }
  | {
    class: "usage_limit"; retryable: boolean; message: string; window: LimitWindow;
    /** Machine-local account id, never an email. */
    account: string;
    /** Milliseconds since the epoch; null when the runtime gave no reset time (no auto-resume then). */
    resetAt: number | null;
  };

/** Item id of the one `limit` record per thread (§3.3). */
export const LIMIT_ITEM = "itm_limit" as const;
/** `limit` record statuses: `waiting` means the thread is limited. */
export const LIMIT_STATUSES = ["waiting", "completed", "cancelled"] as const;
/** `resumeAt = resetAt + jitter`, jitter uniform in [0, LIMIT_JITTER_MAX_MS] (§5.7). */
export const LIMIT_JITTER_MAX_MS = 90_000;
/** Auto-resume stops after this many postponements (§5.7). */
export const LIMIT_MAX_POSTPONEMENTS = 3;
/** The fixed input of the continue run on the same native session (§5.7). */
export const LIMIT_RESUME_TEXT = "Continue where you left off. (Bosun: the usage limit has reset.)";

/** `data` of the `limit` record (§3.3), also `task_ack.limit` and `task.data.limit` for a paused attempt. */
export interface LimitState {
  /** Writer-generated identifier of this pause, even when the attempt is reused. */
  pauseId: string;
  account: string;
  window: LimitWindow;
  resetAt: number | null;
  autoResume: boolean;
  /** Non-null exactly when `autoResume`; never before `resetAt`. */
  resumeAt: number | null;
  /** Postponements so far, 0..LIMIT_MAX_POSTPONEMENTS. */
  postponed: number;
  /** Only in a subtask child thread: the paused attempt. */
  attempt?: string;
  /** The continue run's handoff is uncertain (§5.7); a proven native turn is adopted, otherwise only a user retry may dispatch. */
  dispatch?: { state: "unknown"; run: string };
  /** Only on a paused attempt's acknowledgement: its child asked for a secret, so nothing of it is carried (§8.8). */
  noCarry?: "secret_request";
}

/** Signed `limit_resume` command body (§5.2). Closed: exactly these fields, and exactly one of run / attempt. */
export type LimitResume = {
  op: "limit_resume"; thread: string; pauseId: string; enabled: boolean; now?: boolean; origin: "user";
  /** End the pause without a continue (§5.7): `enabled` false, no `now`. */
  end?: true;
} & ({ run: string; attempt?: never } | { attempt: string; run?: never });
