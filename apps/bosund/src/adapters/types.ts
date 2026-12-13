import type { RunSettings } from "../thread-settings.ts";
import type { ApprovalPolicyMode, ApprovalPolicyRule } from "../approval-policy.ts";
import type { BindInput } from "./bind.ts";
// Shared runtime adapter seam for bosund (Claude #19, Codex #36). Agreed on #89 with the Codex adapter.
//
// bosund owns: client signature and device checks, provenance, the editable queue (protocol §5.4), the
// run id, the durable user_message item id, `runtimeGen`, and the event log. It hands an adapter only
// verified commands and dispatched inputs.
//
// An adapter owns one native session for one Bosun thread:
// - It is created with an async `open(config)` factory. `config.resume` continues a native thread;
//   `config.previousPending` holds the still-waiting approval/question/plan_review records of an
//   earlier generation, which the adapter re-writes as `cancelled` (`runtime_restarted`) on open.
// - It writes every record of the runs it executes through `sink.record`, in order: the delivered
//   `user_message`, `run` start and end (with `steerSemantics`), runtime items, `notice`
//   `interrupt_requested`, `approval_request` / `question` / `plan_review` lifecycles, `usage`, `error`.
// - Streaming text only goes to `sink.frame` (protocol §4, no `run` field); final text lands in a record.
// - Approvals and questions: the adapter publishes `bind` (./bind.ts) and, before answering the native
//   request, recomputes it from the live pending request and the current `runtimeGen`; the decision is
//   applied only if it matches (`sameBind`).
// - Every command returns a `CommandResult`; provider exceptions are translated inside the adapter.
//   Throwing is reserved for programmer errors.
// - If its native process dies for good, the adapter cancels what is pending and closes itself; bosund
//   then opens a new adapter with a new `runtimeGen`.
import type { BlobReference } from "@bosun/crypto";
import type { ArtifactMessageVia, CommandEnvelope, Delivery, Failure, LimitWindow, Origin, RecordBody, RuntimeBillingMode } from "@bosun/protocol";
import type { ArtifactMcpConnection } from "../artifacts/mcp.ts";
import type { AuthorizeBilling } from "../billing/dispatch.ts";
import type { RuntimeId } from "../runtimes.ts";
import type { PortLaunch } from "../ports/system.ts";

import type { RuntimeLogin } from "../secrets/delivery.ts";
import type { SecretMcpConnection } from "../secrets/mcp.ts";
import type { TaskMcp } from "../subtasks/mcp.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";

/** What a runtime does with a steer (protocol §5.2, `run.data.steerSemantics`). */
export type SteerSemantics = "same_turn" | "truncate_reply";

/** Ephemeral frame body (protocol §4, `delta`). */
export interface DeltaFrame {
  kind: "delta";
  item: string;
  part: "text" | "reasoning" | "output";
  /** Increases by one per (item, part), starting at 0. */
  idx: number;
  text: string;
}

/** Account-level quota snapshot. Not thread data: bosund folds it into the encrypted inventory (BOS-303). */
export interface QuotaSnapshot {
  runtime: RuntimeId;
  /** Verified runtime account at the source of this observation, when available. */
  account?: string;
  status: "allowed" | "allowed_warning" | "rejected";
  window: string | null;
  windowMinutes?: number;
  utilization: number | null;
  resetsAt: number | null;
  at: number;
}

/** Machine-local evidence from the live Claude SDK for one native message. */
export interface ClaudeUsageAccount {
  session: string;
  message: string;
  account: string;
  startedAt: number;
}

