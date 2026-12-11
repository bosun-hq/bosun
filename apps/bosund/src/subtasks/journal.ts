import { Submissions } from "../submissions.ts";
import type { Database } from "bun:sqlite";
import { commandDigest, type CommandResultBody, type LimitState, type IncomingTaskRequest, type PermissionMode, type TaskPolicyRule, type CommandEnvelope, type TaskState } from "@bosun/protocol";
import type { TaskJson, TaskOrchestrationAck, TaskOrchestrationSpawn, TaskOrchestrationView, TaskReturnSchema } from "@bosun/protocol";
import { normalizePermissionMode, type HandoffBoundary, type ProfileId, type ReassignDestination } from "@bosun/protocol";
import { syncSchemaVersion } from "../eventlog.ts";
import { ownedTransaction } from "../local-fences.ts";
import { profilesEnforced } from "../profile-enforcement.ts";
import type { ReferenceRecord } from "../refs/index.ts";
import type { TaskReference } from "../refs/task-references.ts";
import type { AttachmentMeta, BosunMode, Failure, UserInput, VerifiedAnswer } from "../adapters/types.ts";
import { RETRY_FENCE_TABLES } from "./retry-fence.ts";

export type StoredTaskPolicyRule = Omit<TaskPolicyRule, "maxMode"> & { maxMode: BosunMode };
export type StoredTaskPolicy = { rule: StoredTaskPolicyRule; revision: number };

export type AttemptId = { task: string; attempt: string };
export interface ChildLaunch {
  id: AttemptId;
  childThread: string;
  claim: string;
}
export interface ChildRun extends ChildLaunch {
  run: string;
  runtimeGen: string;
}
export type Pending = { approval: string } | { question: string };
export type TerminalState = "not_started" | "done" | "failed" | "declined" | "cancelled";
export type ActiveState = "running" | "waiting_approval" | "waiting_input";
export type TargetState = "accepted" | "pending_policy" | "paused" | TerminalState | ActiveState;

/** This is local input to the identity and task services. Transport seals childKey to the target. */
export interface Spawn extends AttemptId, TaskOrchestrationSpawn {
  parentThread: string;
  parentRun: string;
  target: string;
  runtime: string;
  project: string;
  model?: string;
  workspace?: "shared" | "worktree";
  base?: string;
  mode: BosunMode;
  text: string;
  refs: readonly TaskReference[];
  attachments: readonly AttachmentMeta[];
  childKey: { thread: string; nonce: string; key: string; secret: string };
  notAfter: number;
  handoff?: { fromAttempt: string; excerpt: string; text: string };
  /**
   * The subtask profile the child runs under (§§8.4, 8.6). A journal spawn with a profile keeps orchestration version 1;
   * only its wire form says version 2.
   */
  profile?: ProfileId;
  /**
   * The child starts only after the exact-start check succeeds (§8.4.1). A journal spawn with it keeps orchestration
   * version 1; only its wire form says version 3. It belongs to one signed user retry.
   */
  exactStart?: true;
}

export interface TaskAck extends AttemptId, TaskOrchestrationAck {
  state: TargetState;
  reason?: string;
  run?: string;
  result?: TaskJson;
  failure?: Failure;
  pending?: Pending;
  limit?: LimitState;
}

export type ParentState = TaskState | "blocked" | "blocked_failed" | "queued";

export type DependencyBinding = AttemptId & { resultDigest: string };

export interface StagedSpawn {
  spawn: Spawn;
  dependencies: DependencyBinding[];
  digest: string;
}

/** Machine-local identity of the originating native session. */
export interface TaskDeliverySession {
  native: string;
  runtimeEpoch: number;
  account: string | null;
  state: string | null;
}

export interface Delegation {
  input: Omit<Spawn, "notAfter" | "childKey" | keyof AttemptId | "parentThread" | "parentRun">;
  number: number;
  runtimeGen: string;
  deliveryRun: string;
  deliverySession?: TaskDeliverySession;
  dependencies: readonly string[];
  includeResults: boolean;
  callerMode?: BosunMode;
  peers?: readonly string[];
}

export interface PeerMessage {
  id: string;
  parentThread: string;
  fromTask: string;
  fromAttempt: string;
  toTask: string;
  toAttempt: string;
  body: string;
  bodyBytes: number;
  createdAt: number;
  deliveredAt: number | null;
  readAt: number | null;
}

export interface ParentAttempt extends AttemptId, TaskOrchestrationView {
  parentThread: string;
  parentRun: string;
  target: string;
  childThread: string;
  spawnCommand: string;
  carriedFirstTurn?: true;
  state: ParentState;
  delegation?: Delegation;
  peers?: string[];
  effectiveMode?: BosunMode;
  blockedBy?: string[];
  dependencyAttempts?: DependencyBinding[];
  /** Exact task text staged in the sealed outbox, including any dependency results. */
  sentText?: string;
  staged?: StagedSpawn;
  supersedes?: string;
  retiring?: string;
  retirementProven?: { attempt: string; at: number };
  pendingSpawn?: Spawn;
  orchestrationVersion?: 1;
  structured?: true;
  queueSequence?: number;
  queueApproved?: true;
  automaticRetry?: true;
  /** Started by a signed user retry of `from`; its spawn is the write-once row in `subtask_user_retry`. */
  userRetry?: { from: string };
  /** The subtask profile this attempt runs under. It is sent only with a source authorization for the exact spawn. */
  profile?: ProfileId;
  /** Fixed when the attempt first waits for its source consent; it then ends `not_started` unless sent before. */
  approvalDeadline?: number;
  since: number;
  requestedAt: number;
  current: boolean;
  cancelledAt?: number;
  cancelSentAt?: number;
  cancelReason?: string;
  lastHeartbeat?: number;
  lastRemoteHeartbeat?: number;
  heartbeatBoots?: Record<string, { at: number; n: number }>;
  activeState?: ActiveState;
  proof?: "revoked" | "target_ack" | "unsent";
  outcome?: TaskAck;
  /**
   * The person stopped waiting for this attempt of a revoked machine (§8.1b). It is a decision, not end proof: state,
   * outcome and proof stay as they were.
   */
  abandoned?: { at: number; client: string; command: string; revokedSeq: number };
}

