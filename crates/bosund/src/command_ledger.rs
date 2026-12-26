//! Durable command ledger (docs/protocol.md §5.1), in `commands.sqlite`.
//!
//! The relay delivers a command again until it is acknowledged, and a sender may repeat one whose
//! answer it never saw. Each command is recorded by `(sender, id)` before it runs and together with its
//! sealed result afterwards, so a repeat gets the saved answer and never runs twice.

use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;
use tracing::warn;

use crate::store::{checkpoint_truncate_conn, configure_connection, StoreError};
use crate::upgrade::DirectRouteTarget;

/// The relay keeps an unacknowledged command for this long.
const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Admission {
    New,
    /// It ran before. The sealed result is absent for operations that have none.
    Done(Option<String>),
    /// It started, and the daemon stopped before its result was saved.
    Interrupted,
    /// The sender used this id for another operation.
    Conflict,
}

pub(crate) struct CommandLedger {
    conn: Mutex<Connection>,
}

fn route_name(route: DirectRouteTarget) -> &'static str {
    match route {
        DirectRouteTarget::Local => "local",
        DirectRouteTarget::Remote => "remote",
    }
}

impl CommandLedger {
    pub(crate) fn open(path: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        configure_connection(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS command_ledger (
               sender        TEXT NOT NULL,
               id            TEXT NOT NULL,
               digest        TEXT NOT NULL,
               route         TEXT NOT NULL,
               done          INTEGER NOT NULL DEFAULT 0,
               result_id     TEXT,
               result        TEXT,
               result_queued INTEGER NOT NULL DEFAULT 0,
               received_at   INTEGER NOT NULL,
               PRIMARY KEY (sender, id)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS command_progress (
               sender   TEXT NOT NULL,
               id       TEXT NOT NULL,
               progress TEXT NOT NULL,
               PRIMARY KEY (sender, id)
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS command_ledger_result ON command_ledger (result_id);
             CREATE INDEX IF NOT EXISTS command_ledger_unsent ON command_ledger (route, sender, received_at)
               WHERE result IS NOT NULL AND result_queued = 0;",
        )?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    /// Records the command before it runs.
    pub(crate) fn admit(
        &self,
        sender: &str,
        id: &str,
        digest: &str,
        route: DirectRouteTarget,
        now: i64,
    ) -> Result<Admission, StoreError> {
        let conn = self.conn.lock().unwrap();
        let known: Option<(String, bool, Option<String>)> = conn
            .query_row(
                "SELECT digest, done, result FROM command_ledger WHERE sender = ?1 AND id = ?2",
                params![sender, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        Ok(match known {
            Some((earlier, ..)) if earlier != digest => Admission::Conflict,
            Some((_, true, result)) => Admission::Done(result),
            Some(_) => Admission::Interrupted,
            None => {
                conn.execute(
                    "INSERT INTO command_ledger (sender, id, digest, route, received_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![sender, id, digest, route_name(route), now],
                )?;
                Admission::New
            }
        })
    }

    /// Saves the sealed answer. The first one is final.
    pub(crate) fn save_result(&self, sender: &str, id: &str, result_id: &str, result: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE command_ledger SET done = 1, result_id = ?3, result = ?4
             WHERE sender = ?1 AND id = ?2 AND done = 0",
            params![sender, id, result_id, result],
        )?;
        Ok(())
    }

    pub(crate) fn progress(&self, sender: &str, id: &str) -> Result<Option<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let query = "SELECT progress FROM command_progress WHERE sender = ?1 AND id = ?2";
        Ok(conn.query_row(query, params![sender, id], |r| r.get(0)).optional()?)
    }

    /// Notes how far a command is. The note is on disk before this returns, also if the power fails.
    pub(crate) fn save_progress(&self, sender: &str, id: &str, progress: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch("PRAGMA synchronous = FULL")?;
        let saved = conn.execute(
            "INSERT OR REPLACE INTO command_progress (sender, id, progress) VALUES (?1, ?2, ?3)",
            params![sender, id, progress],
        );
        conn.execute_batch("PRAGMA synchronous = NORMAL")?;
        saved?;
        Ok(())
    }

    /// Closes a command that has no answer.
    pub(crate) fn finish(&self, sender: &str, id: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE command_ledger SET done = 1 WHERE sender = ?1 AND id = ?2",
            params![sender, id],
        )?;
        Ok(())
    }

    /// The relay holds this result now.
    pub(crate) fn mark_queued(&self, result_id: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE command_ledger SET result_queued = 1 WHERE result_id = ?1",
            params![result_id],
        )?;
        Ok(())
    }

    /// Results the relay has not confirmed, oldest first.
    pub(crate) fn all_unsent_results(&self, route: DirectRouteTarget, now: i64) -> Result<Vec<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT result FROM command_ledger
             WHERE result IS NOT NULL AND result_queued = 0 AND route = ?1 AND received_at > ?2
             ORDER BY received_at",
        )?;
        let rows = stmt.query_map(params![route_name(route), now - RETENTION_MS], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The devices that such results are for.
    pub(crate) fn unsent_recipients(&self, route: DirectRouteTarget, now: i64) -> Result<Vec<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT sender FROM command_ledger
             WHERE result IS NOT NULL AND result_queued = 0 AND route = ?1 AND received_at > ?2",
        )?;
        let rows = stmt.query_map(params![route_name(route), now - RETENTION_MS], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The latest such results for one device, with their ids.
    pub(crate) fn unsent_results(
        &self, route: DirectRouteTarget, recipient: &str, now: i64, limit: usize,
    ) -> Result<Vec<(String, String)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT result_id, result FROM command_ledger
             WHERE result IS NOT NULL AND result_queued = 0 AND route = ?1 AND sender = ?2 AND received_at > ?3
             ORDER BY received_at DESC LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![route_name(route), recipient, now - RETENTION_MS, limit as i64], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Forgets commands that did nothing but this operation.
    pub(crate) fn forget(&self, digests: &[String]) -> Result<usize, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("DELETE FROM command_ledger WHERE digest = ?1")?;
        let mut removed = 0;
        let transaction = conn.unchecked_transaction()?;
        for digest in digests {
            removed += stmt.execute(params![digest])?;
        }
        transaction.commit()?;
        Ok(removed)
    }