export interface AdapterSink {
  /** Allowlisted native lifecycle evidence, kept separate from content and synthetic card completion. */
  childProgress?(event: import("../run-progress.ts").ChildObservation): void;
  /** Latest native subagent card in this writer's thread, including after adapter resume. */
  subagentRecord?(session: string, child: string): RecordBody | undefined;
  /** A native child verified by the parent adapter and the provider's thread metadata. */
  nativeChild?(binding: NativeChildBinding): NativeChildSink | undefined;
  /** Persist one item version. Called synchronously and in order; bosund assigns seq and seals it. */
  /** `nativeEnd` marks a terminal `run` record that reports the runtime's own end of the turn (`RunOutcome.native`). */
  record(body: RecordBody, nativeEnd?: true): void;
  /** A publication can be refused by the writer if its complete signed approval does not fit. */
  approvalWaiting?(item: string, bind: string): boolean;
  /** Forward one ephemeral frame to online subscribers. Never persisted. */
  frame(frame: DeltaFrame): void;
  /** Optional: account quota updates for the machine inventory. */
  nativeThread?(id: string): void;
  /** Native evidence that the runtime consumed this exact starting user message. */
  nativeMessageAccepted?(run: string, item: string): void;
  /** The active run's model reply ended and only native background work keeps the run open (`awaitingBackground`). */
  awaitingBackground?(run: string): void;
  quota?(snapshot: QuotaSnapshot): void;
  claudeUsageAccount?(binding: ClaudeUsageAccount): void;
}

export interface NativeChildBinding {
  generation: string;
  parentSession: string;
  child: string;
  card: string;
}
/** A null thread observes a verified worker for parent approvals only, without a separate history. */
export type NativeChildSink = Pick<AdapterSink, "record" | "frame"> & { thread: string | null };

/** Durable attachment metadata as written into `user_message.data.attachments` (protocol §3.3). */
export interface AttachmentMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  blob?: string;
  fileKey?: string;
  storageId?: string;
  width?: number;
  height?: number;
}

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** A decrypted local image the writer machine resolved for this delivery. Never persisted. */
export interface ImageInput {
  path: string;
  mime: ImageMime;
}

export interface UserInput {
  /** `user_message` item id, assigned by bosund (a dispatched queue item keeps its id). */
  item: string;
  text: string;
  origin: Origin;
  /** Client device id (origin `user`) or parent thread id (origin `agent`), protocol §8.3. */
  from: string;
  /** Local files for the runtime (Claude reads the bytes, Codex passes the path). */
  images?: readonly ImageInput[];
  /** Verified owner-only local attachment paths, scoped to this runtime delivery. */
  files?: readonly string[];
  attachments?: readonly AttachmentMeta[];
  refs?: readonly { ref: string }[];
  via?: ArtifactMessageVia;
}

export interface StartRunInput {
  settings?: RunSettings;
  /** Bosun run id, assigned by bosund before dispatch. */
  run: string;
  trigger: "user" | "queue" | "task" | "retry" | "limit_resume";
  /** For a Bosun continuation, message.item is its native client correlation id. */
  resumes?: string;
  /** Opaque expected runtime account for a bound native dispatch. Null means a verified signed-out binding. */
  account?: string | null;
  /** Recheck dispatch authority after any native preflight and before sending the turn. */
  canDispatch?(): boolean | "unavailable";
  /** A profile refusal evaluated after native preflight, immediately before submitting the turn. */
  profileFailure?(): Failure | undefined;
  /** A local transcript excerpt for recovery after a definitively missing ordinary session. */
  recoveredContext?: string;
  requireNativeReceipt?: boolean;
  submission?: TurnSubmission;
  delivery: Extract<Delivery, "new" | "queue">;
  message: UserInput;
  /**
   * Further queued messages the runtime receives in the same turn, after `message` and in this order. Each keeps
   * its own `user_message` record and the same delivery evidence as `message`. Only sent to an adapter with
   * `batchInput`.
   */
  batch?: readonly UserInput[];
}

/**
 * The stop proof of a cancelled subtask attempt (protocol §5.7). A start that carries it names the process that
 * receives the turn before the turn's first byte is written, and answers with a `TurnDelivery`.
 */
export interface TurnSubmission {
  /**
   * Record the receiving process. Synchronous and durable. `false`: write nothing. Refused once the start call has
   * returned, so a turn can never be written to a process the daemon did not record.
   */
  receiving(proc: { pid: number }): boolean;
}

