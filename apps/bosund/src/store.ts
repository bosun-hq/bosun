import type { CheckoutBinding, CheckoutProgress } from "./prs/checkout.ts";
import type { PreviewScope } from "./github-preview/service.ts";
import type { HandoffWorkspace, HandoffWorkspaceMatch } from "./handoff-workspace.ts";
import type { PermissionMode, PermissionResult } from "@bosun/protocol";
import type { SessionBillingBinding } from "./billing/dispatch.ts";
import type { SessionFailure } from "./adapters/types.ts";
// bosund state on top of the event log (one SQLite file, state.db).
//
// - The event log keeps every sealed record envelope, keyed by (thread, epoch, seq). It is the authority:
//   a record is durable here before it is offered to the relay.
// - `items` is a plaintext projection of the latest version of every item, written in the same
//   transaction. bosund needs it for the queue, pending approvals after a restart and run recovery.
//   It never leaves the machine (the runtime's own transcripts sit on the same disk).
// - `thread_state` holds per-thread runtime config, the native session id and the relay uplink head (and why
//   the uplink of that one thread is paused, e.g. `record_too_large`).
// - `command_ledger` is the application dedupe ledger (#113): keyed by authenticated sender and command id,
//   with the digest of the command body, the disposition and the sealed result (reply outbox). Only
//   authenticated commands get an entry. Entries live 7 days (protocol §5.1).
import type { CommandEnvelope, CommandResultBody, PrCheckoutRefusalDetail, RecordBody, RecordEnvelope, ResultReason } from "@bosun/protocol";
import { parseRecordEnvelope } from "@bosun/protocol";
import type { RunSettings, SettingSelection } from "./thread-settings.ts";
import type { LimitRuntimeState } from "./thread-limit.ts";
import type { SealedFrame } from "./files/results.ts";
import type { TaskReference } from "./refs/task-references.ts";
import type { PreparedContinuation } from "./native-history/continuation.ts";
import type { ScratchPin } from "./scratch/files.ts";
import { ProfileStore } from "./profiles.ts";
import { profilesEnforced } from "./profile-enforcement.ts";
import { threadForkEnabled } from "./thread-fork-switch.ts";
import type { ProfileId } from "@bosun/protocol";
import { ownedTransaction } from "./local-fences.ts";
import { ITEMS_SCHEMA, LIMIT_RUNTIME_SCHEMA, Submissions } from "./submissions.ts";
import { PREPARED_THREAD_SCHEMA_VERSION, SCRATCH_REMOVAL_SCHEMA_VERSION, SCRATCH_THREAD_SCHEMA_VERSION, syncSchemaVersion, type SqliteEventLog } from "./eventlog.ts";

export type ScratchRemoval = {
  phase: "prepared" | "detached";
  nonce: string;
  token: string;
  pin: ScratchPin;
  expiresAt: number;
  request: CommandEnvelope;
} | { phase: "removed" };

export interface ThreadInfo {
  thread: string;
  runtime: string;
  project: string | null;
  cwd: string;
  model: string | null;
  mode: string;
  nativeThread: string | null;
  createdAt: number;
  scratch?: { token: string; creationRuntime: string; pin?: ScratchPin };
}

export interface WriterPosition {
  epoch: number;
  seq: number;
  hash: string;
}

export interface NativeSession {
  native: string;
  billing?: SessionBillingBinding;
  /** This newly reserved session has never dispatched a model request. */
  billingPending?: true;
  account: string | null;
  state: string | null;
  model: string | null;
  position: WriterPosition | null;
  turns: number;
  initialized: boolean;
  handoffUncertain?: boolean;
  nearLimit?: boolean;
  lastSuccessAt?: number;
  /** Timestamp (ms) of the latest provider-side turn activity, used for local prompt-cache TTL diagnostics. */
  lastActiveAt?: number;
  rejected?: { model: string; item: string };
}

export interface RuntimeHandoff {
  epoch: number;
  source: HandoffWorkspace;
  imported?: true;
  /** Native injection may have reached this session. Never repeat it without definitive evidence. */
  attempted?: string;
  /** What to commit when a fork seed's receipt, proven later, also settles this switch. */
  seedReceipt?: { position: WriterPosition; workspace: HandoffWorkspaceMatch };
}

export interface SessionReplacement {
  generation: string;
  billing?: SessionBillingBinding;
  runtime: string;
  reason: SessionFailure | "user_requested";
  settings?: RunSettings;
  account?: string | null;
  native?: string;
  state?: string | null;
  turn?: { item: string; run: string; attempted: boolean };
  manual?: { sender: string; id: string };
}

export type PreparedThread = Omit<ThreadInfo, "nativeThread"> & {
  nonce: string;
  rejected?: ResultReason;
  /** The signed execution profile of a profile runtime's creation (§5.3); absent on preparations made without one. */
  profile?: ProfileId;
  creation?: { selection: SettingSelection; settings: RunSettings };
  continuation?: PreparedContinuation;
  /** A thread fork's sealed prepared state (`PreparedFork`). */
  fork?: { sealed: string };
  /** The thread attaches this worktree: the id as sent, and the creation intent a replay must repeat (§5.11). */
  attach?: { worktree: string; request: string };
};

export interface Uplink {
  epoch: number;
  seq: number;
  diverged: boolean;
  /** Set when the uplink of this thread is paused (e.g. `record_too_large`); other threads continue. */
  blocked: string | null;
}

export interface LedgerEntry {
  sender: string;
  id: string;
  digest: string;
  outcome: string;
  resultId: string | null;
  result: string | null;
  resultQueued: boolean;
}

