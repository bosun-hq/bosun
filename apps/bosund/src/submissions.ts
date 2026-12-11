// The turns the daemon submitted for a subtask attempt and has not proven finished (the stop proof of a cancelled paused
// attempt, protocol §5.7), under the local fence `runtime_submission_open` (§8.8). A row outlives the saved limit state:
// a manual retry replaces that state and a newer run clears it, while an earlier continue may still run.
import type { Database } from "bun:sqlite";
import { isTerminal, LIMIT_ITEM, type TaskState } from "@bosun/protocol";
import type { TurnDelivery } from "./adapters/types.ts";
import type { LocalFence } from "./local-fences.ts";
import { bootId, type BoundProcess, type ProofEvidence } from "./process-proof.ts";

/** What settled a row: the adapter's refusal, the runtime's own end of the turn, or the machine's own evidence. */
export type SettledEvidence = "refused" | "native_end" | ProofEvidence;

export interface Submission {
  /** The Bosun run id the turn is submitted under; `legacy:<thread>:<n>` for work from before this rule. */
  run: string;
  thread: string;
  /** The subtask attempt of the thread. */
  attempt: string | null;
  purpose: "limit_resume" | "legacy" | "first_turn";
  runtime: string;
  boot: string;
  process: BoundProcess | null;
  boundAt: number | null;
  delivery: "pending" | TurnDelivery;
  receipt: string | null;
  settled: SettledEvidence | null;
  settledAt: number | null;
  /** Set by the commit after which nothing depends on the row. */
  closedAt: number | null;
  createdAt: number;
}

// Shared with the store's schema. The witness triggers watch the first table and read the second, so both exist as soon
// as the triggers do: SQLite refuses to rename or drop any column while a trigger names a missing table.
export const ITEMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  thread  TEXT NOT NULL,
  item    TEXT NOT NULL,
  kind    TEXT NOT NULL,
  status  TEXT NOT NULL,
  run     TEXT,
  epoch   INTEGER NOT NULL,
  seq     INTEGER NOT NULL,
  body    TEXT NOT NULL,
  PRIMARY KEY (thread, item)
) STRICT;`;

export const LIMIT_RUNTIME_SCHEMA = `
CREATE TABLE IF NOT EXISTS limit_runtime (
  thread TEXT PRIMARY KEY,
  state TEXT NOT NULL
) STRICT;`;

const WITNESS = (event: string) => `
CREATE TRIGGER IF NOT EXISTS runtime_submission_witness_${event.split(" ")[0]!.toLowerCase()} AFTER ${event} ON limit_runtime
  WHEN json_extract(NEW.state, '$.handoff.input.run') IS NOT NULL
   AND json_extract(NEW.state, '$.handoff.submission') IS NULL
BEGIN INSERT OR IGNORE INTO runtime_submission_witness VALUES (
  NEW.thread, json_extract(NEW.state, '$.handoff.input.run'),
  (SELECT json_extract(body, '$.data.parent.attempt') FROM items WHERE thread = NEW.thread AND item = 'itm_thread'),
  strftime('%Y-%m-%dT%H:%M:%fZ')); END;`;

// The witness table and its triggers are part of the file, so they also run inside a release without this feature: it
// saves its handoffs without `submission`, and each leaves a witness with the child's attempt. No fence lists the witness
// table, and no guarded table is ever written by a trigger.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_submission (
  run        TEXT PRIMARY KEY,
  thread     TEXT NOT NULL,
  attempt    TEXT,
  purpose    TEXT NOT NULL,
  runtime    TEXT NOT NULL,
  boot       TEXT NOT NULL,
  process    TEXT,
  bound_at   INTEGER,
  delivery   TEXT NOT NULL DEFAULT 'pending',
  receipt    TEXT,
  settled    TEXT,
  settled_at INTEGER,
  closed_at  INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS runtime_submission_open ON runtime_submission(thread, attempt)
  WHERE closed_at IS NULL;
CREATE TABLE IF NOT EXISTS runtime_submission_witness (
  thread  TEXT NOT NULL,
  run     TEXT NOT NULL,
  attempt TEXT,
  at      TEXT NOT NULL,
  PRIMARY KEY (thread, run)
) STRICT, WITHOUT ROWID;
${LIMIT_RUNTIME_SCHEMA}
${ITEMS_SCHEMA}
${WITNESS("INSERT")}
${WITNESS("UPDATE OF state")}
`;

