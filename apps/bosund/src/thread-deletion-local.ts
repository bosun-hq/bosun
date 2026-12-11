import { syncSchemaVersion } from "./eventlog.ts";
import { deleteAttachment } from "./projects/attachments.ts";
import type { DaemonStore } from "./store.ts";
import type { IdentityProvider } from "./identity.ts";

export type RetiredWorkspace = { terminalAt: number | null; attemptEndedAt: number | null; generation: string };

/** Erase the writer's SQLite copy. A durable fence already prevents any new writes. */
export function purgeThreadLocal(store: DaemonStore, identity: IdentityProvider, thread: string,
  workspace: RetiredWorkspace | undefined, purgeSessionRules: () => void, beforeTimelineDelete?: () => void): void {
  const { db } = store.log;
  const hasTable = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const remove = (table: string, column: string, value: string) => {
    if (hasTable.get(table)) db.query(`DELETE FROM ${table} WHERE ${column} = ?`).run(value);
  };
  const removeTimeline = (id: string) => {
    for (const table of ["records", "items", "progress_aliases"]) remove(table, "thread", id);
    remove("threads", "thread", id);
  };
  const secureDelete = db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()!.secure_delete;
  db.run("PRAGMA secure_delete = ON");
  try {
    store.durable(() => {
      if (workspace) {
        // Git management retains the previous terminal evidence and the existing discard binding.
        db.query("INSERT OR IGNORE INTO thread_delete_workspace VALUES (?, ?)").run(thread, JSON.stringify(workspace));
      }
      // Delete serialized replies and their frames; retain their replay identities to prevent re-execution.
      const scopedReplies = `SELECT sender, request FROM command_payloads WHERE json_extract(scope, '$.thread') = ?`;
      db.query(`DELETE FROM command_frames WHERE (sender, request) IN (${scopedReplies})`).run(thread);
      db.query(`UPDATE command_ledger SET result = NULL, result_id = NULL
        WHERE thread = ? OR (sender, id) IN (${scopedReplies})`).run(thread, thread);
      db.query("DELETE FROM command_payloads WHERE json_extract(scope, '$.thread') = ?").run(thread);
      db.query(`DELETE FROM command_progress WHERE thread = ? AND json_extract(progress, '$.kind') != 'thread_delete'`).run(thread);

      const stages = db.query<{ staged: string }, [string]>(`
        SELECT staged_thread AS staged FROM t3_publication WHERE writer_thread = ?1
        UNION SELECT s.staged FROM thread_delete_stage s LEFT JOIN t3_publication p ON p.staged_thread = s.staged
        WHERE s.thread = ?1 AND p.writer_thread IS NULL
      `).all(thread);
      for (const { staged } of stages) {
        for (const table of ["t3_publication", "t3_publication_items", "t3_publication_records", "t3_publication_blobs",
          "native_history_thread_binding", "native_history_session", "native_history_project", "native_history_cursor",
          "native_history_candidate"]) remove(table, "staged_thread", staged);
        for (const table of ["t3_import_threads", "t3_import_items", "t3_import_attachments"]) remove(table, "thread", staged);
        removeTimeline(staged);
      }
      remove("thread_delete_stage", "thread", thread);

      for (const table of ["thread_prepare", "thread_creation_modes", "thread_import_continuation", "native_sessions",
        "session_replacement", "runtime_handoff", "thread_settings", "limit_runtime", "runtime_submission",
        "runtime_submission_witness", "dsh_legacy_exception",
        "thread_creation_intent", "thread_fork_prepare", "thread_fork_seed", "thread_fork_intent"]) remove(table, "thread", thread);
      purgeTaskRows(store, thread);
      remove("approval_policy_rules", "thread", thread);
      purgeSessionRules();
      identity.forgetThreadKeys(thread);
      beforeTimelineDelete?.();
      removeTimeline(thread);

      // An attached thread releases its worktree here, with the roster of a managed one.
      if (hasTable.get("workspace_attachments")) deleteAttachment(db, thread);

      // Workspace and scratch ownership are separate. Keep allocation coordinates and removal proof.
      db.query("DELETE FROM thread_state WHERE thread = ? AND scratch IS NULL").run(thread);
      db.query(`UPDATE thread_state SET native_thread = NULL, model = NULL, mode = 'read_only',
        uplink_epoch = 0, uplink_seq = 0, diverged = 0, uplink_blocked = NULL WHERE thread = ?`).run(thread);
    });
  } finally {
    db.run(`PRAGMA secure_delete = ${secureDelete}`);
  }
}