export interface TargetAttempt extends AttemptId {
  parent: string;
  state: TaskState;
  /** The subtask profile the spawn named; kept after the spawn is dropped at settlement. */
  profile?: ProfileId;
  /** The spawn required an exact start (version 3); kept after the spawn is dropped at settlement. */
  exactStart?: true;
  spawn?: Spawn;
  firstTurnRun?: string;
  spawnDigest?: string;
  isolated?: { base?: string };
  orchestrationVersion?: 1;
  returns?: TaskReturnSchema;
  submissions?: Record<string, { digest: string; reply: SubmissionReply }>;
  structuredResult?: { result: TaskJson };
  terminalAt?: number;
  childThread?: string;
  parentThread?: string;
  grantedRefs?: string[];
  effectiveMode?: BosunMode;
  policyOffer?: Extract<IncomingTaskRequest, { status: "pending" }>;
  policyDirectory?: string;
  /** An accept-once decision. For a profile request it also names the profile and the exact spawn it accepted. */
  policyApproval?: { revision: number; directory: string | null; client: string; profile?: ProfileId; spawnDigest?: string };
  startClaim?: string;
  /** Undefined for reservations written before the handoff fence was introduced. */
  startHandoff?: boolean;
  startPolicy?: { revision: number; directory: string };
  cancellingAt?: number;
  run?: string;
  runtimeGen?: string;
  question?: {
    item: string;
    request: string;
    questions: unknown;
  };
  outcome?: TaskAck;
}

export type SubmissionReply = { accepted: true }
  | { error: "too_large" | "result_invalid"; remaining: number }
  | { error: "invalid" | "closed" | "result_attempts_exhausted" | "result_already_submitted" };

/**
 * Only machine-local data. Transport effects are sent through the device identity provider.
 * Callers consume these in id order and acknowledge only after their durable side effect.
 * A consumer retries with the same id, including for result injection into the parent queue.
 */
export type Effect =
  | { kind: "card"; card: ParentAttempt }
  /** A parent-thread notice committed with the decision it reports. */
  | { kind: "notice"; parentThread: string; parentRun: string; item: string; data: Record<string, unknown> }
  | { kind: "spawn"; to: string; commandId: string; spawn: Spawn }
  | { kind: "revoke"; commandId: string; id: AttemptId }
  | { kind: "cancel"; to: string; id: AttemptId; reason: string }
  | { kind: "ack"; to: string; ack: TaskAck; wire?: CommandEnvelope }
  | ({ kind: "interrupt" } & ChildRun)
  // #41: under the child writer lock, match the waiting limit by thread, attempt, run and pauseId.
  // Persist status "cancelled", clear autoResume/resumeAt and the timer, then release the ack.
  // The consumer must fence the matching resume handoff and treat an already applied effect as success.
  | { kind: "cancel_limit"; id: AttemptId; childThread: string; run: string; pauseId: string }
  | { kind: "result"; id: AttemptId; parentThread: string; parentRun: string; result: string }
  | { kind: "send"; id: AttemptId; childThread: string; delivery: "new" | "queue" | "steer"; input: UserInput }
  | { kind: "peer_message"; messageId: string; parentThread: string; from: AttemptId; to: AttemptId; childThread: string; wake: boolean }
  | { kind: "peer_audit"; messageId: string; parentThread: string; from: AttemptId; to: AttemptId; bodyBytes: number; status: "queued" | "woken" | "delivered" };

export type ChildAnswer = VerifiedAnswer & { childThread: string };

/** The terminal states of the target, as `acks` filters them in SQL. */
const TERMINAL_ACKS = "'not_started', 'declined', 'done', 'failed', 'cancelled'";

/**
 * One row per reassign on the parent, and one per accepted carried attempt on its destination (§8.8). The local fence
 * `subtask_reassign` is derived from these rows, so they are written only in owned transactions.
 */
export const REASSIGN_TABLES = `
CREATE TABLE IF NOT EXISTS subtask_reassign (
  attempt TEXT PRIMARY KEY, from_attempt TEXT NOT NULL, task TEXT NOT NULL, intent TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_reassign_incoming (
  attempt TEXT PRIMARY KEY, accepted INTEGER NOT NULL DEFAULT 0, submission TEXT
) STRICT;
`;

/** What a signed reassign approved. Written once and never changed. */
export interface ReassignIntent {
  to: ReassignDestination;
  carry?: { kind: "same_machine" | "reviewed"; pauseId: string; boundary: HandoffBoundary; excerpt: string };
}

/** The claim of a carried first turn and exactly what it submits (§8.1). */
export interface CarriedSelection {
  claim: string;
  run: string;
  fromAttempt: string;
  excerpt: string;
  /** The block handed to the runtime; empty when nothing fits its budget. */
  delivered: string;
  entries: number;
  dropped: number;
  bytes: number;
}

const SCHEMA = `${RETRY_FENCE_TABLES}${REASSIGN_TABLES}
CREATE TABLE IF NOT EXISTS subtask_heartbeat_key (
  attempt TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, key TEXT NOT NULL, secret TEXT NOT NULL,
  list_seq INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_heartbeat_clock (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_queue_clock (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), sequence INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_reference (
  attempt TEXT NOT NULL, ref TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (attempt, ref)
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_tombstone (
  parent TEXT NOT NULL, attempt TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (parent, attempt)
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_result_claim (
  attempt TEXT PRIMARY KEY, parent_thread TEXT NOT NULL, parent_run TEXT NOT NULL,
  runtime_gen TEXT NOT NULL, source TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_effect (
  id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_policy (
  source TEXT PRIMARY KEY, body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_policy_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL, inbox TEXT
) STRICT;
INSERT OR IGNORE INTO subtask_policy_state VALUES (1, 0, NULL);
CREATE TABLE IF NOT EXISTS subtask_policy_caps (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  account_cap TEXT, local_cap TEXT
) STRICT;
INSERT OR IGNORE INTO subtask_policy_caps VALUES (1, NULL, NULL);
CREATE TABLE IF NOT EXISTS subtask_card_record (
  id INTEGER PRIMARY KEY, body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_command (
  sender TEXT NOT NULL, command TEXT NOT NULL, digest TEXT NOT NULL,
  body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (sender, command)
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_peer_messages (
  id TEXT PRIMARY KEY,
  parent_thread TEXT NOT NULL,
  from_task TEXT NOT NULL,
  from_attempt TEXT NOT NULL,
  to_task TEXT NOT NULL,
  to_attempt TEXT NOT NULL,
  body TEXT NOT NULL,
  body_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  read_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS subtask_peer_messages_inbox
  ON subtask_peer_messages (to_task, to_attempt, created_at, id);
CREATE INDEX IF NOT EXISTS subtask_peer_messages_pending
  ON subtask_peer_messages (to_task, to_attempt) WHERE delivered_at IS NULL;
CREATE TABLE IF NOT EXISTS subtask_user_retry_fence (attempt TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS subtask_task_counter (
  task TEXT PRIMARY KEY, user_retries INTEGER NOT NULL CHECK (user_retries BETWEEN 0 AND 3)
) STRICT;
`;