/**
 * What became of the turn of a start that has to prove delivery: one that carries `submission`, or that requires a native
 * receipt for a first turn (`requireNativeReceipt` without `resumes`). `accepted`: a correlated receipt for this turn
 * exists, whatever happens later; a first turn's receipt is its emitted `user_message` record. `refused`: proven never to
 * have run (nothing was written, or the runtime rejected it before execution). `unknown`: everything else. A receipt
 * takes precedence over any error.
 */
export type TurnDelivery = "accepted" | "refused" | "unknown";

/** What a start observed about its turn: handed to the transport, receipted, or rejected by the runtime. */
export interface DeliveryEvidence { written: boolean; receipt: boolean; rejected: boolean }

export function turnDelivery(evidence: DeliveryEvidence): TurnDelivery {
  return evidence.receipt ? "accepted" : !evidence.written || evidence.rejected ? "refused" : "unknown";
}

/** Whether a start has to answer with its `TurnDelivery`. */
export function deliveryRequired(input: Pick<StartRunInput, "submission" | "requireNativeReceipt" | "resumes">): boolean {
  return !!input.submission || !!input.requireNativeReceipt && !input.resumes;
}

/** Run one start, and answer a start that has to prove delivery with its delivery. */
export async function withDelivery(input: StartRunInput,
  start: (evidence?: DeliveryEvidence) => Promise<StartRunResult>): Promise<StartRunResult> {
  if (!deliveryRequired(input)) return start();
  const evidence: DeliveryEvidence = { written: false, receipt: false, rejected: false };
  const result = await start(evidence);
  return { ...result, delivery: turnDelivery(evidence) };
}

/**
 * The final transport gate, run in the block that writes the turn: bind the receiving process, then recheck that the
 * dispatch is still allowed. Undefined when the turn may be written.
 */
export function transportGate(input: Pick<StartRunInput, "submission" | "canDispatch">, pid: number | undefined):
  "closed" | "unavailable" | undefined {
  if (input.submission && !(pid !== undefined && input.submission.receiving({ pid }))) return "closed";
  return dispatchRefusal(input.canDispatch);
}

export interface SteerInput {
  /** Must equal the active run (and the run must not be ending), else `stale_run`. */
  expectedRun: string;
  message: UserInput;
  canDispatch?: StartRunInput["canDispatch"];
  /**
   * Queue the message behind the model's current reply instead of interrupting it. Used while the run is
   * `awaitingBackground`, where an interrupt would also stop that background work.
   */
  behind?: boolean;
}

export function dispatchRefusal(check: StartRunInput["canDispatch"]): "closed" | "unavailable" | undefined {
  const state = check?.();
  if (state === "unavailable") return state;
  if (state === false) return "closed";
}

export interface InterruptInput {
  run: string;
  /** Skip the graceful interrupt and stop the runtime now. */
  force?: boolean;
}

export type ApprovalChoice = "approve_once" | "approve_session" | "decline" | "cancel";
export type ApprovalScope = "once" | "session" | "project" | "machine";
/** Legacy wire modes retained by plan review and cross-machine delegation. */
export type PlanMode = "read_only" | "approval_required" | "auto";
/** `auto` is the persisted alias for `auto_edit`. */
export type BosunMode = ApprovalPolicyMode | "auto";

/** A client-signed `approve` command (protocol §5.3) after bosund verified signature and device. */
export interface VerifiedApproval {
  request: string;
  decision: ApprovalChoice;
  bind: string;
  scope: ApprovalScope;
  /** Verified client device id. */
  by: string;
  /** Required to persist a scoped grant. The daemon re-verifies the original signed envelope. */
  authorization?: CommandEnvelope;
  /** Re-check this signed command immediately before an approval reply that awaited I/O. */
  reauthorize?(): void;
  /** `plan_review` only: must equal the reviewed plan's hash. */
  planHash?: string;
  /** `plan_review` approve only: requested mode; narrowed to the writer's cap, never widened. */
  mode?: BosunMode;
  /** `plan_review` decline only: delivered to the agent as a `user_message` (origin `user`). */
  feedback?: string;
}

/** Per question id (protocol §3.3 `question.data.answer`). */
export interface QuestionAnswer {
  selected: readonly string[];
  other: string | null;
  note: string | null;
}