export type CommandDisposition = Omit<CommandResultBody, "op" | "replyTo" | "at"> & {
  detail?: PrCheckoutRefusalDetail;
  blob?: { format: string; count: number; bytes: number; sha256: string };
  file?: { truncated: boolean };
  reference?: Record<string, unknown>;
  pr?: object;
  permissions?: PermissionResult;
};

export type ReadScope =
  | PreviewScope
  | { kind: "pr_checkout"; thread: string; repo: string; binding: CheckoutBinding }
  | { kind: "file" | "pr"; thread: string; epoch: number; root: string }
  /** A `task_handoff_preview` reply: the parent thread and the paused child thread, at the child's writer (§5.5.1). */
  | { kind: "handoff"; thread: string; child: string; writer: string }
  | { kind: "ref"; thread: string; epoch: number; ref: string };
export type PrivateReply = { scope: ReadScope; frames: readonly SealedFrame[]; expiresAt: number };
type TaskReferenceHandoff = { taskReferences?: { attempt: string; entries: readonly TaskReference[] } };
export type CommandProgress =
  | ({ kind: "final"; result: CommandDisposition } & TaskReferenceHandoff)
  | { kind: "thread_create" }
  | { kind: "scratch_remove" }
  | { kind: "thread_delete" }
  | { kind: "file_read" }
  | { kind: "pr_read" }
  | { kind: "github_preview" }
  | { kind: "pr_merge" }
  | CheckoutProgress
  | { kind: "mcp_oauth" }
  | ({ kind: "handoff"; accepted: CommandDisposition; seed?: RecordBody; restart?: string; limit?: { pauseId: string; run: string } } & TaskReferenceHandoff);

