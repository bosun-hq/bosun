//! What the event store keeps about an account besides records: copies of local threads, files on their
//! way to the account, devices that hold thread keys, and deletions in progress.

use rusqlite::{params, OptionalExtension, Row};
use std::collections::HashSet;

use crate::store::{EventStore, StoreError};
use crate::upgrade::DirectRouteTarget;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS account_copies (
  copy_id  TEXT PRIMARY KEY,
  original TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unsent_blobs (
  thread_id TEXT NOT NULL,
  blob      TEXT NOT NULL,
  PRIMARY KEY (thread_id, blob)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS granted_keys (
  scope     TEXT NOT NULL,
  recipient TEXT NOT NULL,
  PRIMARY KEY (scope, recipient)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_deletions (
  thread_id TEXT PRIMARY KEY,
  account   TEXT NOT NULL,
  remote    INTEGER NOT NULL,
  nonce     TEXT NOT NULL,
  marker    TEXT,
  done      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;";

/// A deleted thread whose relay may still have it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Deletion {
    pub(crate) thread: String,
    pub(crate) account: String,
    pub(crate) route: DirectRouteTarget,
    pub(crate) nonce: String,
    /// The signed marker. It binds the last record, so it is made once and sent unchanged.
    pub(crate) marker: Option<String>,
}

fn deletion(row: &Row<'_>) -> rusqlite::Result<Deletion> {
    let remote: bool = row.get(2)?;
    Ok(Deletion {
        thread: row.get(0)?,
        account: row.get(1)?,
        route: if remote { DirectRouteTarget::Remote } else { DirectRouteTarget::Local },
        nonce: row.get(3)?,
        marker: row.get(4)?,
    })
}

impl EventStore {
    fn change(&self, sql: &str, params: impl rusqlite::Params) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(sql, params)?;
        Ok(())
    }

    fn pairs(&self, sql: &str) -> Result<Vec<(String, String)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn put_account_copy(&self, copy: &str, original: &str) -> Result<(), StoreError> {
        self.change("INSERT OR IGNORE INTO account_copies VALUES (?1, ?2)", params![copy, original])
    }

    /// Whether the machine works on this thread. It does not on copies made for an account, nor on
    /// threads that were deleted.
    pub(crate) fn is_retired(&self, thread: &str) -> Result<bool, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM account_copies WHERE copy_id = ?1)
                 OR EXISTS (SELECT 1 FROM thread_deletions WHERE thread_id = ?1)",
            params![thread],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn put_unsent_blobs(&self, thread: &str, blobs: &[String]) -> Result<(), StoreError> {
        for blob in blobs {
            self.change("INSERT OR IGNORE INTO unsent_blobs VALUES (?1, ?2)", params![thread, blob])?;
        }
        Ok(())
    }

    pub(crate) fn unsent_blobs(&self) -> Result<Vec<(String, String)>, StoreError> {
        self.pairs("SELECT thread_id, blob FROM unsent_blobs")
    }

    pub(crate) fn remove_unsent_blob(&self, thread: &str, blob: &str) -> Result<(), StoreError> {
        self.change("DELETE FROM unsent_blobs WHERE thread_id = ?1 AND blob = ?2", params![thread, blob])
    }

    pub(crate) fn put_granted_key(&self, scope: &str, recipient: &str) -> Result<(), StoreError> {
        self.change("INSERT OR IGNORE INTO granted_keys VALUES (?1, ?2)", params![scope, recipient])
    }

    pub(crate) fn granted_keys(&self) -> Result<HashSet<(String, String)>, StoreError> {
        Ok(self.pairs("SELECT scope, recipient FROM granted_keys")?.into_iter().collect())
    }

    pub(crate) fn remove_granted_key(&self, scope: &str, recipient: &str) -> Result<(), StoreError> {
        self.change("DELETE FROM granted_keys WHERE scope = ?1 AND recipient = ?2", params![scope, recipient])
    }

    pub(crate) fn put_deletion(&self, deletion: &Deletion) -> Result<(), StoreError> {
        self.change(
            "INSERT OR IGNORE INTO thread_deletions (thread_id, account, remote, nonce) VALUES (?1, ?2, ?3, ?4)",
            params![
                deletion.thread,
                deletion.account,
                deletion.route == DirectRouteTarget::Remote,
                deletion.nonce
            ],
        )
    }

    pub(crate) fn save_deletion_marker(&self, thread: &str, marker: &str) -> Result<(), StoreError> {
        self.change("UPDATE thread_deletions SET marker = ?2 WHERE thread_id = ?1", params![thread, marker])
    }

    pub(crate) fn deletion(&self, thread: &str) -> Result<Option<Deletion>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT thread_id, account, remote, nonce, marker FROM thread_deletions WHERE thread_id = ?1 AND done = 0",
                params![thread],
                deletion,
            )
            .optional()?)
    }

    pub(crate) fn deletions(&self) -> Result<Vec<Deletion>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT thread_id, account, remote, nonce, marker FROM thread_deletions WHERE done = 0")?;
        let rows = stmt.query_map([], deletion)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Erases a deleted thread. The row in `thread_deletions` stays: a grant or command that arrives
    /// late must not bring the thread back.
    pub(crate) fn erase_thread(&self, thread: &str) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        conn.pragma_update(None, "secure_delete", true)?;
        let tx = conn.transaction()?;
        for sql in [
            "DELETE FROM uplink_outbox WHERE thread_id = ?1",
            "DELETE FROM uplink_cursor WHERE thread_id = ?1",
            "DELETE FROM uplink_grants WHERE scope = ?1",
            "DELETE FROM granted_keys WHERE scope = ?1",
            "DELETE FROM unsent_blobs WHERE thread_id = ?1",
            "DELETE FROM records WHERE thread_id = ?1",
            "DELETE FROM threads WHERE thread_id = ?1",
            "UPDATE thread_deletions SET done = 1 WHERE thread_id = ?1",
        ] {
            tx.execute(sql, params![thread])?;
        }
        tx.commit()?;
        Ok(conn.pragma_update(None, "secure_delete", false)?)
    }

    /// Whether the account relay still lacks records of the thread.
    pub(crate) fn has_unsent_records(&self, thread: &str) -> Result<bool, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM uplink_outbox WHERE thread_id = ?1)",
            params![thread],
            |r| r.get(0),
        )?)
    }
}