/** A client-signed `answer` command (protocol §5.2) after bosund verified signature and device. */
export interface VerifiedAnswer {
  /** `question` item id. */
  item: string;
  request: string;
  bind: string;
  answer: Readonly<Record<string, QuestionAnswer>>;
  origin: "user";
  /** Verified client device id. */
  by: string;
  /** The user declined the question; `answer` is then empty. Only for an item with `data.declinable`. */
  decline?: true;
}

export type CommandErrorCode =
  | "busy" // a run is already active
  | "closed" // the adapter was closed
  | "unavailable" // its pinned scratch directory cannot accept work
  | "stale_run" // not the active run, or the run is already ending; the queue item stays editable
  | "unknown_request" // no pending approval with that id
  | "bind_mismatch" // recomputed bind differs (action, choices, scope, native ids, plan, runtimeGen)
  | "choice_not_offered" // decision (or plan mode) not offered
  | "scope_not_offered"
  | "stale_question" // the question is no longer waiting, or item/request/bind no longer match
  | "invalid_answer" // answer does not fit the questions
  | "runtime_unavailable" // the managed billing route cannot be verified
  | "runtime_error"; // the runtime rejected or failed the native call; see `failure`

export type CommandResult = { ok: true } | { ok: false; code: CommandErrorCode; message?: string; failure?: Failure };

export type { Failure, FailureClass } from "@bosun/protocol";

export interface RunOutcome {
  run: string;
  status: "completed" | "failed" | "interrupted" | "cancelled";
  failure?: Failure;
  /**
   * The runtime itself reported this exact turn terminal. Absent when the adapter ended the run on its own: a lost
   * transport, a timeout, a forced stop.
   */
  native?: boolean;
}

/**
 * `ok: false` is a definitive pre-dispatch rejection: the queue item stays pending. A failure after
 * dispatch is a terminal run delivered through `done`.
 */
export type SessionFailure = "resume_failed" | "session_size" | "model_changed";

export type StartRunResult =
  | { ok: true; done: Promise<RunOutcome>; delivery?: TurnDelivery }
  | { ok: false; code: CommandErrorCode; message?: string; failure?: Failure; sessionFailure?: SessionFailure; ambiguousResumeRejection?: true;
      delivery?: TurnDelivery };

/** Whether the turn is proven not delivered. The host decides on `delivery`, not on `ok`, when the adapter reports it. */
export function startRefused(result: StartRunResult): boolean {
  return result.delivery ? result.delivery === "refused" : !result.ok && result.failure?.class !== "transport_error";
}

export interface RuntimeRoute {
  provider: string;
  model: string | null;
  mode: BosunMode;
}

export type QuotaProbe = {
  account: string | null;
  quota: { state: "available" | "unknown" } | { state: "limited"; resetAt: number | null };
};

export class NativeImportUnavailable extends Error {
  constructor() { super("Native import proof is unavailable"); }
}

export class NativeSessionMissing extends Error {
  constructor(readonly reason: SessionFailure = "resume_failed") { super(reason === "resume_failed" ? "Native session not found" : "Native session cannot continue"); }
}