const tableExists = (db: Database, name: string) =>
  !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);

/** A row for work whose turns nothing recorded: it settles only when the machine has rebooted after this observation. */
function insertLegacy(db: Database, run: string, thread: string, attempt: string, boot: string, now: number): void {
  const runtime = tableExists(db, "thread_state")
    ? db.query<{ runtime: string }, [string]>("SELECT runtime FROM thread_state WHERE thread = ?").get(thread)?.runtime : undefined;
  db.query(`INSERT OR IGNORE INTO runtime_submission (run, thread, attempt, purpose, runtime, boot, delivery, created_at)
    VALUES (?, ?, ?, 'legacy', ?, ?, 'unknown', ?)`).run(run, thread, attempt, runtime ?? "", boot, now);
}

/**
 * First upgrade, before any recovery can clear a pause: an earlier release may have submitted, and then lost, continues
 * of any attempt that was ever paused and still has something to report.
 */
function captureLegacy(db: Database, boot: string, now: number): void {
  if (!["subtask_target", "subtask_effect", "items"].every(table => tableExists(db, table))) return;
  const paused = db.query("SELECT 1 FROM items WHERE thread = ? AND item = ?");
  const queued = db.query(`SELECT 1 FROM subtask_effect WHERE
    (json_extract(body, '$.kind') = 'ack' AND json_extract(body, '$.ack.attempt') = ?1) OR
    (json_extract(body, '$.kind') = 'cancel_limit' AND json_extract(body, '$.id.attempt') = ?1) LIMIT 1`);
  const targets = db.query<{ attempt: string; child: string | null; state: TaskState }, []>(`SELECT attempt,
    json_extract(body, '$.childThread') AS child, json_extract(body, '$.state') AS state FROM subtask_target`).all();
  for (const { attempt, child, state } of targets) {
    if (!child || !paused.get(child, LIMIT_ITEM) || isTerminal(state) && !queued.get(attempt)) continue;
    insertLegacy(db, `legacy:${child}:1`, child, attempt, boot, now);
  }
}

/**
 * What an earlier release did since this one last ran. A witness carries the attempt, so its obligation is kept even
 * when that release has since deleted the child thread or the target row.
 */
function convertWitnesses(db: Database, boot: string, now: number): void {
  const witnesses = db.query<{ thread: string; run: string; attempt: string | null }, []>(
    "SELECT thread, run, attempt FROM runtime_submission_witness").all();
  for (const { thread, run, attempt } of witnesses) {
    if (attempt !== null) insertLegacy(db, `legacy:${thread}:${run}`, thread, attempt, boot, now);
  }
  if (witnesses.length) db.run("DELETE FROM runtime_submission_witness");
}

/** `boot` is the host's boot identifier; empty in a row while it cannot be read. */
export function submissionFence(boot: () => string | null = () => bootId()): LocalFence {
  return {
    name: "runtime_submission_open",
    tables: ["runtime_submission"],
    // Runs at every open, inside migration's owned transaction, before any journal, recovery or dispatch.
    schema(db) {
      const created = !tableExists(db, "runtime_submission");
      db.run(SCHEMA);
      const now = Date.now();
      if (created) captureLegacy(db, boot() ?? "", now);
      convertWitnesses(db, boot() ?? "", now);
    },
    holds: db => !!db.query(
      "SELECT 1 FROM runtime_submission WHERE closed_at IS NULL AND purpose IN ('limit_resume', 'legacy') LIMIT 1").get(),
  };
}