/** Task attempt payloads can hold a second copy of child keys and captured references. */
function purgeTaskRows({ log: { db } }: DaemonStore, thread: string): void {
  const hasTable = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const linked = `json_extract(body, '$.parentThread') = ?1 OR json_extract(body, '$.childThread') = ?1`;
  const attempts = db.query<{ attempt: string }, [string]>(`
    SELECT attempt FROM subtask_parent WHERE ${linked}
    UNION SELECT attempt FROM subtask_target WHERE ${linked}
    UNION SELECT attempt FROM subtask_heartbeat_key WHERE thread = ?1
    UNION SELECT attempt FROM ref_task_attempts WHERE parent = ?1
  `).all(thread);
  const hasPeerMessages = !!hasTable.get("subtask_peer_messages");
  const hasUserRetries = !!hasTable.get("subtask_user_retry");
  const hasProfileState = !!hasTable.get("subtask_profile_authorization") && !!hasTable.get("native_profile_fence");
  const reassignTables = ["subtask_reassign", "subtask_reassign_incoming"].filter(table => hasTable.get(table));
  if (hasUserRetries) {
    // Keep the allowance while any parent attempt of the task survives this purge.
    db.query(`DELETE FROM subtask_task_counter
      WHERE task IN (SELECT task FROM subtask_parent WHERE ${linked})
      AND task NOT IN (SELECT task FROM subtask_parent WHERE NOT (${linked}))`).run(thread);
  }
  for (const { attempt } of attempts) {
    if (hasUserRetries) {
      for (const table of ["subtask_user_retry", "subtask_user_retry_fence"]) db.query(`DELETE FROM ${table} WHERE attempt = ?`).run(attempt);
    }
    if (hasProfileState) {
      db.query("DELETE FROM native_profile_fence WHERE kind IN ('parent', 'target') AND key = ?").run(attempt);
      db.query("DELETE FROM subtask_profile_authorization WHERE attempt = ?").run(attempt);
    }
    // A reassign row goes only with its own attempt: the replaced one's purge leaves the replacement's obligation.
    for (const table of ["subtask_parent", "subtask_target", "subtask_heartbeat_key", "subtask_reference", "subtask_result_claim",
      "ref_task_attempts", "ref_task_grants", "ref_task_outbox", ...reassignTables]) {
      db.query(`DELETE FROM ${table} WHERE attempt = ?`).run(attempt);
    }
    if (hasPeerMessages) {
      db.query("DELETE FROM subtask_peer_messages WHERE from_attempt = ?1 OR to_attempt = ?1").run(attempt);
    }
    db.query(`DELETE FROM subtask_effect WHERE ? IN (json_extract(body, '$.id.attempt'), json_extract(body, '$.spawn.attempt'),
      json_extract(body, '$.card.attempt'), json_extract(body, '$.ack.attempt'), json_extract(body, '$.attempt'),
      json_extract(body, '$.from.attempt'), json_extract(body, '$.to.attempt'))`).run(attempt);
    db.query("DELETE FROM subtask_card_record WHERE json_extract(body, '$.attempt') = ?").run(attempt);
    // Keep the target's cancellation tombstone. It rejects late old spawns without retaining their contents.
  }
  if (hasPeerMessages) {
    db.query("DELETE FROM subtask_peer_messages WHERE parent_thread = ?").run(thread);
  }
  db.query("DELETE FROM subtask_effect WHERE ? IN (json_extract(body, '$.parentThread'), json_extract(body, '$.childThread'))").run(thread);
  db.query("DELETE FROM subtask_command WHERE json_extract(body, '$.thread') = ?").run(thread);
  db.query("DELETE FROM ref_task_grants WHERE source = ?").run(thread);
  db.query("DELETE FROM subtask_result_claim WHERE parent_thread = ?").run(thread);
  // A removed queued user retry no longer needs the downgrade fence.
  syncSchemaVersion(db);
}

/** Can be retried after a crash or an SQLite reader holding the WAL open. */
export function checkpointThreadPurge(store: DaemonStore): boolean {
  return store.log.db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0;
}