/**
 * Profile state of subtasks, kept only by a writer that enforces profiles. `subtask_profile_authorization` is the source
 * consent for one attempt: the profile and the digest of the exact spawn a client signed for. `subtask_profile_migration`
 * marks the one-time handling of child state written before profiles existed.
 */
const PROFILE_SCHEMA = `
CREATE TABLE IF NOT EXISTS subtask_profile_authorization (
  attempt TEXT PRIMARY KEY, task TEXT NOT NULL, profile TEXT NOT NULL, digest TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('approval', 'user_retry')), client TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_profile_migration (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), at INTEGER NOT NULL
) STRICT;
`;

/** The source consent for one profile attempt (§8.4). */
export interface ProfileAuthorization {
  attempt: string;
  task: string;
  profile: ProfileId;
  /** `profileSpawnDigest` of the spawn the client signed for. */
  digest: string;
  source: "approval" | "user_retry";
  /** The client device whose signature authorized it. */
  client: string;
  at: number;
}

/** The approved spawn of a user-retried attempt, written once when the retry is admitted. */
export interface UserRetrySnapshot {
  attempt: string;
  task: string;
  from: string;
  /** The successor's spawn command id, which is also its sealed outbox id. */
  command: string;
  /** The signed mode ceiling. */
  ceiling: PermissionMode;
  /** The signed action digest. */
  action: string;
  modelSource: "sent" | "default";
  spawn: Spawn;
  digest: string;
  sender: string;
  signedId: string;
  at: number;
}

export type DeliveryState = "claimed" | "delivered" | "refused" | "uncertain";
export type ClaimSource = "tool" | "native";
export interface ResultClaim {
  attempt: string;
  parentThread: string;
  runtimeGen: string;
  source: ClaimSource;
  state: DeliveryState;
  receipt: string | null;
}
type UserRetryRow = {
  attempt: string; task: string; from_attempt: string; command: string; ceiling: string; action: string;
  model_source: string; spawn: string; digest: string; sender: string; signed_id: string; at: number;
};

/**
 * The digest a source authorization binds (§8.4): every field of the spawn except its expiry, which the writer sets when
 * it creates or restages the attempt. Text, mode, target, runtime, profile, model and child key are all covered.
 */
export function profileSpawnDigest(spawn: Spawn | Omit<Spawn, "notAfter">): string {
  const { notAfter: _expiry, ...intent } = spawn as Spawn;
  return commandDigest(intent);
}

export function taskOutcomeDigest(outcome: TaskAck | undefined): string {
  if (!outcome) return commandDigest({});
  const { state, reason, failure, result, resultFormat, resultOverflow } = outcome;
  return commandDigest({ state, ...(reason !== undefined && { reason }), ...(failure && { failure }),
    ...(result !== undefined && { result }), ...(resultFormat && { resultFormat }), ...(resultOverflow && { resultOverflow }) });
}

type BodyRow = { body: string };
type PeerMessageRow = {
  id: string;
  parent_thread: string;
  from_task: string;
  from_attempt: string;
  to_task: string;
  to_attempt: string;
  body: string;
  body_bytes: number;
  created_at: number;
  delivered_at: number | null;
  read_at: number | null;
};
const parse = <T>(row: BodyRow | null): T | null => row ? JSON.parse(row.body) as T : null;
const toPeerMessage = (row: PeerMessageRow): PeerMessage => ({
  id: row.id,
  parentThread: row.parent_thread,
  fromTask: row.from_task,
  fromAttempt: row.from_attempt,
  toTask: row.to_task,
  toAttempt: row.to_attempt,
  body: row.body,
  bodyBytes: row.body_bytes,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  readAt: row.read_at,
});

export class SubtaskJournal {
  private readonly parentListeners = new Set<() => void>();
  private readonly peerListeners = new Set<(message: PeerMessage) => void>();
  private notifyQueued = false;

  /** Present while this writer enforces profiles: the subtask profile tables and the version-8 fence exist. */
  readonly profiles: boolean;

