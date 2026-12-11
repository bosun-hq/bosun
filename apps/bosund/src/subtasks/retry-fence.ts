// The local fence `retry_exact_base` (protocol §8.8): state of an exact-start attempt that is not yet past its start
// boundary. An older build would send a queued one without the exact-start requirement, or launch a received one
// without its checks. This module imports neither the journal nor the fence mechanism, which both import it.
import type { Database } from "bun:sqlite";
import type { LocalFence } from "../local-fences.ts";
import { profilesEnforced } from "../profile-enforcement.ts";

/** The tables the fence reads. The journal's schema uses the same statements. */
export const RETRY_FENCE_TABLES = `
CREATE TABLE IF NOT EXISTS subtask_parent (
  attempt TEXT PRIMARY KEY, task TEXT NOT NULL, current INTEGER NOT NULL, body TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS subtask_parent_current ON subtask_parent (task) WHERE current = 1;
CREATE TABLE IF NOT EXISTS subtask_target (
  attempt TEXT PRIMARY KEY, body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_user_retry (
  attempt TEXT PRIMARY KEY, task TEXT NOT NULL, from_attempt TEXT NOT NULL UNIQUE, command TEXT NOT NULL,
  ceiling TEXT NOT NULL, action TEXT NOT NULL, model_source TEXT NOT NULL CHECK (model_source IN ('sent', 'default')),
  spawn TEXT NOT NULL, digest TEXT NOT NULL, sender TEXT NOT NULL, signed_id TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
`;

// The conditions of the two partial indexes, which the predicate repeats exactly so that SQLite can use them.
const unsent = (body: string) => `json_extract(${body}, '$.state') IN ('queued', 'blocked', 'blocked_failed')`;
const unstarted = (body: string) => `json_extract(${body}, '$.exactStart') = 1
    AND (json_extract(${body}, '$.state') IN ('pending_policy', 'requested')
         OR (json_extract(${body}, '$.state') = 'accepted' AND coalesce(json_extract(${body}, '$.startHandoff'), 0) <> 1))`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS subtask_parent_unsent ON subtask_parent (attempt)
  WHERE current = 1 AND ${unsent("body")};
CREATE INDEX IF NOT EXISTS subtask_target_exact_pending ON subtask_target (attempt)
  WHERE ${unstarted("body")};
`;

/** On the parent: a user retry with an exact start that still waits unsent in the queue. */
export const RETRY_FENCE_PARENT = `SELECT 1 FROM subtask_parent p JOIN subtask_user_retry r ON r.attempt = p.attempt
  WHERE p.current = 1 AND ${unsent("p.body")} AND json_extract(r.spawn, '$.exactStart') = 1 LIMIT 1`;
/** On the target: an exact attempt whose start handoff is not recorded. */
export const RETRY_FENCE_TARGET = `SELECT 1 FROM subtask_target t WHERE ${unstarted("t.body")} LIMIT 1`;

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

export const RETRY_EXACT_BASE: LocalFence = {
  name: "retry_exact_base",
  tables: ["subtask_parent", "subtask_user_retry", "subtask_target"],
  schema: db => {
    db.run(RETRY_FENCE_TABLES);
    db.run(INDEXES);
  },
  holds: db => tableExists(db, "subtask_parent") && tableExists(db, "subtask_user_retry") && !!db.query(RETRY_FENCE_PARENT).get() ||
    tableExists(db, "subtask_target") && !!db.query(RETRY_FENCE_TARGET).get(),
  // An exact spawn may name a profile, which only a build that enforces profiles checks.
  enabled: () => profilesEnforced(),
};