export interface PendingCommand {
  digest: string;
  thread: string;
  progress: CommandProgress;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_state (
  thread        TEXT PRIMARY KEY,
  runtime       TEXT NOT NULL,
  project       TEXT NOT NULL DEFAULT '',
  cwd           TEXT NOT NULL,
  scratch       TEXT,
  model         TEXT,
  mode          TEXT NOT NULL,
  native_thread TEXT,
  uplink_epoch  INTEGER NOT NULL DEFAULT 0,
  uplink_seq    INTEGER NOT NULL DEFAULT 0,
  diverged      INTEGER NOT NULL DEFAULT 0,
  uplink_blocked TEXT,
  created_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS thread_prepare (
  thread TEXT PRIMARY KEY,
  intent TEXT NOT NULL
) STRICT;

-- The normalized signed intent of a fork, for the destination's life (replay). Older releases ignore it.
CREATE TABLE IF NOT EXISTS thread_fork_intent (
  thread TEXT PRIMARY KEY,
  intent TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS scratch_removal (
  thread TEXT PRIMARY KEY,
  intent TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS thread_creation_modes (
  thread TEXT PRIMARY KEY,
  mode TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS thread_import_continuation (
  thread TEXT PRIMARY KEY,
  intent TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS native_sessions (
  thread TEXT NOT NULL,
  runtime TEXT NOT NULL,
  binding TEXT NOT NULL,
  PRIMARY KEY (thread, runtime)
) STRICT;
CREATE TABLE IF NOT EXISTS session_replacement (
  thread TEXT PRIMARY KEY,
  intent TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS runtime_handoff (
  thread TEXT PRIMARY KEY,
  handoff TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS thread_settings (
  thread TEXT PRIMARY KEY,
  creation TEXT NOT NULL,
  settings TEXT NOT NULL
) STRICT;

${LIMIT_RUNTIME_SCHEMA}

${ITEMS_SCHEMA}
CREATE INDEX IF NOT EXISTS items_kind_status ON items (thread, kind, status);

CREATE INDEX IF NOT EXISTS items_run ON items (thread, run, kind, status);

CREATE TABLE IF NOT EXISTS progress_aliases (
  thread TEXT NOT NULL,
  alias  TEXT NOT NULL,
  item   TEXT NOT NULL,
  role   TEXT NOT NULL,
  PRIMARY KEY (thread, alias),
  UNIQUE (thread, item, role)
) STRICT;

CREATE TABLE IF NOT EXISTS command_ledger (
  sender        TEXT NOT NULL,
  id            TEXT NOT NULL,
  digest        TEXT NOT NULL,
  outcome       TEXT NOT NULL,
  result_id     TEXT,
  result        TEXT,
  result_queued INTEGER NOT NULL DEFAULT 0,
  processed_at  INTEGER NOT NULL,
  thread        TEXT,
  PRIMARY KEY (sender, id)
) STRICT;
CREATE INDEX IF NOT EXISTS command_ledger_result ON command_ledger (result_id);
CREATE TABLE IF NOT EXISTS command_progress (
  sender TEXT NOT NULL,
  id TEXT NOT NULL,
  digest TEXT NOT NULL,
  thread TEXT NOT NULL,
  progress TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (sender, id)
) STRICT;
CREATE INDEX IF NOT EXISTS command_progress_thread ON command_progress (thread);
CREATE TABLE IF NOT EXISTS command_payloads (
  sender TEXT NOT NULL,
  request TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (sender, request)
) STRICT;
CREATE TABLE IF NOT EXISTS command_frames (
  sender TEXT NOT NULL,
  request TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  queued INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sender, request, seq)
) STRICT;
`;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ForkSeedRow {
  /** `{ note, excerpt?, digest? }`, sealed to this machine. */
  sealed: string;
  state: "pending" | "attempted" | "uncertain";
  /** The submission that carried the seed; every field below is empty while `pending`. */
  attempt: string | null;
  item: string | null;
  run: string | null;
  /** The native session of that submission, once the runtime named it. */
  session: string | null;
  /** The submission also carried a runtime switch's handoff context. */
  combined: boolean;
}

export class DaemonStore {
  /** Profile state; present only while this writer enforces native execution profiles. */
  readonly profiles: ProfileStore | undefined;

  constructor(readonly log: SqliteEventLog) {
    this.log.db.run(SCHEMA);
    if (!this.log.db.query<{ name: string }, []>("PRAGMA table_info(command_ledger)").all().some(col => col.name === "thread")) {
      this.log.db.run("ALTER TABLE command_ledger ADD COLUMN thread TEXT");
    }

    // Pre-release dev databases: add columns that newer code needs.
    const cols = new Set(this.log.db.query<{ name: string }, []>("PRAGMA table_info(thread_state)").all().map((c) => c.name));
    if (!cols.has("project")) this.log.db.run("ALTER TABLE thread_state ADD COLUMN project TEXT NOT NULL DEFAULT ''");
    if (!cols.has("scratch")) this.log.db.run("ALTER TABLE thread_state ADD COLUMN scratch TEXT");
    if (!cols.has("uplink_blocked")) this.log.db.run("ALTER TABLE thread_state ADD COLUMN uplink_blocked TEXT");
    // Protect preparations saved by pre-release grant-first builds as well.
    if (this.log.db.query("SELECT 1 FROM thread_prepare LIMIT 1").get()) {
      this.durable(() => this.fencePreparations());
    }
    // An older release that deleted a fork left its intent behind. It must never answer for that id again.
    this.log.db.run(`DELETE FROM thread_fork_intent
      WHERE thread NOT IN (SELECT thread FROM thread_state) AND thread NOT IN (SELECT thread FROM thread_prepare)`);
    this.profiles = profilesEnforced() ? new ProfileStore(this.log.db, Date.now) : undefined;
  }

  /**
   * Run `fn` in one IMMEDIATE transaction (nested appends become savepoints). The outermost call owns the commit: it
   * syncs the local fence names and version immediately before commit (local-fences.ts).
   */
  atomic<T>(fn: () => T): T {
    return ownedTransaction(this.log.db, fn);
  }

  /** Sync the WAL before any relay operation that depends on this transaction. */
  durable<T>(fn: () => T): T {
    const db = this.log.db;
    // Inside a transaction the outermost owner's commit decides durability; SQLite refuses to change it here.
    if (db.inTransaction) return this.atomic(fn);
    const previous = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous;
    const fullfsync = db.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get()!.fullfsync;
    db.run("PRAGMA synchronous = FULL");
    try {
      db.run("PRAGMA fullfsync = ON"); // F_FULLFSYNC on macOS, where ordinary fsync may leave a volatile write.
      return this.atomic(fn);
    } finally {
      db.run(`PRAGMA fullfsync = ${fullfsync}`);
      db.run(`PRAGMA synchronous = ${previous}`);
    }
  }

  // ── threads ────────────────────────────────────────────────────────────────

  deletionFenced(thread: string): boolean {
    return !!this.log.db.query("SELECT 1 FROM thread_delete_fence WHERE thread = ?").get(thread);
  }

  deletionBusy(thread: string, historical = false): boolean {
    const db = this.log.db;
    // Deletion settles a fork's unprovable seed, so neither that attempt's message nor its session marks hold it back.
    const seed = this.forkSeed(thread);
    const uncertainSeed = seed?.state === "uncertain";
    const projected = !historical && db.query(`
      SELECT 1 FROM items WHERE thread = ? AND item IS NOT ? AND (
        (kind IN ('run', 'user_message', 'approval_request', 'question', 'plan_review', 'secret_request')
          AND status IN ('pending', 'running', 'waiting')) OR
        (kind = 'user_message' AND json_extract(body, '$.data.dispatch.state') IN ('dispatching', 'unknown'))
      ) LIMIT 1
    `).get(thread, uncertainSeed ? seed.item : null);
    const scratch = this.scratchRemoval(thread);
    // A submitted turn that is not proven finished: purging its thread would drop the proof it waits for (§5.7).
    return !!(projected || this.submissions.open({ thread }).length || scratch && scratch.phase !== "removed" ||
      this.preparedThread(thread) || !uncertainSeed && this.runtimeHandoff(thread) || this.sessionReplacement(thread) ||
      !uncertainSeed && db.query("SELECT 1 FROM native_sessions WHERE thread = ? AND json_extract(binding, '$.handoffUncertain') = 1 LIMIT 1").get(thread) ||
      db.query("SELECT 1 FROM command_progress WHERE thread = ? AND json_extract(progress, '$.kind') IN ('handoff','pr_checkout','scratch_remove') LIMIT 1").get(thread));
  }

  createThread(info: Omit<ThreadInfo, "nativeThread" | "createdAt">, now: number): void {
    this.log.db
      .query("INSERT INTO thread_state (thread, runtime, project, cwd, model, mode, created_at, scratch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(info.thread, info.runtime, info.project ?? "", info.cwd, info.model, info.mode, now,
        info.scratch ? JSON.stringify(info.scratch) : null);
  }

  scratchAllocations(): number {
    return this.log.db.query<{ count: number }, []>(`SELECT (
      (SELECT COUNT(*) FROM thread_state t WHERE scratch IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM scratch_removal s WHERE s.thread = t.thread AND json_extract(s.intent, '$.phase') = 'removed')) +
      (SELECT COUNT(*) FROM thread_prepare WHERE json_type(intent, '$.scratch') = 'object')
    ) AS count`).get()!.count;
  }

  scratchThreads(): ThreadInfo[] {
    return this.log.db.query<Row, []>(`SELECT t.* FROM thread_state t WHERE scratch IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM scratch_removal s WHERE s.thread = t.thread AND json_extract(s.intent, '$.phase') = 'removed')
      ORDER BY created_at, thread LIMIT 64`).all().map(toInfo);
  }

  scratchRemoval(thread: string): ScratchRemoval | undefined {
    const row = this.log.db.query<{ intent: string }, [string]>(
      "SELECT intent FROM scratch_removal WHERE thread = ?").get(thread);
    return row ? JSON.parse(row.intent) as ScratchRemoval : undefined;
  }

  setScratchRemoval(thread: string, intent: ScratchRemoval | undefined): void {
    if (intent) {
      this.log.db.query(`INSERT INTO scratch_removal VALUES (?, ?)
        ON CONFLICT (thread) DO UPDATE SET intent = excluded.intent`).run(thread, JSON.stringify(intent));
      syncSchemaVersion(this.log.db, SCRATCH_REMOVAL_SCHEMA_VERSION);
    } else {
      this.log.db.query("DELETE FROM scratch_removal WHERE thread = ?").run(thread);
    }
  }

  scratchQueued(thread: string): boolean {
    return this.log.db.query(`SELECT 1 FROM items WHERE thread = ? AND kind IN ('user_message', 'run')
      AND status IN ('pending', 'running', 'waiting') LIMIT 1`).get(thread) !== null;
  }

  isScratchThread(thread: string): boolean {
    return this.log.db.query("SELECT 1 FROM thread_state WHERE thread = ? AND scratch IS NOT NULL").get(thread) !== null;
  }

  creationPermissionMode(info: ThreadInfo): string {
    return this.log.db.query<{ mode: string }, [string]>("SELECT mode FROM thread_creation_modes WHERE thread = ?")
      .get(info.thread)?.mode ?? info.mode;
  }

  setPermissionMode(thread: string, mode: PermissionMode): void {
    this.log.db.query("INSERT OR IGNORE INTO thread_creation_modes SELECT thread, mode FROM thread_state WHERE thread = ?").run(thread);
    this.log.db.query("UPDATE thread_state SET mode = ? WHERE thread = ?").run(mode, thread);
  }

  initializeThreadSettings(thread: string, creation: SettingSelection, settings: RunSettings): void {
    this.log.db.query("INSERT INTO thread_settings VALUES (?, ?, ?)").run(thread, JSON.stringify(creation), JSON.stringify(settings));
  }

  threadSettings(thread: string): { creation: SettingSelection; settings: RunSettings } | null {
    const row = this.log.db.query<{ creation: string; settings: string }, [string]>(
      "SELECT creation, settings FROM thread_settings WHERE thread = ?",
    ).get(thread);
    return row ? { creation: JSON.parse(row.creation), settings: JSON.parse(row.settings) } : null;
  }

  importContinuation(thread: string): string | undefined {
    return this.log.db.query<{ intent: string }, [string]>("SELECT intent FROM thread_import_continuation WHERE thread = ?")
      .get(thread)?.intent;
  }

  saveImportContinuation(thread: string, sealedIntent: string): void {
    this.log.db.query("INSERT INTO thread_import_continuation VALUES (?, ?)").run(thread, sealedIntent);
  }

  updateImportContinuation(thread: string, sealedIntent: string): void {
    const { changes } = this.log.db.query("UPDATE thread_import_continuation SET intent = ? WHERE thread = ?")
      .run(sealedIntent, thread);
    if (changes !== 1) throw new Error("Missing import continuation intent");
  }

  updateThreadSettings(thread: string, legacyCreation: SettingSelection, settings: RunSettings): void {
    this.log.db.query(`INSERT INTO thread_settings VALUES (?, ?, ?)
      ON CONFLICT (thread) DO UPDATE SET settings = excluded.settings`)
      .run(thread, JSON.stringify(legacyCreation), JSON.stringify(settings));
  }

  latestRun(thread: string): string | null {
    return this.log.db.query<{ item: string }, [string]>(
      "SELECT item FROM items WHERE thread = ? AND kind = 'run' ORDER BY epoch DESC, seq DESC LIMIT 1",
    ).get(thread)?.item ?? null;
  }

  prepareThread(info: PreparedThread): void {
    this.log.db.query("INSERT INTO thread_prepare VALUES (?, ?)").run(info.thread, JSON.stringify(info));
    // The old command recovery would consume a pending thread_create as an uncertain handoff.
    this.fencePreparations();
  }

  private fencePreparations(): void {
    // A writer without scratch support could reopen a pinned directory as an ordinary cwd.
    const version = this.log.db.query("SELECT 1 FROM scratch_removal LIMIT 1").get()
      ? SCRATCH_REMOVAL_SCHEMA_VERSION
      : this.scratchAllocations() ? SCRATCH_THREAD_SCHEMA_VERSION : PREPARED_THREAD_SCHEMA_VERSION;
    syncSchemaVersion(this.log.db, version);
  }

  preparedThread(thread: string): PreparedThread | null {
    const row = this.log.db.query<{ intent: string }, [string]>("SELECT intent FROM thread_prepare WHERE thread = ?").get(thread);
    return row ? JSON.parse(row.intent) as PreparedThread : null;
  }

  preparedThreads(): PreparedThread[] {
    return this.log.db.query<{ intent: string }, []>("SELECT intent FROM thread_prepare").all()
      .map(row => JSON.parse(row.intent) as PreparedThread);
  }

  clearThreadPrepare(thread: string): void {
    this.log.db.query("DELETE FROM thread_prepare WHERE thread = ?").run(thread);
    if (!this.scratchAllocations() && !this.log.db.query("SELECT 1 FROM thread_prepare LIMIT 1").get() &&
        !this.log.db.query("SELECT 1 FROM scratch_removal LIMIT 1").get()) {
      syncSchemaVersion(this.log.db);
    }
  }

  rejectThreadPrepare(info: PreparedThread, rejected: ResultReason): void {
    this.updateThreadPrepare({ ...info, rejected });
    // An abandoned preparation never becomes a thread, so its exception goes with it.
    if (this.profiles?.preparedException(info.thread)) this.profiles.dropException(info.thread);
  }

  updateThreadPrepare(info: PreparedThread): void {
    this.log.db.query("UPDATE thread_prepare SET intent = ? WHERE thread = ?")
      .run(JSON.stringify(info), info.thread);
  }

  thread(thread: string): ThreadInfo | null {
    const row = this.log.db
      .query<Row, [string]>("SELECT * FROM thread_state WHERE thread = ?")
      .get(thread);
    return row ? toInfo(row) : null;
  }

  threads(): ThreadInfo[] {
    return this.log.db.query<Row, []>("SELECT * FROM thread_state ORDER BY created_at, thread").all().map(toInfo);
  }

  isImportedThread(thread: string): boolean {
    const header = this.item(thread, "itm_thread");
    return header?.kind === "thread" && Object.hasOwn(header.data, "importedFrom");
  }

  isNativeImportedThread(thread: string): boolean {
    const provenance = this.item(thread, "itm_thread")?.data.importedFrom as { source?: unknown } | undefined;
    return provenance?.source === "claude" || provenance?.source === "codex";
  }

  isNativeChildThread(thread: string): boolean {
    const header = this.item(thread, "itm_thread");
    const parent = header?.data.parent as { thread?: unknown; task?: unknown; attempt?: unknown } | undefined;
    return header?.kind === "thread" && header.native?.provider === "codex" && typeof header.native.thread === "string" &&
      header.data.runtime === "codex" && header.data.mode === "read_only" &&
      typeof parent?.thread === "string" && parent.task === undefined && parent.attempt === undefined &&
      header.data.importedFrom === undefined;
  }

  nativeSession(thread: string, runtime: string): NativeSession | null {
    const row = this.log.db.query<{ binding: string }, [string, string]>(
      "SELECT binding FROM native_sessions WHERE thread = ? AND runtime = ?",
    ).get(thread, runtime);
    return row ? JSON.parse(row.binding) as NativeSession : null;
  }

  setNativeSession(thread: string, runtime: string, binding: NativeSession): void {
    this.log.db.query("INSERT INTO native_sessions VALUES (?, ?, ?) ON CONFLICT(thread, runtime) DO UPDATE SET binding = excluded.binding")
      .run(thread, runtime, JSON.stringify(binding));
    this.log.db.query("UPDATE thread_state SET native_thread = ? WHERE thread = ? AND runtime = ?").run(binding.native, thread, runtime);
  }

  comparableSessionHealthy(thread: string, runtime: string, account: string, model: string, since: number): boolean {
    return !!this.log.db.query(
      `SELECT 1 FROM native_sessions WHERE thread <> ? AND runtime = ?
         AND json_extract(binding, '$.account') = ? AND json_extract(binding, '$.model') = ?
         AND json_extract(binding, '$.lastSuccessAt') >= ? LIMIT 1`,
    ).get(thread, runtime, account, model, since);
  }

  runtimeHandoff(thread: string): RuntimeHandoff | null {
    const row = this.log.db.query<{ handoff: string }, [string]>("SELECT handoff FROM runtime_handoff WHERE thread = ?").get(thread);
    return row ? JSON.parse(row.handoff) as RuntimeHandoff : null;
  }

  setRuntimeHandoff(thread: string, handoff: RuntimeHandoff | null): void {
    if (handoff) {
      this.log.db.query("INSERT INTO runtime_handoff VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET handoff = excluded.handoff")
        .run(thread, JSON.stringify(handoff));
    } else {
      this.log.db.query("DELETE FROM runtime_handoff WHERE thread = ?").run(thread);
    }
  }

  sessionReplacement(thread: string): SessionReplacement | null {
    const row = this.log.db.query<{ intent: string }, [string]>("SELECT intent FROM session_replacement WHERE thread = ?").get(thread);
    return row ? JSON.parse(row.intent) as SessionReplacement : null;
  }

  setSessionReplacement(thread: string, intent: SessionReplacement | null): void {
    if (intent) {
      this.log.db.query("INSERT INTO session_replacement VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET intent = excluded.intent")
        .run(thread, JSON.stringify(intent));
    } else {
      this.log.db.query("DELETE FROM session_replacement WHERE thread = ?").run(thread);
    }
  }

  // ── thread fork ────────────────────────────────────────────────────────────

  /** The fork's unsettled first-turn excerpt. Its table exists only while this build forks threads. */
  forkSeed(thread: string): ForkSeedRow | null {
    if (!threadForkEnabled()) return null;
    const row = this.log.db.query<Omit<ForkSeedRow, "combined"> & { combined: number }, [string]>(
      "SELECT sealed, state, attempt, item, run, session, combined FROM thread_fork_seed WHERE thread = ?").get(thread);
    return row ? { ...row, combined: row.combined !== 0 } : null;
  }

  /** Write or remove the seed row. It is guarded state: only an owned transaction may call this. */
  setForkSeed(thread: string, seed: ForkSeedRow | null): void {
    if (!seed) {
      this.log.db.query("DELETE FROM thread_fork_seed WHERE thread = ?").run(thread);
      return;
    }
    this.log.db.query(`INSERT INTO thread_fork_seed (thread, sealed, state, attempt, item, run, session, combined)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread) DO UPDATE SET sealed = excluded.sealed, state = excluded.state,
      attempt = excluded.attempt, item = excluded.item, run = excluded.run, session = excluded.session, combined = excluded.combined`)
      .run(thread, seed.sealed, seed.state, seed.attempt, seed.item, seed.run, seed.session, seed.combined ? 1 : 0);
  }

  forkIntent(thread: string): string | undefined {
    return this.log.db.query<{ intent: string }, [string]>("SELECT intent FROM thread_fork_intent WHERE thread = ?")
      .get(thread)?.intent;
  }

  saveForkIntent(thread: string, intent: string): void {
    this.log.db.query("INSERT INTO thread_fork_intent VALUES (?, ?)").run(thread, intent);
  }

  /** Mark or clear one unresolved prepared fork, the state of the `thread_fork_prepared` fence. */
  setForkPrepare(thread: string, prepared: boolean): void {
    this.log.db.query(prepared
      ? "INSERT OR IGNORE INTO thread_fork_prepare (thread) VALUES (?)"
      : "DELETE FROM thread_fork_prepare WHERE thread = ?").run(thread);
  }

  setRuntimeRoute(thread: string, runtime: string, model: string | null, native: string | null): void {
    this.log.db.query("UPDATE thread_state SET runtime = ?, model = ?, native_thread = ? WHERE thread = ?")
      .run(runtime, model, native, thread);
  }

  /** Turns submitted for subtask attempts that are not proven finished. Writes need `atomic` or `durable`. */
  get submissions(): Submissions {
    return new Submissions(this.log.db);
  }

  limitRuntime(thread: string): LimitRuntimeState | null {
    const row = this.log.db.query<{ state: string }, [string]>("SELECT state FROM limit_runtime WHERE thread = ?").get(thread);
    return row ? JSON.parse(row.state) as LimitRuntimeState : null;
  }

  setLimitRuntime(thread: string, state: LimitRuntimeState | null): void {
    if (state === null) {
      this.log.db.query("DELETE FROM limit_runtime WHERE thread = ?").run(thread);
    } else {
      this.log.db.query("INSERT INTO limit_runtime VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET state = excluded.state")
        .run(thread, JSON.stringify(state));
    }
  }

  // ── records ────────────────────────────────────────────────────────────────

  /** Durable append: the sealed envelope into the event log and the body into the projection, atomically. */
  append(envelope: RecordEnvelope, body: RecordBody): void {
    const db = this.log.db;
    db.transaction(() => {
      this.log.appendRecord({
        thread: envelope.thread, epoch: envelope.epoch, seq: envelope.seq,
        payload: encoder.encode(JSON.stringify(envelope)),
      });
      db.query(
        `INSERT INTO items (thread, item, kind, status, run, epoch, seq, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (thread, item) DO UPDATE SET kind = excluded.kind, status = excluded.status, run = excluded.run,
           epoch = excluded.epoch, seq = excluded.seq, body = excluded.body`,
      ).run(envelope.thread, body.item, body.kind, body.status, body.run ?? null, envelope.epoch, envelope.seq, JSON.stringify(body));
    }).immediate();
  }

  /** The newest stored envelope of a thread (latest epoch), or null for a thread without records. */
  lastEnvelope(thread: string): RecordEnvelope | null {
    const head = this.log.head(thread);
    return head ? this.envelopeAt(thread, head.epoch, head.seq) : null;
  }

  envelopeAt(thread: string, epoch: number, seq: number): RecordEnvelope | null {
    const [rec] = this.log.readRecords(thread, { epoch, afterSeq: seq - 1, limit: 1 });
    return rec && rec.seq === seq ? decodeEnvelope(rec.payload) : null;
  }

  /** Stored envelopes after `afterSeq` in `epoch`, with the exact text to send. */
  envelopesAfter(thread: string, epoch: number, afterSeq: number, limit: number): { envelope: RecordEnvelope; text: string }[] {
    return this.log.readRecords(thread, { epoch, afterSeq, limit }).map((r) => {
      const text = decoder.decode(r.payload);
      return { envelope: parseRecordEnvelope(JSON.parse(text)), text };
    });
  }

  // ── projection ─────────────────────────────────────────────────────────────

  item(thread: string, item: string): RecordBody | null {
    const row = this.log.db
      .query<{ body: string }, [string, string]>("SELECT body FROM items WHERE thread = ? AND item = ?")
      .get(thread, item);
    return row ? (JSON.parse(row.body) as RecordBody) : null;
  }

  /** Latest durable position for an exact item in the addressed thread. */
  itemPosition(thread: string, item: string): { epoch: number; seq: number } | null {
    return this.log.db.query<{ epoch: number; seq: number }, [string, string]>(
      "SELECT epoch, seq FROM items WHERE thread = ? AND item = ?",
    ).get(thread, item);
  }

  /** The projection locates candidates. Readers verify the sealed log record at that position. */
  recordsForItem(item: string, kind: string): { thread: string; epoch: number; seq: number }[] {
    return this.log.db.query<{ thread: string; epoch: number; seq: number }, [string, string]>(
      "SELECT thread, epoch, seq FROM items WHERE item = ? AND kind = ?",
    ).all(item, kind);
  }

  /** Latest versions with the given kind (and status, if set), in log order. */
  projectedItemCount(thread: string): number {
    return this.log.db.query<{ count: number }, [string]>(
      "SELECT count(*) AS count FROM items WHERE thread = ? AND kind <> 'snapshot'",
    ).get(thread)!.count;
  }

  items(thread: string, kind: string, status?: string): RecordBody[] {
    const rows = status === undefined
      ? this.log.db.query<{ body: string }, [string, string]>(
        "SELECT body FROM items WHERE thread = ? AND kind = ? ORDER BY epoch, seq").all(thread, kind)
      : this.log.db.query<{ body: string }, [string, string, string]>(
        "SELECT body FROM items WHERE thread = ? AND kind = ? AND status = ? ORDER BY epoch, seq").all(thread, kind, status);
    return rows.map((r) => JSON.parse(r.body) as RecordBody);
  }

  runItems(thread: string, run: string, kind: string, status?: string): RecordBody[] {
    const rows = status === undefined
      ? this.log.db.query<{ body: string }, [string, string, string]>(
        "SELECT body FROM items WHERE thread = ? AND run = ? AND kind = ?").all(thread, run, kind)
      : this.log.db.query<{ body: string }, [string, string, string, string]>(
        "SELECT body FROM items WHERE thread = ? AND run = ? AND kind = ? AND status = ?").all(thread, run, kind, status);
    return rows.map(row => JSON.parse(row.body) as RecordBody);
  }

  progressAlias(thread: string, alias: string): string | undefined {
    return this.log.db.query<{ item: string }, [string, string]>(
      "SELECT item FROM progress_aliases WHERE thread = ? AND alias = ?").get(thread, alias)?.item;
  }

  progressAliasForRole(thread: string, item: string, role: string): string | undefined {
    return this.log.db.query<{ alias: string }, [string, string, string]>(
      "SELECT alias FROM progress_aliases WHERE thread = ? AND item = ? AND role = ?").get(thread, item, role)?.alias;
  }

  setProgressAlias(thread: string, alias: string, item: string, role: string): void {
    this.log.db.query("INSERT OR IGNORE INTO progress_aliases (thread, alias, item, role) VALUES (?, ?, ?, ?)")
      .run(thread, alias, item, role);
  }

  handoffItems(thread: string): { body: RecordBody; epoch: number; seq: number }[] {
    return this.log.db.query<{ body: string; epoch: number; seq: number }, [string]>(
      `SELECT body, epoch, seq FROM items WHERE thread = ? AND kind IN
        ('user_message', 'assistant_message', 'secret_request', 'approval_request', 'plan_review',
         'question', 'command', 'file_change', 'tool_call', 'plan')
        ORDER BY epoch, seq`,
    ).all(thread).map(row => ({ ...row, body: JSON.parse(row.body) as RecordBody }));
  }

  // ── relay uplink ───────────────────────────────────────────────────────────

  uplink(thread: string): Uplink {
    const row = this.log.db
      .query<{ uplink_epoch: number; uplink_seq: number; diverged: number; uplink_blocked: string | null }, [string]>(
        "SELECT uplink_epoch, uplink_seq, diverged, uplink_blocked FROM thread_state WHERE thread = ?")
      .get(thread);
    return row
      ? { epoch: row.uplink_epoch, seq: row.uplink_seq, diverged: row.diverged !== 0, blocked: row.uplink_blocked }
      : { epoch: 0, seq: 0, diverged: false, blocked: null };
  }

  /** Pause the uplink of one thread durably (cursor kept); `null` resumes it. */
  setUplinkBlocked(thread: string, reason: string | null): void {
    this.log.db.query("UPDATE thread_state SET uplink_blocked = ? WHERE thread = ?").run(reason, thread);
  }

  setUplink(thread: string, epoch: number, seq: number): void {
    this.log.db.query("UPDATE thread_state SET uplink_epoch = ?, uplink_seq = ? WHERE thread = ?").run(epoch, seq, thread);
  }

  setDiverged(thread: string, diverged: boolean): void {
    this.log.db.query("UPDATE thread_state SET diverged = ? WHERE thread = ?").run(diverged ? 1 : 0, thread);
  }

  // ── command ledger (§5.1, §5.5; #113) ──────────────────────────────────────

  ledger(sender: string, id: string): LedgerEntry | null {
    const row = this.log.db
      .query<{ digest: string; outcome: string; result_id: string | null; result: string | null; result_queued: number }, [string, string]>(
        "SELECT digest, outcome, result_id, result, result_queued FROM command_ledger WHERE sender = ? AND id = ?")
      .get(sender, id);
    return row
      ? { sender, id, digest: row.digest, outcome: row.outcome, resultId: row.result_id, result: row.result, resultQueued: row.result_queued !== 0 }
      : null;
  }

  pendingCommand(sender: string, id: string): PendingCommand | null {
    const row = this.log.db.query<{ digest: string; thread: string; progress: string }, [string, string]>(
      "SELECT digest, thread, progress FROM command_progress WHERE sender = ? AND id = ?",
    ).get(sender, id);
    return row ? { ...row, progress: JSON.parse(row.progress) as CommandProgress } : null;
  }

  pendingThreadCommands(thread: string): { sender: string; id: string; digest: string; progress: CommandProgress }[] {
    return this.log.db.query<{ sender: string; id: string; digest: string; progress: string }, [string]>(
      "SELECT sender, id, digest, progress FROM command_progress WHERE thread = ? ORDER BY started_at",
    ).all(thread).map((row) => ({ ...row, progress: JSON.parse(row.progress) as CommandProgress }));
  }

  recordProgress(sender: string, id: string, digest: string, thread: string, progress: CommandProgress, now: number): void {
    this.log.db.query(`
      INSERT INTO command_progress (sender, id, digest, thread, progress, started_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (sender, id) DO UPDATE SET progress = excluded.progress
    `).run(sender, id, digest, thread, JSON.stringify(progress), now);
  }

  /** Durable disposition and reply outbox entry, written before the mailbox item is acked. */
  recordCommand(entry: Omit<LedgerEntry, "resultQueued"> & { thread?: string }, now: number, payload?: PrivateReply): void {
    this.atomic(() => {
      const inserted = this.log.db.query("INSERT OR IGNORE INTO command_ledger (sender, id, digest, outcome, result_id, result, processed_at, thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(entry.sender, entry.id, entry.digest, entry.outcome, entry.resultId, entry.result, now, entry.thread ?? null);
      if (!inserted.changes) return;
      if (payload) {
        this.log.db.query("INSERT INTO command_payloads VALUES (?, ?, ?, ?)").run(
          entry.sender, entry.id, JSON.stringify(payload.scope), payload.expiresAt,
        );
        const frame = this.log.db.query(
          "INSERT INTO command_frames (sender, request, seq, id, text, bytes) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const [seq, { id, text }] of payload.frames.entries()) {
          frame.run(entry.sender, entry.id, seq, id, text, Buffer.byteLength(text));
        }
      }
      this.log.db.query("DELETE FROM command_progress WHERE sender = ? AND id = ?").run(entry.sender, entry.id);
    });
  }

  /** The relay queued this result (`queued`, duplicate or not): stop re-sending it. */
  markResultQueued(resultId: string): void {
    this.log.db.query("UPDATE command_ledger SET result_queued = 1 WHERE result_id = ?").run(resultId);
  }

  /** Recognize outgoing mailbox IDs for log correlation even after the relay queued them. */
  hasPrivateReplyId(id: string): boolean {
    return this.log.db.query<{ known: number }, [string, string]>(
      "SELECT 1 AS known FROM command_ledger WHERE result_id = ? UNION ALL SELECT 1 FROM command_frames WHERE id = ? LIMIT 1",
    ).get(id, id) !== null;
  }

  /** Results not yet confirmed as queued by the relay, oldest first. */
  unsentResults(): { sender: string; resultId: string; result: string }[] {
    return this.log.db
      .query<{ sender: string; result_id: string; result: string }, []>(
        "SELECT sender, result_id, result FROM command_ledger WHERE result IS NOT NULL AND result_queued = 0          AND NOT EXISTS (SELECT 1 FROM command_payloads WHERE sender = command_ledger.sender AND request = command_ledger.id) AND NOT EXISTS (SELECT 1 FROM thread_delete_fence f WHERE f.thread = command_ledger.thread)          ORDER BY processed_at")
      .all()
      .map((r) => ({ sender: r.sender, resultId: r.result_id, result: r.result }));
  }

  readScope(sender: string, id: string): ReadScope | null {
    const row = this.log.db.query<{ scope: string }, [string, string]>(
      "SELECT scope FROM command_payloads WHERE sender = ? AND request = ?",
    ).get(sender, id);
    return row ? JSON.parse(row.scope) as ReadScope : null;
  }

  resendPrivateReply(sender: string, id: string): void {
    this.atomic(() => {
      this.log.db.query("UPDATE command_ledger SET result_queued = 0 WHERE sender = ? AND id = ?").run(sender, id);
      this.log.db.query("UPDATE command_frames SET queued = 0 WHERE sender = ? AND request = ?").run(sender, id);
    });
  }

  pendingPrivateReplies(): { sender: string; id: string; scope: ReadScope }[] {
    return this.log.db.query<{ sender: string; id: string; scope: string }, []>(
      `SELECT l.sender, l.id, p.scope FROM command_ledger l JOIN command_payloads p
         ON (l.sender, l.id) = (p.sender, p.request)
       WHERE l.result_queued = 0 ORDER BY l.processed_at, l.id`,
    ).all().map(({ scope, ...row }) => ({ ...row, scope: JSON.parse(scope) as ReadScope }));
  }

  nextPrivateReply(sender: string, id: string): SealedFrame | null {
    return this.log.db.query<SealedFrame, [string, string]>(
      "SELECT id, text FROM command_frames WHERE sender = ? AND request = ? AND queued = 0 ORDER BY seq LIMIT 1",
    ).get(sender, id) ?? this.log.db.query<SealedFrame, [string, string]>(
      "SELECT result_id AS id, result AS text FROM command_ledger WHERE sender = ? AND id = ? AND result_queued = 0",
    ).get(sender, id);
  }

  markFrameQueued(id: string): void {
    this.log.db.query("UPDATE command_frames SET queued = 1 WHERE id = ?").run(id);
  }

  expireFrames(now: number): void {
    this.log.db.query(
      "DELETE FROM command_frames WHERE (sender, request) IN (SELECT sender, request FROM command_payloads WHERE expires_at <= ?)",
    ).run(now);
  }

  frameBytes(sender?: string): number {
    const sql = "SELECT coalesce(sum(bytes), 0) AS bytes FROM command_frames";
    return (sender === undefined
      ? this.log.db.query<{ bytes: number }, []>(sql).get()
      : this.log.db.query<{ bytes: number }, [string]>(sql + " WHERE sender = ?").get(sender))!.bytes;
  }

  pruneCommands(before: number): void {
    this.atomic(() => {
      const expired = "SELECT sender, id FROM command_ledger WHERE processed_at < ?";
      this.log.db.query(`DELETE FROM command_frames WHERE (sender, request) IN (${expired})`).run(before);
      this.log.db.query(`DELETE FROM command_payloads WHERE (sender, request) IN (${expired})`).run(before);
      this.log.db.query("DELETE FROM command_ledger WHERE processed_at < ?").run(before);
    });
    this.log.db.query("DELETE FROM command_progress WHERE started_at < ? AND json_extract(progress, '$.kind') IN ('final', 'file_read', 'pr_read', 'pr_merge', 'scratch_remove')").run(before);
  }

  close(): void {
    this.log.close();
  }
}

interface Row {
  thread: string;
  runtime: string;
  project: string;
  scratch: string | null;
  cwd: string;
  model: string | null;
  mode: string;
  native_thread: string | null;
  created_at: number;
}

function toInfo(r: Row): ThreadInfo {
  return { thread: r.thread, runtime: r.runtime, project: r.scratch === null ? r.project : null,
    cwd: r.cwd, model: r.model, mode: r.mode, nativeThread: r.native_thread, createdAt: r.created_at,
    ...(r.scratch !== null && { scratch: JSON.parse(r.scratch) }) };
}

function decodeEnvelope(payload: Uint8Array): RecordEnvelope {
  return parseRecordEnvelope(JSON.parse(decoder.decode(payload)));
}