  constructor(private readonly db: Database) {
    db.run(SCHEMA);
    this.profiles = profilesEnforced() &&
      !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'native_profile_fence'").get();
    if (this.profiles) db.run(PROFILE_SCHEMA);
    this.atomic(() => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(subtask_result_claim)").all();
      if (!columns.some(column => column.name === "state")) {
        db.run(`
          ALTER TABLE subtask_result_claim ADD COLUMN state TEXT NOT NULL DEFAULT 'uncertain';
          ALTER TABLE subtask_result_claim ADD COLUMN receipt TEXT;
          ALTER TABLE subtask_result_claim ADD COLUMN digest TEXT;
          ALTER TABLE subtask_result_claim ADD COLUMN prior_refusal INTEGER NOT NULL DEFAULT 0;
        `);
      }
      // No process which could verify receipt survives a daemon restart.
      db.run("UPDATE subtask_result_claim SET state = 'uncertain' WHERE state = 'claimed'");
    });
    // An older binary may have deleted a thread after the last queued user retry dispatched.
    this.atomic(() => {
      db.run("DELETE FROM subtask_user_retry WHERE attempt NOT IN (SELECT attempt FROM subtask_parent)");
      db.run("DELETE FROM subtask_user_retry_fence WHERE attempt NOT IN (SELECT attempt FROM subtask_parent)");
      db.run("DELETE FROM subtask_task_counter WHERE task NOT IN (SELECT task FROM subtask_parent)");
      // A row is removed only with its own attempt, never with the one it replaced.
      db.run("DELETE FROM subtask_reassign WHERE attempt NOT IN (SELECT attempt FROM subtask_parent)");
      db.run("DELETE FROM subtask_reassign_incoming WHERE attempt NOT IN (SELECT attempt FROM subtask_target)");
      if (this.profiles) {
        db.run("DELETE FROM native_profile_fence WHERE kind = 'parent' AND key NOT IN (SELECT attempt FROM subtask_parent)");
        db.run("DELETE FROM native_profile_fence WHERE kind = 'target' AND key NOT IN (SELECT attempt FROM subtask_target)");
        db.run("DELETE FROM subtask_profile_authorization WHERE attempt NOT IN (SELECT attempt FROM subtask_parent)");
      }
      syncSchemaVersion(db);
    });
    // #152 stored only the attempt and child thread in pending interrupts.
    this.atomic(() => {
      const legacy = db.query<BodyRow & { id: number }, []>(`
        SELECT id, body FROM subtask_effect
        WHERE json_extract(body, '$.kind') = 'interrupt' AND json_type(body, '$.claim') IS NULL
      `).all();
      for (const { id, body } of legacy) {
        const effect = JSON.parse(body) as { kind: "interrupt"; id: AttemptId; childThread: string };
        const row = this.target(effect.id.attempt);
        if (row?.task === effect.id.task && row.childThread === effect.childThread &&
          row.cancellingAt !== undefined && row.startClaim && row.run && row.runtimeGen) {
          const scoped: Effect = { ...effect, claim: row.startClaim, run: row.run, runtimeGen: row.runtimeGen };
          db.query("UPDATE subtask_effect SET body = ? WHERE id = ?").run(JSON.stringify(scoped), id);
        } else {
          this.finishEffect(id);
        }
      }
    });
  }

  /** The outermost call owns the commit and syncs the local fences before it (local-fences.ts). */
  get runtimeSubmissions(): Submissions { return new Submissions(this.db); }

  atomic<T>(work: () => T): T { return ownedTransaction(this.db, work); }

  parent(attempt: string): ParentAttempt | null {
    return parse(this.db.query<BodyRow, [string]>("SELECT body FROM subtask_parent WHERE attempt = ?").get(attempt));
  }

  current(task: string): ParentAttempt | null {
    return parse(this.db.query<BodyRow, [string]>("SELECT body FROM subtask_parent WHERE task = ? AND current = 1").get(task));
  }

  parentByChildThread(childThread: string): ParentAttempt | null {
    return parse(this.db.query<BodyRow, [string]>(
      "SELECT body FROM subtask_parent WHERE json_extract(body, '$.childThread') = ? ORDER BY current DESC, rowid DESC LIMIT 1",
    ).get(childThread));
  }

  parents(): ParentAttempt[] {
    return this.db.query<BodyRow, []>("SELECT body FROM subtask_parent ORDER BY rowid").all().map((row) => parse<ParentAttempt>(row)!);
  }

  nextQueueSequence(): number {
    return this.db.query<{ sequence: number }, []>(`
      INSERT INTO subtask_queue_clock VALUES (1, 1)
      ON CONFLICT(singleton) DO UPDATE SET sequence = sequence + 1
      RETURNING sequence
    `).get()!.sequence;
  }

  saveHeartbeatKey(attempt: string, child: Spawn["childKey"], listSeq: number): void {
    this.db.query("INSERT INTO subtask_heartbeat_key (attempt, thread, key, secret, list_seq) VALUES (?, ?, ?, ?, ?)")
      .run(attempt, child.thread, child.key, child.secret, listSeq);
  }

  heartbeatKeys(): { attempt: string; target: string; thread: string; key: string; secret: string; listSeq: number }[] {
    return this.db.query<{ attempt: string; target: string; thread: string; key: string; secret: string; listSeq: number }, []>(`
      SELECT k.attempt, json_extract(p.body, '$.target') AS target, k.thread, k.key, k.secret, k.list_seq AS listSeq
      FROM subtask_heartbeat_key k JOIN subtask_parent p ON p.attempt = k.attempt
      WHERE k.retired = 0 AND p.current = 1
        AND json_extract(p.body, '$.state') IN ('running', 'waiting_input', 'waiting_approval', 'stalled')
    `).all();
  }

  retireHeartbeatKey(attempt: string): void {
    this.db.query("UPDATE subtask_heartbeat_key SET retired = 1 WHERE attempt = ?").run(attempt);
  }

  heartbeatTime(wall: number): number {
    this.db.query(`INSERT INTO subtask_heartbeat_clock VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET at = excluded.at WHERE excluded.at > at`).run(wall);
    return this.db.query<{ at: number }, []>("SELECT at FROM subtask_heartbeat_clock WHERE singleton = 1").get()!.at;
  }

  onParentChange(listener: () => void): () => void {
    this.parentListeners.add(listener);
    return () => this.parentListeners.delete(listener);
  }

  putParent(row: ParentAttempt): void {
    this.atomic(() => this.writeParentRow(row));
  }

  private writeParentRow(row: ParentAttempt): void {
    this.db.query(`
      INSERT INTO subtask_parent VALUES (?, ?, ?, ?)
      ON CONFLICT(attempt) DO UPDATE SET current = excluded.current, body = excluded.body
    `).run(row.attempt, row.task, row.current ? 1 : 0, JSON.stringify(row));
    if (row.userRetry) {
      // Older binaries cannot open the database while a user retry still waits in a parent queue.
      const waiting = row.current && (row.state === "queued" || row.state === "blocked");
      const changed = waiting
        ? this.db.query("INSERT OR IGNORE INTO subtask_user_retry_fence VALUES (?)").run(row.attempt).changes
        : this.db.query("DELETE FROM subtask_user_retry_fence WHERE attempt = ?").run(row.attempt).changes;
      if (changed) syncSchemaVersion(this.db);
    }
    if (this.profiles) this.fenceParent(row);
    if (this.parentListeners.size && !this.notifyQueued) {
      this.notifyQueued = true;
      // Re-read only after SQLite has committed (or rolled back) the enclosing transaction.
      queueMicrotask(() => {
        this.notifyQueued = false;
        for (const listener of this.parentListeners) listener();
      });
    }
  }

  target(attempt: string): TargetAttempt | null {
    return parse(this.db.query<BodyRow, [string]>("SELECT body FROM subtask_target WHERE attempt = ?").get(attempt));
  }

  targets(): TargetAttempt[] {
    return this.db.query<BodyRow, []>("SELECT body FROM subtask_target ORDER BY rowid").all().map((row) => parse<TargetAttempt>(row)!);
  }

  putTarget(row: TargetAttempt): void {
    this.atomic(() => this.writeTargetRow(row));
  }

  private writeTargetRow(row: TargetAttempt): void {
    this.db.query(`
      INSERT INTO subtask_target VALUES (?, ?)
      ON CONFLICT(attempt) DO UPDATE SET body = excluded.body
    `).run(row.attempt, JSON.stringify(row));
    if (this.profiles) {
      // An unlaunched profile attempt holds version 8 until its handoff is durable or it settles: an older writer would
      // launch it without the profile checks.
      const unlaunched = !!row.profile && (row.state === "pending_policy" || row.state === "requested" ||
        (row.state === "accepted" && row.startHandoff !== true));
      this.fence("target", row.attempt, unlaunched);
    }
  }

  /**
   * An unsent current profile attempt holds version 8: an older writer would send it without its source consent, or as
   * version 1. A committed version-2 outbox entry (`requested`) releases it, as does any settlement.
   */
  private fenceParent(row: ParentAttempt): void {
    const unsent = row.state === "blocked" || row.state === "blocked_failed" || row.state === "queued";
    this.fence("parent", row.attempt, !!row.profile && row.current && unsent);
    const authorization = this.profileAuthorization(row.attempt);
    if (!authorization) return;
    // Consent belongs to one attempt and one intent. It ends with the attempt and with any change to what it covers.
    const intent = unsent && !row.userRetry ? row.staged?.spawn ?? row.pendingSpawn : undefined;
    if (!row.current || ["not_started", "declined", "done", "failed", "cancelled"].includes(row.state) ||
        (intent && (intent.profile !== authorization.profile || profileSpawnDigest(intent) !== authorization.digest))) {
      this.db.query("DELETE FROM subtask_profile_authorization WHERE attempt = ?").run(row.attempt);
    }
  }

  private fence(kind: "parent" | "target", key: string, on: boolean): void {
    const changed = on
      ? this.db.query("INSERT OR IGNORE INTO native_profile_fence (kind, key) VALUES (?, ?)").run(kind, key).changes
      : this.db.query("DELETE FROM native_profile_fence WHERE kind = ? AND key = ?").run(kind, key).changes;
    if (changed) syncSchemaVersion(this.db);
  }

  profileAuthorization(attempt: string): ProfileAuthorization | null {
    if (!this.profiles) return null;
    const row = this.db.query<{ attempt: string; task: string; profile: ProfileId; digest: string; source: ProfileAuthorization["source"];
      client: string; at: number }, [string]>("SELECT * FROM subtask_profile_authorization WHERE attempt = ?").get(attempt);
    return row && { attempt: row.attempt, task: row.task, profile: row.profile, digest: row.digest, source: row.source,
      client: row.client, at: row.at };
  }

  /** Record the source consent for one attempt. A second consent for the same attempt replaces the first. */
  putProfileAuthorization(record: ProfileAuthorization): void {
    if (!this.profiles) throw new Error("profile authorization needs a profile-enforcing writer");
    this.db.query("INSERT OR REPLACE INTO subtask_profile_authorization VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      record.attempt, record.task, record.profile, record.digest, record.source, record.client, record.at);
  }

  /** Whether the one-time handling of pre-profile child state already ran; `mark` records that it did. */
  profileMigration(mark?: number): boolean {
    if (!this.profiles) return true;
    if (mark !== undefined) this.db.query("INSERT OR IGNORE INTO subtask_profile_migration VALUES (1, ?)").run(mark);
    return !!this.db.query("SELECT 1 FROM subtask_profile_migration").get();
  }

  reference(attempt: string, ref: string): ReferenceRecord | null {
    return parse(this.db.query<BodyRow, [string, string]>(
      "SELECT body FROM subtask_reference WHERE attempt = ? AND ref = ?",
    ).get(attempt, ref));
  }

  saveReferences(attempt: string, references: readonly TaskReference[]): void {
    for (const { ref, record } of references) {
      if (record) this.db.query("INSERT OR IGNORE INTO subtask_reference VALUES (?, ?, ?)")
        .run(attempt, ref, JSON.stringify(record));
    }
  }

  tombstoned(parent: string, attempt: string, now: number): boolean {
    return this.db.query<{ valid: number }, [string, string, number]>(
      "SELECT 1 AS valid FROM subtask_tombstone WHERE parent = ? AND attempt = ? AND expires >= ?",
    ).get(parent, attempt, now) !== null;
  }

  tombstone(parent: string, attempt: string, expires: number): void {
    this.db.query(`
      INSERT INTO subtask_tombstone VALUES (?, ?, ?)
      ON CONFLICT(parent, attempt) DO UPDATE SET expires = MAX(expires, excluded.expires)
    `).run(parent, attempt, expires);
  }

  pruneTombstones(now: number): void {
    this.db.query("DELETE FROM subtask_tombstone WHERE expires < ?").run(now);
  }

  resultDelivery(attempt: string): DeliveryState | undefined {
    return this.db.query<{ state: DeliveryState }, [string]>(
      "SELECT state FROM subtask_result_claim WHERE attempt = ?",
    ).get(attempt)?.state;
  }

  /** A definite refusal allows the other path once. A restart or ambiguity never does. */
  claimResult(row: ParentAttempt, source: ClaimSource, receipt: string, runtimeGen: string, run: string): boolean {
    const modern = row.orchestrationVersion === 1;
    if (!row.current || (modern
      ? !["done", "failed", "cancelled", "declined", "not_started"].includes(row.state)
      : row.state !== "done" || row.outcome?.result === undefined)) return false;
    const digest = !modern ? commandDigest({ result: row.outcome!.result })
      : row.breaker?.state === "open" ? commandDigest({ state: "failed", reason: "start_breaker_open" })
        : taskOutcomeDigest(row.outcome);
    return this.db.query(`
      INSERT INTO subtask_result_claim (attempt, parent_thread, parent_run, runtime_gen, source, state, receipt, digest)
      VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?)
      ON CONFLICT(attempt) DO UPDATE SET source = excluded.source, state = 'claimed', prior_refusal = 1,
        receipt = excluded.receipt, parent_run = excluded.parent_run, runtime_gen = excluded.runtime_gen
      WHERE state = 'refused' AND prior_refusal = 0 AND source <> excluded.source AND digest = excluded.digest
    `).run(row.attempt, row.parentThread, run, runtimeGen, source, receipt, digest).changes === 1;
  }

  finishResult(
    source: ClaimSource, receipt: string, thread: string, runtimeGen: string, state: Exclude<DeliveryState, "claimed">,
    run?: string,
  ): string | undefined {
    return this.db.query<{ attempt: string }, [DeliveryState, ClaimSource, string, string, string, string | null, string | null]>(`
      UPDATE subtask_result_claim SET state = ?
      WHERE source = ? AND receipt = ? AND parent_thread = ? AND runtime_gen = ?
        AND state = 'claimed' AND (? IS NULL OR parent_run = ?)
      RETURNING attempt
    `).get(state, source, receipt, thread, runtimeGen, run ?? null, run ?? null)?.attempt;
  }

  /** Native result claims in a thread that no live process can still settle. */
  settledNativeResults(thread: string): Array<{ attempt: string; receipt: string }> {
    return this.db.query<{ attempt: string; receipt: string }, [string]>(`
      SELECT attempt, receipt FROM subtask_result_claim
      WHERE parent_thread = ? AND source = 'native' AND receipt IS NOT NULL AND state IN ('uncertain', 'refused')
    `).all(thread);
  }

  /**
   * Forget a native claim once its queued message is proven never handed to the runtime (still pending, or
   * cancelled, without any dispatch). The caller re-emits the result, which claims and queues it afresh.
   */
  releaseNativeResult(attempt: string, receipt: string): boolean {
    return this.db.query(`
      DELETE FROM subtask_result_claim
      WHERE attempt = ? AND source = 'native' AND receipt = ? AND state IN ('uncertain', 'refused')
    `).run(attempt, receipt).changes === 1;
  }

  resultClaim(attempt: string): ResultClaim | undefined {
    const row = this.db.query<{ attempt: string; parent_thread: string; runtime_gen: string; source: ClaimSource;
      state: DeliveryState; receipt: string | null }, [string]>(
      "SELECT attempt, parent_thread, runtime_gen, source, state, receipt FROM subtask_result_claim WHERE attempt = ?",
    ).get(attempt);
    return row ? { attempt: row.attempt, parentThread: row.parent_thread, runtimeGen: row.runtime_gen, source: row.source,
      state: row.state, receipt: row.receipt } : undefined;
  }

  userRetry(attempt: string): UserRetrySnapshot | null {
    const row = this.db.query<UserRetryRow, [string]>("SELECT * FROM subtask_user_retry WHERE attempt = ?").get(attempt);
    if (!row) return null;
    const ceiling = normalizePermissionMode(row.ceiling);
    if (ceiling !== row.ceiling || (row.model_source !== "sent" && row.model_source !== "default")) return null;
    let spawn: Spawn;
    try { spawn = JSON.parse(row.spawn) as Spawn; } catch { return null; }
    return { attempt: row.attempt, task: row.task, from: row.from_attempt, command: row.command, ceiling, action: row.action,
      modelSource: row.model_source, spawn, digest: row.digest, sender: row.sender, signedId: row.signed_id, at: row.at };
  }

  putReassign(attempt: string, from: string, task: string, intent: ReassignIntent): void {
    this.atomic(() => {
      this.db.query("INSERT INTO subtask_reassign VALUES (?, ?, ?, ?)").run(attempt, from, task, JSON.stringify(intent));
    });
  }

  reassignIntent(attempt: string): { from: string; task: string; intent: ReassignIntent } | null {
    const row = this.db.query<{ from_attempt: string; task: string; intent: string }, [string]>(
      "SELECT from_attempt, task, intent FROM subtask_reassign WHERE attempt = ?").get(attempt);
    return row && { from: row.from_attempt, task: row.task, intent: JSON.parse(row.intent) as ReassignIntent };
  }

  /** The key the parent minted for an attempt's child thread, kept whether or not its heartbeat use is retired. */
  childKeyOf(attempt: string): { thread: string; key: string; secret: string } | null {
    return this.db.query<{ thread: string; key: string; secret: string }, [string]>(
      "SELECT thread, key, secret FROM subtask_heartbeat_key WHERE attempt = ?").get(attempt);
  }

  putIncoming(attempt: string): void {
    this.atomic(() => { this.db.query("INSERT OR IGNORE INTO subtask_reassign_incoming (attempt) VALUES (?)").run(attempt); });
  }

  incoming(attempt: string): { accepted: boolean; selection: CarriedSelection | null } | null {
    const row = this.db.query<{ accepted: number; submission: string | null }, [string]>(
      "SELECT accepted, submission FROM subtask_reassign_incoming WHERE attempt = ?").get(attempt);
    return row && { accepted: row.accepted === 1,
      selection: row.submission === null ? null : JSON.parse(row.submission) as CarriedSelection };
  }

  claimIncoming(attempt: string, selection: CarriedSelection): void {
    this.atomic(() => {
      this.db.query("UPDATE subtask_reassign_incoming SET submission = ? WHERE attempt = ?")
        .run(JSON.stringify(selection), attempt);
    });
  }

  acceptIncoming(attempt: string): void {
    this.atomic(() => { this.db.query("UPDATE subtask_reassign_incoming SET accepted = 1 WHERE attempt = ?").run(attempt); });
  }

  userRetryFrom(from: string): string | undefined {
    return this.db.query<{ attempt: string }, [string]>("SELECT attempt FROM subtask_user_retry WHERE from_attempt = ?")
      .get(from)?.attempt;
  }

  /** Write once: a second snapshot for the same attempt or ended attempt fails the enclosing transaction. */
  putUserRetry(snapshot: UserRetrySnapshot): void {
    this.atomic(() => {
      this.db.query("INSERT INTO subtask_user_retry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        snapshot.attempt, snapshot.task, snapshot.from, snapshot.command, snapshot.ceiling, snapshot.action,
        snapshot.modelSource, JSON.stringify(snapshot.spawn), snapshot.digest, snapshot.sender, snapshot.signedId, snapshot.at);
    });
  }

  userRetriesUsed(task: string): number {
    return this.db.query<{ used: number }, [string]>("SELECT user_retries AS used FROM subtask_task_counter WHERE task = ?")
      .get(task)?.used ?? 0;
  }

  /** Spend one of the task's user retries. Never refunded. */
  spendUserRetry(task: string, limit: number): void {
    const { changes } = this.db.query(`
      INSERT INTO subtask_task_counter VALUES (?, 1)
      ON CONFLICT(task) DO UPDATE SET user_retries = user_retries + 1 WHERE user_retries < ?
    `).run(task, limit);
    if (changes !== 1) throw new Error("task user retry limit reached");
  }

  emit(effect: Effect): void {
    this.db.query("INSERT INTO subtask_effect (body) VALUES (?)").run(JSON.stringify(effect));
  }

  effects(limit = 100, after = 0): Array<{ id: number; effect: Effect }> {
    return this.db.query<BodyRow & { id: number }, [number, number]>(
      "SELECT id, body FROM subtask_effect WHERE id > ? ORDER BY id LIMIT ?",
    ).all(after, Math.max(0, Math.min(limit, 500))).map((row) => ({ id: row.id, effect: parse<Effect>(row)! }));
  }

  finishEffect(id: number): void { this.db.query("DELETE FROM subtask_effect WHERE id = ?").run(id); }

  finishRevoke(spawnCommand: string): void {
    this.db.query(`
      DELETE FROM subtask_effect WHERE json_extract(body, '$.kind') = 'revoke'
        AND json_extract(body, '$.commandId') = ?
    `).run(spawnCommand);
  }

  /**
   * Acknowledgements that may be sent. One is held behind an earlier stop of its attempt, and a terminal one also while
   * a turn submitted for the attempt is not proven finished (§5.7).
   */
  acks(): Array<{ id: number; effect: Extract<Effect, { kind: "ack" }> }> {
    const unproven = this.db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_submission'").get()
      ? `AND NOT (json_extract(a.body, '$.ack.state') IN (${TERMINAL_ACKS}) AND EXISTS (
          SELECT 1 FROM runtime_submission s
          WHERE s.closed_at IS NULL AND s.attempt = json_extract(a.body, '$.ack.attempt')
        ))` : "";
    return this.db.query<BodyRow & { id: number }, []>(`
      SELECT a.id, a.body FROM subtask_effect a
      WHERE json_extract(a.body, '$.kind') = 'ack' AND NOT EXISTS (
        SELECT 1 FROM subtask_effect e
        WHERE e.id < a.id AND json_extract(e.body, '$.kind') = 'cancel_limit'
          AND json_extract(e.body, '$.id.attempt') = json_extract(a.body, '$.ack.attempt')
      ) ${unproven}
      ORDER BY a.id LIMIT 100
    `).all().map(row => ({ id: row.id, effect: parse<Extract<Effect, { kind: "ack" }>>(row)! }));
  }

  /** The cancel of a paused attempt is recorded and its stop is not complete. */
  stopRequested(attempt: string): boolean {
    return !!this.db.query(`SELECT 1 FROM subtask_effect
      WHERE json_extract(body, '$.kind') = 'cancel_limit' AND json_extract(body, '$.id.attempt') = ? LIMIT 1`).get(attempt);
  }

  /** The same for any attempt whose child is `thread`. */
  stopRequestedFor(thread: string): boolean {
    return !!this.db.query(`SELECT 1 FROM subtask_effect
      WHERE json_extract(body, '$.kind') = 'cancel_limit' AND json_extract(body, '$.childThread') = ? LIMIT 1`).get(thread);
  }

  finishStop(attempt: string): void {
    this.db.query(`DELETE FROM subtask_effect
      WHERE json_extract(body, '$.kind') = 'cancel_limit' AND json_extract(body, '$.id.attempt') = ?`).run(attempt);
  }

  /** Turns submitted for the attempt that nothing has closed, also after the child thread or target row is gone. */
  openSubmissions(attempt: string) {
    return new Submissions(this.db).open({ attempt });
  }

  sealAck(id: number, effect: Extract<Effect, { kind: "ack" }>): void {
    this.db.query("UPDATE subtask_effect SET body = ? WHERE id = ?").run(JSON.stringify(effect), id);
  }

  finishAck(command: string): void {
    this.db.query("DELETE FROM subtask_effect WHERE json_extract(body, '$.wire.id') = ?").run(command);
  }

  dropRevokedParentEffects(attempt: string): void {
    this.db.query(`
      DELETE FROM subtask_effect WHERE (
        json_extract(body, '$.kind') IN ('revoke', 'cancel') AND json_extract(body, '$.id.attempt') = ?1
      ) OR (json_extract(body, '$.kind') = 'card' AND json_extract(body, '$.card.attempt') = ?1
      ) OR (json_extract(body, '$.kind') = 'spawn' AND json_extract(body, '$.spawn.attempt') = ?1)
    `).run(attempt);
  }

  /** Nothing more is sent to a given-up attempt: its queued cancels and peer messages are dropped, undelivered. */
  dropAbandonedEffects(attempt: string): void {
    this.db.query(`
      DELETE FROM subtask_effect WHERE (
        json_extract(body, '$.kind') = 'cancel' AND json_extract(body, '$.id.attempt') = ?1
      ) OR (json_extract(body, '$.kind') = 'peer_message' AND json_extract(body, '$.to.attempt') = ?1)
    `).run(attempt);
  }

  dropSends(attempt: string): void {
    this.db.query(`
      DELETE FROM subtask_effect
      WHERE json_extract(body, '$.kind') = 'send' AND json_extract(body, '$.id.attempt') = ?
    `).run(attempt);
  }

  policy(source: string): StoredTaskPolicyRule | null {
    // The provisional branch stored the revision with each rule. Keep those rules on upgrade.
    return parse<StoredTaskPolicy>(this.db.query<BodyRow, [string]>(
      "SELECT body FROM subtask_policy WHERE source = ?",
    ).get(source))?.rule ?? null;
  }

  policyRevision(): number {
    return this.db.query<{ revision: number }, []>("SELECT revision FROM subtask_policy_state").get()!.revision;
  }

  policyCaps(): { account_cap: PermissionMode | null; local_cap: PermissionMode | null } {
    return this.db.query<{ account_cap: PermissionMode | null; local_cap: PermissionMode | null }, []>(
      "SELECT account_cap, local_cap FROM subtask_policy_caps WHERE slot = 1",
    ).get()!;
  }

  setAccountPolicyCap(mode: PermissionMode): void {
    this.db.query("UPDATE subtask_policy_caps SET account_cap = ? WHERE slot = 1").run(mode);
  }

  syncLocalPolicyCap(mode: PermissionMode | null): void {
    this.db.transaction(() => {
      if (this.policyCaps().local_cap === mode) return;
      const revision = this.policyRevision() + 1;
      if (!Number.isSafeInteger(revision)) throw new Error("task policy revision exhausted");
      this.db.query("UPDATE subtask_policy_caps SET local_cap = ? WHERE slot = 1").run(mode);
      this.db.query("UPDATE subtask_policy_state SET revision = ?").run(revision);
    })();
  }

  setPolicy(source: string, policy: StoredTaskPolicy): void {
    this.db.query(`INSERT INTO subtask_policy VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET body = excluded.body`)
      .run(source, JSON.stringify(policy));
    this.db.query("UPDATE subtask_policy_state SET revision = ?").run(policy.revision);
  }

  incomingThread(): string | null {
    return this.db.query<{ inbox: string | null }, []>("SELECT inbox FROM subtask_policy_state").get()!.inbox;
  }

  setIncomingThread(thread: string): void {
    this.db.query("UPDATE subtask_policy_state SET inbox = ?").run(thread);
  }

  emitCard(card: IncomingTaskRequest): void {
    this.db.query("INSERT INTO subtask_card_record (body) VALUES (?)").run(JSON.stringify(card));
  }

  nextCard(): { id: number; card: IncomingTaskRequest } | null {
    const row = this.db.query<BodyRow & { id: number }, []>(
      "SELECT id, body FROM subtask_card_record ORDER BY id LIMIT 1",
    ).get();
    return row && { id: row.id, card: parse<IncomingTaskRequest>(row)! };
  }

  finishCard(id: number): void {
    this.db.query("DELETE FROM subtask_card_record WHERE id = ?").run(id);
  }

  policySources(): string[] {
    return this.db.query<{ source: string }, []>("SELECT source FROM subtask_policy ORDER BY source").all().map(row => row.source);
  }

  command(sender: string, id: string): { digest: string; result: CommandResultBody } | null {
    const row = this.db.query<BodyRow & { digest: string }, [string, string]>(
      "SELECT digest, body FROM subtask_command WHERE sender = ? AND command = ?",
    ).get(sender, id);
    return row && { digest: row.digest, result: parse<CommandResultBody>(row)! };
  }

  putCommand(sender: string, id: string, digest: string, result: CommandResultBody): void {
    this.db.query("INSERT INTO subtask_command VALUES (?, ?, ?, ?, ?)")
      .run(sender, id, digest, JSON.stringify(result), result.at);
  }

  pruneCommands(before: number): void { this.db.query("DELETE FROM subtask_command WHERE at < ?").run(before); }

  onPeerMessage(listener: (message: PeerMessage) => void): () => void {
    this.peerListeners.add(listener);
    return () => this.peerListeners.delete(listener);
  }

  insertPeerMessage(message: PeerMessage): void {
    this.db.query(`
      INSERT INTO subtask_peer_messages
        (id, parent_thread, from_task, from_attempt, to_task, to_attempt, body, body_bytes, created_at, delivered_at, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id, message.parentThread, message.fromTask, message.fromAttempt,
      message.toTask, message.toAttempt, message.body, message.bodyBytes,
      message.createdAt, message.deliveredAt, message.readAt,
    );
    if (this.peerListeners.size) {
      const id = message.id;
      queueMicrotask(() => {
        // Re-read after commit so rolled-back transactions never trigger listeners.
        const persisted = this.peerMessage(id);
        if (!persisted) return;
        for (const listener of this.peerListeners) listener(persisted);
      });
    }
  }

  peerMessage(id: string): PeerMessage | null {
    const row = this.db.query<PeerMessageRow, [string]>(
      "SELECT * FROM subtask_peer_messages WHERE id = ?",
    ).get(id);
    return row ? toPeerMessage(row) : null;
  }

  peerInbox(
    toTask: string,
    toAttempt: string,
    options: { unreadOnly?: boolean; undeliveredOnly?: boolean; limit?: number } = {},
  ): PeerMessage[] {
    const limit = Math.max(1, Math.min(options.limit ?? 64, 256));
    const filter = options.undeliveredOnly
      ? "AND delivered_at IS NULL"
      : options.unreadOnly
        ? "AND read_at IS NULL AND delivered_at IS NULL"
        : "";
    return this.db.query<PeerMessageRow, [string, string, number]>(`
      SELECT * FROM subtask_peer_messages
      WHERE to_task = ? AND to_attempt = ? ${filter}
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?
    `).all(toTask, toAttempt, limit).map(toPeerMessage);
  }

  peerMessagesForParent(parentThread: string, limit = 128): PeerMessage[] {
    return this.db.query<PeerMessageRow, [string, number]>(`
      SELECT * FROM subtask_peer_messages
      WHERE parent_thread = ?
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?
    `).all(parentThread, Math.max(1, Math.min(limit, 512))).map(toPeerMessage);
  }

  markPeerMessagesDelivered(
    toTask: string,
    toAttempt: string,
    ids: readonly string[],
    at: number,
    markRead = true,
  ): number {
    if (!ids.length) return 0;
    const stmt = markRead
      ? this.db.query(`
          UPDATE subtask_peer_messages
          SET delivered_at = COALESCE(delivered_at, ?), read_at = COALESCE(read_at, ?)
          WHERE id = ? AND to_task = ? AND to_attempt = ?
        `)
      : this.db.query(
          "UPDATE subtask_peer_messages SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND to_task = ? AND to_attempt = ?",
        );
    let updated = 0;
    for (const id of ids) {
      updated += (markRead ? stmt.run(at, at, id, toTask, toAttempt) : stmt.run(at, id, toTask, toAttempt)).changes;
    }
    return updated;
  }

  unmarkPeerMessagesDelivered(toTask: string, toAttempt: string, ids: readonly string[]): number {
    if (!ids.length) return 0;
    const stmt = this.db.query(`
      UPDATE subtask_peer_messages
      SET delivered_at = NULL, read_at = NULL
      WHERE id = ? AND to_task = ? AND to_attempt = ?
    `);
    let updated = 0;
    for (const id of ids) updated += stmt.run(id, toTask, toAttempt).changes;
    return updated;
  }

  markPeerMessagesRead(toTask: string, toAttempt: string, ids: readonly string[], at: number): number {
    if (!ids.length) return 0;
    const stmt = this.db.query(`
      UPDATE subtask_peer_messages
      SET delivered_at = COALESCE(delivered_at, ?), read_at = COALESCE(read_at, ?)
      WHERE id = ? AND to_task = ? AND to_attempt = ?
    `);
    let updated = 0;
    for (const id of ids) updated += stmt.run(at, at, id, toTask, toAttempt).changes;
    return updated;
  }

  countPeerMessagesFrom(fromTask: string, fromAttempt: string, toTask?: string): number {
    if (toTask !== undefined) {
      return this.db.query<{ count: number }, [string, string, string]>(
        "SELECT COUNT(*) AS count FROM subtask_peer_messages WHERE from_task = ? AND from_attempt = ? AND to_task = ?",
      ).get(fromTask, fromAttempt, toTask)!.count;
    }
    return this.db.query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM subtask_peer_messages WHERE from_task = ? AND from_attempt = ?",
    ).get(fromTask, fromAttempt)!.count;
  }

  countPeerInboxUnread(toTask: string, toAttempt: string): number {
    return this.db.query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM subtask_peer_messages WHERE to_task = ? AND to_attempt = ? AND read_at IS NULL AND delivered_at IS NULL",
    ).get(toTask, toAttempt)!.count;
  }
}