interface SubmissionRow {
  run: string; thread: string; attempt: string | null; purpose: Submission["purpose"]; runtime: string; boot: string;
  process: string | null; bound_at: number | null; delivery: Submission["delivery"]; receipt: string | null;
  settled: SettledEvidence | null; settled_at: number | null; closed_at: number | null; created_at: number;
}

function fromRow(row: SubmissionRow): Submission {
  const { process, bound_at, settled_at, closed_at, created_at, ...rest } = row;
  return {
    ...rest, process: process === null ? null : JSON.parse(process) as BoundProcess,
    boundAt: bound_at, settledAt: settled_at, closedAt: closed_at, createdAt: created_at,
  };
}

/**
 * The rows. Every write belongs to an owned transaction (the table is guarded); `DaemonStore` and the thread's limit
 * owner are the only callers.
 */
export class Submissions {
  constructor(private readonly db: Database) {}

  private get present() { return tableExists(this.db, "runtime_submission"); }

  get(run: string): Submission | null {
    if (!this.present) return null;
    const row = this.db.query<SubmissionRow, [string]>("SELECT * FROM runtime_submission WHERE run = ?").get(run);
    return row ? fromRow(row) : null;
  }

  /** Unclosed rows of a thread or of an attempt, oldest first. */
  open(of: { thread: string } | { attempt: string }): Submission[] {
    if (!this.present) return [];
    const [column, value] = "thread" in of ? ["thread", of.thread] : ["attempt", of.attempt];
    return this.db.query<SubmissionRow, [string]>(
      `SELECT * FROM runtime_submission WHERE closed_at IS NULL AND ${column} = ? ORDER BY created_at, run`).all(value!).map(fromRow);
  }

  /** Every unclosed row. */
  all(): Submission[] {
    if (!this.present) return [];
    return this.db.query<SubmissionRow, []>("SELECT * FROM runtime_submission WHERE closed_at IS NULL ORDER BY created_at, run")
      .all().map(fromRow);
  }

  insert(row: Pick<Submission, "run" | "thread" | "attempt" | "purpose" | "runtime" | "boot" | "createdAt">): void {
    this.db.query(`INSERT INTO runtime_submission (run, thread, attempt, purpose, runtime, boot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(row.run, row.thread, row.attempt, row.purpose, row.runtime, row.boot, row.createdAt);
  }

  bind(run: string, process: BoundProcess, at: number): boolean {
    return this.db.query("UPDATE runtime_submission SET process = ?, bound_at = ? WHERE run = ? AND settled IS NULL")
      .run(JSON.stringify(process), at, run).changes === 1;
  }

  /** A receipt is final: once a row is `accepted`, no later answer changes it. */
  markDelivery(run: string, delivery: TurnDelivery, receipt: string | null = null): void {
    this.db.query("UPDATE runtime_submission SET delivery = ?, receipt = coalesce(?, receipt) WHERE run = ? AND delivery <> 'accepted'")
      .run(delivery, receipt, run);
  }

  settle(run: string, evidence: SettledEvidence, at: number): void {
    this.db.query("UPDATE runtime_submission SET settled = ?, settled_at = ? WHERE run = ? AND settled IS NULL")
      .run(evidence, at, run);
  }

  close(run: string, at: number): void {
    this.db.query("UPDATE runtime_submission SET closed_at = ? WHERE run = ? AND closed_at IS NULL").run(at, run);
  }

  closeAttempt(attempt: string, at: number): void {
    this.db.query("UPDATE runtime_submission SET closed_at = ? WHERE attempt = ? AND closed_at IS NULL").run(at, attempt);
  }

  /** The boot of a row whose boot could not be read when it was captured, from the first readable one. */
  stampBoot(run: string, boot: string): void {
    this.db.query("UPDATE runtime_submission SET boot = ? WHERE run = ? AND boot = ''").run(boot, run);
  }
}
