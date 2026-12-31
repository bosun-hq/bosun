//! Durable orchestration state (`tasks.sqlite`).
//!
//! The in-memory maps in `Orchestrator` and `EngineShared` stay the working copy; every change is
//! written here before it is acted on, and read back once at startup. Each entry is one JSON
//! document, so a map and its table hold the same shape.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};
use std::path::Path;
use std::sync::Mutex;
use tracing::warn;

use crate::store::{checkpoint_truncate_conn, configure_connection, StoreError};

/// One subtask with its questions, spawn metadata and phase bookkeeping.
pub(crate) const TASK: &str = "task";
/// Shared plan, keyed by parent thread.
pub(crate) const PLAN: &str = "plan";
/// Subtask another machine asked this one to run, keyed by attempt.
pub(crate) const INCOMING: &str = "incoming";
/// What a task was asked to do, kept for its later attempts.
pub(crate) const DELEGATION: &str = "delegation";
/// Attempt that waits for a dependency or a free slot, keyed by task.
pub(crate) const STAGED: &str = "staged";
/// How far the work of an `integrate` task is on its way into its parent's branch, keyed by task.
pub(crate) const INTEGRATION: &str = "integration";
/// Schema of the structured result an attempt run here must submit, and its submissions.
pub(crate) const CONTRACT: &str = "contract";
/// Context from an earlier attempt that the attempt's first turn here still has to get.
pub(crate) const HANDOFF: &str = "handoff";
/// Outbound `task_spawn` whose target has not answered yet.
pub(crate) const REMOTE_SPAWN: &str = "remote_spawn";
/// Sealed command for another machine that it has not answered yet, keyed by command id.
pub(crate) const OUTGOING: &str = "outgoing";
/// Terminal result that still has to reach the parent thread's queue, keyed by attempt.
pub(crate) const RESULT_PENDING: &str = "result_pending";
/// Attempt whose result was queued for its parent.
pub(crate) const RESULT_DELIVERED: &str = "result_delivered";
/// Attempt whose delivery the parent runtime confirmed.
pub(crate) const RESULT_CONFIRMED: &str = "result_confirmed";
/// Attempt whose result the parent already read through `task_status`.
pub(crate) const RESULT_CONSUMED: &str = "result_consumed";

/// How a child's last turn ended while a message for it still waited, keyed by child thread.
pub(crate) const DEFERRED_END: &str = "deferred_end";

/// What another machine said last about a project's Threads there, keyed by main chat and machine.
pub(crate) const PROJECT_THREADS: &str = "project_threads";
/// Decision of an agent here that its project's machine has not answered yet, keyed by decision.
pub(crate) const PROJECT_DECISIONS: &str = "project_decisions";
/// Decision from another machine that a main chat here has received, keyed by decision.
pub(crate) const PROJECT_DECIDED: &str = "project_decided";

/// Where a thread went on whose rest here was deleted after its move, keyed by thread.
pub(crate) const MOVED_AWAY: &str = "moved_away";

/// What is known about the Threads that a thread is linked to, keyed by thread.
pub(crate) const LINKED_THREADS: &str = "linked_threads";
/// What a thread's native session was told about them.
pub(crate) const LINKS_SEEN: &str = "links_seen";
/// The interrupted reply that a thread's native session was told about last.
pub(crate) const REPLY_RETOLD: &str = "reply_retold";

pub struct TaskStore {
    conn: Mutex<Connection>,
}

impl TaskStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        // Entries for unlaunched incoming tasks hold the child thread key.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(err) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
                warn!(path = %path.display(), error = %err, "failed to restrict task store permissions");
            }
        }
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        configure_connection(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS orchestration (
               kind TEXT NOT NULL,
               id   TEXT NOT NULL,
               body TEXT NOT NULL,
               PRIMARY KEY (kind, id)
             ) WITHOUT ROWID;",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub(crate) fn put<T: Serialize>(&self, kind: &str, id: &str, value: &T) -> Result<(), StoreError> {
        let body = serde_json::to_string(value)?;
        self.conn.lock().unwrap().execute(
            "INSERT INTO orchestration (kind, id, body) VALUES (?1, ?2, ?3)
             ON CONFLICT (kind, id) DO UPDATE SET body = excluded.body",
            params![kind, id, body],
        )?;
        Ok(())
    }

    pub(crate) fn remove(&self, kind: &str, id: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM orchestration WHERE kind = ?1 AND id = ?2",
            params![kind, id],
        )?;
        Ok(())
    }

    pub(crate) fn get<T: DeserializeOwned>(&self, kind: &str, id: &str) -> Result<Option<T>, StoreError> {
        let body: Option<String> = self
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT body FROM orchestration WHERE kind = ?1 AND id = ?2", params![kind, id], |r| r.get(0))
            .optional()?;
        Ok(body.map(|body| serde_json::from_str(&body)).transpose()?)
    }

    /// Reads every entry of `kind`. An entry this build cannot read is left in place and reported.
    pub(crate) fn load<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<(String, T)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id, body FROM orchestration WHERE kind = ?1 ORDER BY id")?;
        let rows = stmt
            .query_map(params![kind], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, body)| match serde_json::from_str(&body) {
                Ok(value) => Some((id, value)),
                Err(err) => {
                    warn!(kind, %id, error = %err, "skipping unreadable orchestration entry");
                    None
                }
            })
            .collect())
    }

    pub fn checkpoint_truncate(&self) -> Result<(i64, i64, i64), StoreError> {
        checkpoint_truncate_conn(&self.conn.lock().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_round_trip_and_unreadable_ones_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite");
        let store = TaskStore::open(&path).unwrap();
        store.put(PLAN, "a", &1).unwrap();
        store.put(PLAN, "a", &2).unwrap();
        store.put(PLAN, "b", &"text").unwrap();
        drop(store);

        let store = TaskStore::open(&path).unwrap();
        assert_eq!(store.load::<i64>(PLAN).unwrap(), vec![("a".to_owned(), 2)]);
        assert_eq!(store.load::<String>(PLAN).unwrap(), vec![("b".to_owned(), "text".to_owned())]);
        store.remove(PLAN, "a").unwrap();
        assert!(store.load::<i64>(PLAN).unwrap().is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
}
