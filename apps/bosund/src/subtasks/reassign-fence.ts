// The local fence `subtask_reassign` (protocol §8.8): the parent's reassign intents with the retirement they introduced,
// and an incoming attempt with carried context before its acceptance. It is derived from this feature's rows and the
// authoritative attempt state at every owned commit. This module imports neither the journal nor the fence mechanism,
// which both import it.
import type { Database } from "bun:sqlite";
import type { LocalFence } from "../local-fences.ts";
import { profilesEnforced } from "../profile-enforcement.ts";
import { RETRY_FENCE_TABLES } from "./retry-fence.ts";

/**
 * One row per reassign on the parent, and one per accepted carried attempt on its destination. A row is removed only
 * when its own attempt is purged.
 */
export const REASSIGN_TABLES = `
CREATE TABLE IF NOT EXISTS subtask_reassign (
  attempt TEXT PRIMARY KEY, from_attempt TEXT NOT NULL, task TEXT NOT NULL, intent TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS subtask_reassign_incoming (
  attempt TEXT PRIMARY KEY, accepted INTEGER NOT NULL DEFAULT 0, submission TEXT
) STRICT;
`;

/** The sealed task commands waiting for the relay. The fence reads and guards it. */
export const TASK_OUTBOX_TABLE = `
CREATE TABLE IF NOT EXISTS ref_task_outbox (
  id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT NOT NULL, envelope TEXT NOT NULL,
  not_after INTEGER NOT NULL, queued INTEGER NOT NULL DEFAULT 0
) STRICT;
`;

const TERMINAL = "('not_started', 'declined', 'done', 'failed', 'cancelled')";

/** `attemptEnded` in SQL: proven end, which the administrative outcome of a revoked target is not. */
const ended = (body: string) => `(
  coalesce(json_extract(${body}, '$.proof') IN ('unsent', 'target_ack'), 0)
  OR (coalesce(json_extract(${body}, '$.outcome.reason'), '') <> 'target_revoked'
      AND (coalesce(json_extract(${body}, '$.proof') = 'revoked', 0)
           OR (json_extract(${body}, '$.state') IN ${TERMINAL} AND json_extract(${body}, '$.outcome') IS NOT NULL))))`;

/**
 * H1: a surviving replacement whose replaced attempt has not retired (`retirementOpen`). A missing row has not retired
 * unless its proof was recorded; an attempt the user gave up on is retired.
 */
export const REASSIGN_RETIRING = `
SELECT 1 FROM subtask_reassign r
JOIN subtask_parent b ON b.attempt = r.attempt
LEFT JOIN subtask_parent a ON a.attempt = r.from_attempt
WHERE json_extract(b.body, '$.retirementProven') IS NULL
  AND (a.attempt IS NULL
   OR (json_extract(a.body, '$.abandoned') IS NULL AND (
        NOT ${ended("a.body")}
        OR (json_extract(a.body, '$.state') = 'done' AND json_extract(a.body, '$.orchestrationVersion') = 1
            AND coalesce(json_extract(a.body, '$.outcome.followupsClosed'), 0) <> 1))))
LIMIT 1`;
/** H2: a replacement with neither a target answer nor parent proof (a waiting or just-sent reservation). */
const UNANSWERED = `
SELECT 1 FROM subtask_reassign r JOIN subtask_parent b ON b.attempt = r.attempt
WHERE json_extract(b.body, '$.outcome') IS NULL AND json_extract(b.body, '$.proof') IS NULL LIMIT 1`;
/** H3: a replacement spawn the relay has not taken. */
const UNQUEUED = `
SELECT 1 FROM subtask_reassign r
JOIN subtask_parent b ON b.attempt = r.attempt
JOIN ref_task_outbox o ON o.id = json_extract(b.body, '$.spawnCommand')
WHERE o.queued = 0 LIMIT 1`;
/** H4: an incoming carried attempt that is neither accepted nor terminal. */
const UNACCEPTED = `
SELECT 1 FROM subtask_reassign_incoming i JOIN subtask_target t ON t.attempt = i.attempt
WHERE i.accepted = 0 AND json_extract(t.body, '$.state') NOT IN ${TERMINAL} LIMIT 1`;
/**
 * H5: a sealed carried spawn whose terminal acknowledgement the parent has not applied, and that was not proven never
 * delivered. An earlier release would refuse the `accepted → failed` edge it may need.
 */
const OUTSTANDING = `
SELECT 1 FROM subtask_reassign r JOIN subtask_parent b ON b.attempt = r.attempt
WHERE json_extract(b.body, '$.carriedFirstTurn') = 1
  AND json_extract(b.body, '$.state') NOT IN ('blocked', 'blocked_failed', 'queued')
  AND json_extract(b.body, '$.abandoned') IS NULL
  AND NOT ${ended("b.body")} LIMIT 1`;

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

export const SUBTASK_REASSIGN_FENCE: LocalFence = {
  name: "subtask_reassign",
  tables: ["subtask_reassign", "subtask_reassign_incoming", "subtask_parent", "subtask_target", "ref_task_outbox"],
  schema: db => db.run(`${RETRY_FENCE_TABLES}${REASSIGN_TABLES}${TASK_OUTBOX_TABLE}`),
  // A writer that never enforced profiles has the journal tables and none of the reassign ones.
  holds: db => tableExists(db, "subtask_reassign") &&
    [REASSIGN_RETIRING, UNANSWERED, ...(tableExists(db, "ref_task_outbox") ? [UNQUEUED] : []), UNACCEPTED, OUTSTANDING]
      .some(query => !!db.query(query).get()),
  enabled: () => profilesEnforced(),
  remedy: "Let reassigned attempts be sent and acknowledged, or cancel them and let the replaced attempts stop. Give up " +
    "on attempts of removed machines. An attempt that cannot be proven stopped keeps this until it is given up.",
};