export interface RuntimeAdapter {
  readonly runtime: RuntimeId;
  /** Supplied by bosund; part of every bind. */
  readonly runtimeGen: string;
  readonly steerSemantics: SteerSemantics;
  /** Codex thread id or Claude session id; persist it for `resume`. Null until the runtime assigned one. */
  readonly nativeThreadId: string | null;
  readonly isClosed?: boolean;
  /**
   * The work behind the active run can go on after this adapter is closed (a shared server, or a turn read from history),
   * and closing it would lose the runtime's report of that turn's end. A stop waits for the end instead (§5.7).
   */
  readonly activeRunOutlivesClose?: boolean;
  readonly portLaunch?: PortLaunch | undefined;
  /** Fixed stdin login command for this adapter's credential store, when supported. */
  readonly secretLogin?: RuntimeLogin | undefined;
  /** Always a Bosun run id. */
  readonly activeRunId: string | null;
  /** Only for fencing an entire enrollment, including sibling adapters in this daemon. */
  terminateEnrollment?(): Promise<void>;
  /** `done` settles once, after the terminal `run` record. */
  startRun(input: StartRunInput): Promise<StartRunResult>;
  /** Accepts `StartRunInput.batch`: several queued messages delivered as one native turn. */
  readonly batchInput?: boolean;
  /**
   * The active run's model reply has ended, but the runtime keeps the run open until native background work
   * (an agent or a workflow) finishes. A message steered `behind` reaches the session without stopping it.
   */
  readonly awaitingBackground?: boolean;
  readonly route?: RuntimeRoute;
  /** Writer-local namespace, for example an isolated native state directory. */
  readonly nativeStateKey?: string | undefined;
  /** Releases a native conversation's writer at an idle turn boundary. */
  releaseIdleWriter?(): Promise<void>;
  /** The writer closes an adapter that has had no work for this long (it reopens on the next message). */
  readonly idleReleaseMs?: number;
  /** A committed approval rule change; a runtime that cannot enforce rules stops a turn a restrictive rule now covers. */
  rulesChanged?(): void;
  /** Previous Claude state key proven to describe this same resumed session. */
  readonly legacyNativeStateKey?: string | undefined;
  /** False when the adapter has reserved an ID but establishes its session on first use. */
  readonly nativeSessionReady?: boolean;
  /** Adapter-provided known native history boundary. */
  rolloverReason?(turns: number): SessionFailure | undefined;
  /** Read-only confirmation against the exact native message identity. */
  confirmsMessage?(item: string): Promise<boolean>;
  estimateInputTokens?(text: string): number;
  /** Append data-only context to the active native session without starting a turn. */
  injectHandoff?(text: string, account?: string | null, canDispatch?: () => boolean): Promise<"accepted" | "unsupported" | "uncertain">;
  activeAccount?(): Promise<string | null>;
  checkLimit?(window: LimitWindow): Promise<QuotaProbe>;
  /** Reads native history and adopts only an independently correlated turn. No prompt is sent. */
  adoptContinue?(input: StartRunInput, nativeTurn?: string): Promise<Extract<StartRunResult, { ok: true }> | null>;
  /** Protocol §5.2 `steer` and §5.4 promote. */
  steer(input: SteerInput): Promise<CommandResult>;
  /** Resolves when the runtime acknowledged the request; the run end arrives through `done` and records. */
  interrupt(input: InterruptInput): Promise<CommandResult>;
  /** Applies a verified approval (`approval_request` or `plan_review`) only if its bind matches. */
  resolveApproval(input: VerifiedApproval): Promise<CommandResult>;
  /** Updates permission mode for subsequent tool calls on a live adapter without resolving waiting approvals. */
  setPermissionMode?(mode: BosunMode): Promise<CommandResult>;
  /** Answers a waiting `question`. Ordinary steer/send never resolves a question. */
  answer(input: VerifiedAnswer): Promise<CommandResult>;
  /** Pending approvals/questions → `cancelled` (`runtime_restarted`); active run → `cancelled`. */
  close(): Promise<void>;
}

export type ProjectReadRoot = { path: string; dev: string; ino: string };