    pub(crate) fn recipient_of(&self, result_id: &str) -> Option<String> {
        let query = "SELECT sender FROM command_ledger WHERE result_id = ?1";
        self.conn.lock().unwrap().query_row(query, params![result_id], |r| r.get(0)).ok()
    }

    pub(crate) fn is_unsent(&self, result_id: &str) -> bool {
        let query = "SELECT 1 FROM command_ledger WHERE result_id = ?1 AND result_queued = 0";
        self.conn.lock().unwrap().query_row(query, params![result_id], |_| Ok(())).is_ok()
    }

    pub(crate) fn prune(&self, now: i64) {
        let conn = self.conn.lock().unwrap();
        let removed = conn
            .execute("DELETE FROM command_ledger WHERE received_at < ?1", params![now - RETENTION_MS])
            .and_then(|_| {
                conn.execute("DELETE FROM command_progress WHERE (sender, id) NOT IN (SELECT sender, id FROM command_ledger)", [])
            });
        if let Err(err) = removed {
            warn!(error = %err, "failed to prune the command ledger");
        }
    }

    /// SQLite answers like this when the disk is full.
    #[cfg(test)]
    pub(crate) fn fill_up(&self) {
        self.conn.lock().unwrap().query_row("PRAGMA max_page_count = 1", [], |_| Ok(())).unwrap();
    }

    pub(crate) fn checkpoint_truncate(&self) -> Result<(i64, i64, i64), StoreError> {
        checkpoint_truncate_conn(&self.conn.lock().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_disk_is_told_from_other_failures() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = CommandLedger::open(&dir.path().join("commands.sqlite")).unwrap();
        let admit = |id: &str| ledger.admit("dev_a", id, &"d".repeat(4096), DirectRouteTarget::Remote, 10);
        ledger.fill_up();
        assert!(admit("cmd_1").unwrap_err().is_full());
        ledger.conn.lock().unwrap().execute_batch("DROP TABLE command_ledger").unwrap();
        assert!(!admit("cmd_2").unwrap_err().is_full());
    }

    #[test]
    fn a_repeated_command_gets_its_saved_result_after_a_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("commands.sqlite");
        let ledger = CommandLedger::open(&path).unwrap();
        let admit = |ledger: &CommandLedger, digest: &str| {
            ledger.admit("dev_a", "cmd_1", digest, DirectRouteTarget::Remote, 10).unwrap()
        };
        assert_eq!(admit(&ledger, "x"), Admission::New);
        assert_eq!(admit(&ledger, "x"), Admission::Interrupted);
        assert_eq!(ledger.progress("dev_a", "cmd_1").unwrap(), None);
        ledger.save_progress("dev_a", "cmd_1", "started").unwrap();
        ledger.save_progress("dev_a", "cmd_1", "halfway").unwrap();
        ledger.save_result("dev_a", "cmd_1", "res_1", "sealed").unwrap();
        ledger.save_result("dev_a", "cmd_1", "res_1", "later").unwrap();
        drop(ledger);

        let ledger = CommandLedger::open(&path).unwrap();
        assert_eq!(admit(&ledger, "x"), Admission::Done(Some("sealed".into())));
        assert_eq!(admit(&ledger, "y"), Admission::Conflict);
        assert_eq!(ledger.admit("dev_b", "cmd_1", "y", DirectRouteTarget::Remote, 10).unwrap(), Admission::New);

        assert_eq!(ledger.all_unsent_results(DirectRouteTarget::Remote, 11).unwrap(), ["sealed"]);
        assert!(ledger.all_unsent_results(DirectRouteTarget::Local, 11).unwrap().is_empty());
        let latest = |device: &str| ledger.unsent_results(DirectRouteTarget::Remote, device, 11, 9).unwrap();
        assert_eq!(ledger.unsent_recipients(DirectRouteTarget::Remote, 11).unwrap(), ["dev_a"]);
        assert_eq!((latest("dev_a"), latest("dev_b")), (vec![("res_1".into(), "sealed".into())], vec![]));
        assert_eq!((ledger.recipient_of("res_1").as_deref(), ledger.is_unsent("res_1")), (Some("dev_a"), true));
        ledger.mark_queued("res_1").unwrap();
        assert!(!ledger.is_unsent("res_1") && latest("dev_a").is_empty());
        assert!(ledger.all_unsent_results(DirectRouteTarget::Remote, 11).unwrap().is_empty());

        ledger.prune(10 + RETENTION_MS);
        assert_eq!(admit(&ledger, "x"), Admission::Done(Some("sealed".into())));
        assert_eq!(ledger.progress("dev_a", "cmd_1").unwrap().as_deref(), Some("halfway"));
        ledger.prune(11 + RETENTION_MS);
        assert_eq!(admit(&ledger, "x"), Admission::New);
        assert_eq!(ledger.progress("dev_a", "cmd_1").unwrap(), None);
    }
}