/** Fields every adapter factory accepts. Runtime-specific options extend this. */
export interface AdapterConfig {
  thread: string;
  /** Writer-local §5.14 check. Call with same-process evidence immediately before dispatch. */
  authorizeBilling?: AuthorizeBilling;
  /** Selected by the writer when installing the billing authorization callback. */
  billingMode?: RuntimeBillingMode;
  cwd: string;
  /** Daemon-owned, verified rules applicable to this thread. Read again for every invocation. */
  approvalRules?: () => readonly ApprovalPolicyRule[];
  /** Verify an imported conversation's checkout and return its project-rule root. */
  approvalProjectRoot?(): string | undefined;
  /** Reverify the local project and the optional originating signed client. */
  projectReadRoot?(client?: string): ProjectReadRoot | undefined;
  /** §5.11: the verified identity of `cwd` for a thread bound to a worktree; its readers check the directory they open. */
  rootIdentity?: DirectoryIdentity;
  rememberApproval?(authorization: CommandEnvelope, binding: BindInput & { verifiedCommand?: true }, session: string): string | undefined;
  matchesRememberedApproval?(candidate: Pick<BindInput, "type" | "action"> & { verifiedCommand?: true }, session: string): boolean;
  model?: string;
  /** `nativeThreadId` from an earlier adapter, to resume. */
  resume?: string;
  /** A writer-reserved fresh ID, supported by lazy native sessions. */
  freshSession?: string;
  expectedSession?: {
    /** Managed API sessions verify their credential generation at dispatch instead. */
    account?: string | null;
    state: string | null;
    allowLegacyClaudeState?: true;
    codexFork?: import("./codex/reference-fork.ts").CodexImportedFork;
  };
  nativeStateKey?: string;
  /** Waiting approval/question/plan_review records from an earlier generation, to cancel on open. */
  previousPending?: readonly RecordBody[];
  runtimeGen: string;
  secretMcp?: SecretMcpConnection;
  artifactMcp?: ArtifactMcpConnection;
  artifactEnv?: Readonly<Record<string, string>>;
  managedMcp?: Readonly<Record<string, string>>;
  taskMcp?: TaskMcp;
  sink: AdapterSink;
  /** Child thread of a Bosun subtask: delivered messages carry a provenance header (§8.3). */
  childThread?: boolean;
  /** Account metadata for runtimes without a turn-free quota probe. */
  account?: string | undefined;
  activeAccount?: () => Promise<string | null>;
  /** Preserve the previous route and narrow its effective permission mode. */
  continuationRoute?: RuntimeRoute;
  /** Encrypts and uploads a daemon-captured image/file to active user S3 or relay/local blob storage. */
  uploadAttachment?: (bytes: Uint8Array) => Promise<BlobReference>;
  /** Injection points for tests. */
  now?: () => number;
  newId?: (prefix: string) => string;
}

export type OpenAdapter<C extends AdapterConfig = AdapterConfig> = (config: C) => Promise<RuntimeAdapter>;

export function defaultNewId(prefix: string): string {
  return `${prefix}_${Bun.randomUUIDv7().replaceAll("-", "")}`;
}

/** Provenance header for the text the runtime sees (protocol §8.3); child threads only. */
export function provenanceHeader(message: Pick<UserInput, "origin" | "from">, childThread: boolean): string | null {
  if (!childThread) return null;
  return message.origin === "agent" ? `[from the parent agent in ${message.from}]` : `[from the user via ${message.from}]`;
}

/** Advertise explicitly shared IDs to the child without changing the recorded message. */
export function taskReferenceHint(message: UserInput, enabled: boolean): string | undefined {
  if (enabled && message.origin === "agent" && message.refs?.length) {
    return "Use the Bosun read_ref tool to open these shared references: " +
      JSON.stringify(message.refs.map(({ ref }) => ref));
  }
}

export function attachmentPaths(message: UserInput): string | undefined {
  if (message.files?.length) return `Read the attached local files as needed: ${JSON.stringify(message.files)}`;
}

const PENDING_KINDS: ReadonlySet<string> = new Set(["approval_request", "question", "plan_review"]);

/**
 * Re-write waiting approval/question/plan_review records of an earlier generation as cancelled
 * (`runtime_restarted`, protocol §3.3). Records of the current generation are left alone.
 */
export function cancelPreviousPending(
  previous: readonly RecordBody[] | undefined,
  runtimeGen: string,
  sink: AdapterSink,
  now: () => number,
): void {
  const latest = new Map<string, RecordBody>();
  for (const body of previous ?? []) latest.set(body.item, body);
  for (const body of latest.values()) {
    if (!PENDING_KINDS.has(body.kind) || body.status !== "waiting" || body.data.runtimeGen === runtimeGen) continue;
    sink.record({ ...body, ts: now(), status: "cancelled", data: { ...body.data, reason: "runtime_restarted" } });
  }
}

export type { RecordBody };
