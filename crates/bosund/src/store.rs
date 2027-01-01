//! SQLite WAL persistence with strict low-RSS memory caps for `eventlog.sqlite`,
//! `queue.sqlite`, and `usage.sqlite`.
//!
//! Every connection enforces:
//! - `PRAGMA journal_mode = WAL`
//! - `PRAGMA cache_size = -8000` (8 MiB cap)
//! - `PRAGMA journal_size_limit = 33554432` (32 MiB WAL cap)
//! - Explicit `wal_checkpoint(TRUNCATE)` support

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use thiserror::Error;

use crate::config::BosunPaths;
use crate::crypto::{base32_encode, random_bytes};
use crate::project_context::SeenContext;
use crate::thread_brief::SeenBrief;
use crate::protocol::{
    QueueAck, QueueItem, QueueStatus, QueueVia, RuntimeId, RuntimeLimitSummary, RuntimeModel,
    RuntimeQuotaGroup,
};

pub const SQLITE_CACHE_SIZE_KIB: i64 = -8000;
pub const SQLITE_JOURNAL_SIZE_LIMIT_BYTES: i64 = 33_554_432;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[source] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("append conflict on {thread}: expected {expected}, got {actual}")]
    AppendConflict {
        thread: String,
        expected: String,
        actual: String,
    },
    #[error("queue item not found: {0}")]
    QueueItemNotFound(String),
    #[error("queue item is not editable in status {0}")]
    QueueItemBusy(String),
}

/// When a write last found no room, in milliseconds.
static NO_ROOM_AT: AtomicI64 = AtomicI64::new(0);

impl From<rusqlite::Error> for StoreError {
    fn from(err: rusqlite::Error) -> Self {
        let err = Self::Sqlite(err);
        if err.is_full() {
            NO_ROOM_AT.store(now_ms(), Ordering::Relaxed);
        }
        err
    }
}

impl StoreError {
    /// The disk has no room for it.
    pub(crate) fn is_full(&self) -> bool {
        matches!(self, Self::Sqlite(err) if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull))
    }
}

/// Whether nothing more fits on the disk of `folder`. The system can still count some room as free then, so a write
/// that has just failed says it too.
pub(crate) fn disk_is_full(folder: &Path) -> bool {
    const ROOM: u64 = 1024 * 1024;
    // The tests of one process share the time.
    const JUST_NOW_MS: i64 = if cfg!(test) { 0 } else { 5_000 };
    if (0..JUST_NOW_MS).contains(&(now_ms() - NO_ROOM_AT.load(Ordering::Relaxed))) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(folder) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else { return false };
        // SAFETY: `folder` ends in a zero byte, and `stat` is a valid zeroed struct that the call fills.
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        #[allow(clippy::useless_conversion)]
        return unsafe { libc::statvfs(folder.as_ptr(), &mut stat) } == 0
            && u64::from(stat.f_bavail) * u64::from(stat.f_frsize) < ROOM;
    }
    #[cfg(not(unix))]
    {
        let _ = (folder, ROOM);
        false
    }
}

/// Whether a write found no room since `time`, in milliseconds.
pub(crate) fn disk_was_full_since(time: i64) -> bool {
    // The tests of one process share this.
    !cfg!(test) && NO_ROOM_AT.load(Ordering::Relaxed) >= time
}

pub(crate) fn configure_connection(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA cache_size = {SQLITE_CACHE_SIZE_KIB};
         PRAGMA journal_size_limit = {SQLITE_JOURNAL_SIZE_LIMIT_BYTES};
         PRAGMA temp_store = MEMORY;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;"
    ))?;
    Ok(())
}

pub(crate) fn checkpoint_truncate_conn(conn: &Connection) -> Result<(i64, i64, i64), StoreError> {
    let row = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
    })?;
    Ok(row)
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn gen_queue_id() -> String {
    let rnd = random_bytes::<10>();
    format!("q_{}", base32_encode(&rnd))
}

// ---------------------------------------------------------------------------
// 1. EventStore (`eventlog.sqlite`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHead {
    pub thread_id: String,
    pub epoch: u64,
    pub seq: u64,
    pub record_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecord {
    pub thread_id: String,
    pub epoch: u64,
    pub seq: u64,
    pub record_hash: String,
    pub payload_json: String,
    pub appended_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRow {
    pub thread_id: String,
    pub runtime: RuntimeId,
    pub native_session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A sealed record the account relay has not confirmed yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutboxRecord {
    pub(crate) epoch: u64,
    pub(crate) seq: u64,
    pub(crate) envelope: String,
}

pub struct EventStore {
    pub(crate) conn: Mutex<Connection>,
}

impl EventStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        configure_connection(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS threads (
               thread_id         TEXT PRIMARY KEY,
               runtime           TEXT NOT NULL,
               native_session_id TEXT,
               created_at        INTEGER NOT NULL,
               updated_at        INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS records (
               thread_id    TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
               epoch        INTEGER NOT NULL CHECK (epoch >= 0),
               seq          INTEGER NOT NULL CHECK (seq >= 1),
               record_hash  TEXT NOT NULL,
               payload_json TEXT NOT NULL,
               appended_at  INTEGER NOT NULL,
               PRIMARY KEY (thread_id, epoch, seq)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS uplink_outbox (
               thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
               epoch     INTEGER NOT NULL,
               seq       INTEGER NOT NULL,
               envelope  TEXT NOT NULL,
               PRIMARY KEY (thread_id, epoch, seq)
             ) WITHOUT ROWID;
             -- What the relay has confirmed lately, for an app on this computer while the relay is away.
             CREATE TABLE IF NOT EXISTS uplink_sent (
               n         INTEGER PRIMARY KEY AUTOINCREMENT,
               thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
               epoch     INTEGER NOT NULL,
               seq       INTEGER NOT NULL,
               bytes     INTEGER NOT NULL,
               envelope  TEXT NOT NULL,
               UNIQUE (thread_id, epoch, seq)
             );
             CREATE TABLE IF NOT EXISTS uplink_cursor (
               thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
               epoch     INTEGER NOT NULL,
               seq       INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS uplink_grants (
               n         INTEGER PRIMARY KEY AUTOINCREMENT,
               scope     TEXT NOT NULL,
               key_id    TEXT NOT NULL,
               recipient TEXT NOT NULL,
               envelope  TEXT NOT NULL,
               UNIQUE (scope, key_id, recipient)
             );
             CREATE TABLE IF NOT EXISTS project_context_seen (
               thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
               session   TEXT NOT NULL,
               source    TEXT NOT NULL,
               rev       INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS thread_brief_seen (
               thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
               session   TEXT NOT NULL,
               rev       INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS parked_sessions (
               thread_id         TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
               runtime           TEXT NOT NULL,
               native_session_id TEXT NOT NULL,
               session_payer     TEXT,
               epoch             INTEGER NOT NULL,
               seq               INTEGER NOT NULL,
               PRIMARY KEY (thread_id, runtime)
             ) WITHOUT ROWID;
             -- Where the latest record of each item is. The trigger also covers an older daemon that
             -- writes here after a downgrade. Threads from before it are in no `items_indexed` until
             -- `index_items` has read them.
             CREATE TABLE IF NOT EXISTS latest_items (
               thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
               item      TEXT NOT NULL,
               kind      TEXT,
               epoch     INTEGER NOT NULL,
               seq       INTEGER NOT NULL,
               PRIMARY KEY (thread_id, item)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS items_indexed (
               thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE
             ) WITHOUT ROWID;
             CREATE TRIGGER IF NOT EXISTS records_latest_item AFTER INSERT ON records
             WHEN CASE WHEN json_valid(new.payload_json) THEN json_type(new.payload_json, '$.item') END = 'text'
             BEGIN
               INSERT INTO latest_items (thread_id, item, kind, epoch, seq)
               VALUES (new.thread_id, json_extract(new.payload_json, '$.item'),
                       json_extract(new.payload_json, '$.kind'), new.epoch, new.seq)
               ON CONFLICT (thread_id, item) DO UPDATE
                 SET kind = excluded.kind, epoch = excluded.epoch, seq = excluded.seq;
               INSERT OR IGNORE INTO items_indexed SELECT new.thread_id WHERE new.epoch = 0 AND new.seq = 1;
             END;",
        )?;
        conn.execute_batch(crate::account_store::SCHEMA)?;
        conn.execute_batch(crate::s3_deletes::SCHEMA)?;
        let has_payer = conn.prepare("PRAGMA table_info(threads)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .any(|name| name.is_ok_and(|name| name == "session_payer"));
        if !has_payer {
            conn.execute("ALTER TABLE threads ADD COLUMN session_payer TEXT", [])?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn ensure_thread(
        &self,
        thread_id: &str,
        runtime: RuntimeId,
        native_session_id: Option<&str>,
    ) -> Result<(), StoreError> {
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO threads (thread_id, runtime, native_session_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(thread_id) DO UPDATE SET
               native_session_id = COALESCE(excluded.native_session_id, threads.native_session_id),
               updated_at = excluded.updated_at",
            params![thread_id, runtime.as_str(), native_session_id, ts],
        )?;
        Ok(())
    }

    pub fn get_thread(&self, thread_id: &str) -> Result<Option<ThreadRow>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT thread_id, runtime, native_session_id, created_at, updated_at
                 FROM threads WHERE thread_id = ?1",
                params![thread_id],
                |r| {
                    let rt_str: String = r.get(1)?;
                    let runtime = rt_str.parse::<RuntimeId>().unwrap_or(RuntimeId::Claude);
                    Ok(ThreadRow {
                        thread_id: r.get(0)?,
                        runtime,
                        native_session_id: r.get(2)?,
                        created_at: r.get(3)?,
                        updated_at: r.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn list_threads(&self) -> Result<Vec<ThreadRow>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, runtime, native_session_id, created_at, updated_at
             FROM threads ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let rt_str: String = r.get(1)?;
                let runtime = rt_str.parse::<RuntimeId>().unwrap_or(RuntimeId::Claude);
                Ok(ThreadRow {
                    thread_id: r.get(0)?,
                    runtime,
                    native_session_id: r.get(2)?,
                    created_at: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// SQLite answers like this when the disk is full, until there is `room` again.
    #[cfg(test)]
    pub(crate) fn fill_up(&self, room: bool) {
        let pages = if room { 1_000_000 } else { 1 };
        self.conn.lock().unwrap().query_row(&format!("PRAGMA max_page_count = {pages}"), [], |_| Ok(())).unwrap();
    }

    /// Appends a record, enforcing monotonic `(epoch, seq)` ordering per thread.
    pub fn append_record(
        &self,
        thread_id: &str,
        runtime: RuntimeId,
        epoch: u64,
        seq: u64,
        record_hash: &str,
        payload_json: &str,
    ) -> Result<ThreadHead, StoreError> {
        self.append_record_with_envelope(thread_id, runtime, epoch, seq, record_hash, payload_json, None)
    }

    /// Appends a record and, for an account-synced thread, queues its sealed envelope for the relay
    /// in the same transaction.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn append_record_with_envelope(
        &self,
        thread_id: &str,
        runtime: RuntimeId,
        epoch: u64,
        seq: u64,
        record_hash: &str,
        payload_json: &str,
        envelope: Option<&str>,
    ) -> Result<ThreadHead, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // The session of the runtime that the thread leaves knows everything up to its last turn.
        tx.execute(
            "INSERT OR REPLACE INTO parked_sessions
             SELECT t.thread_id, t.runtime, t.native_session_id, t.session_payer, r.epoch, r.seq
             FROM threads t JOIN records r ON r.thread_id = t.thread_id
             WHERE t.thread_id = ?1 AND t.runtime <> ?2 AND t.native_session_id IS NOT NULL
               AND json_extract(r.payload_json, '$.kind') = 'run'
             ORDER BY r.epoch DESC, r.seq DESC LIMIT 1",
            params![thread_id, runtime.as_str()],
        )?;
        tx.execute(
            "INSERT INTO threads (thread_id, runtime, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
               native_session_id = CASE WHEN threads.runtime = excluded.runtime
                                        THEN threads.native_session_id ELSE NULL END,
               session_payer = CASE WHEN threads.runtime = excluded.runtime
                                    THEN threads.session_payer ELSE NULL END,
               runtime = excluded.runtime,
               updated_at = excluded.updated_at",
            params![thread_id, runtime.as_str(), ts],
        )?;

        let current_head: Option<(i64, i64)> = tx
            .query_row(
                "SELECT epoch, seq FROM records
                 WHERE thread_id = ?1
                 ORDER BY epoch DESC, seq DESC
                 LIMIT 1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let valid = match current_head {
            None => seq == 1,
            Some((cur_epoch, cur_seq)) => {
                let ce = cur_epoch as u64;
                let cs = cur_seq as u64;
                (epoch == ce && seq == cs + 1) || (epoch == ce + 1 && seq == 1)
            }
        };
        if !valid {
            let expected = match current_head {
                None => "0/1".to_owned(),
                Some((ce, cs)) => format!("{ce}/{} or {}/1", cs + 1, ce + 1),
            };
            return Err(StoreError::AppendConflict {
                thread: thread_id.to_owned(),
                expected,
                actual: format!("{epoch}/{seq}"),
            });
        }

        tx.execute(
            "INSERT INTO records (thread_id, epoch, seq, record_hash, payload_json, appended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![thread_id, epoch as i64, seq as i64, record_hash, payload_json, ts],
        )?;
        if let Some(envelope) = envelope {
            tx.execute(
                "INSERT INTO uplink_outbox (thread_id, epoch, seq, envelope) VALUES (?1, ?2, ?3, ?4)",
                params![thread_id, epoch as i64, seq as i64, envelope],
            )?;
            if (epoch, seq) == (0, 1) {
                tx.execute(
                    "INSERT OR IGNORE INTO uplink_cursor (thread_id, epoch, seq) VALUES (?1, 0, 0)",
                    params![thread_id],
                )?;
            }
        }
        tx.commit()?;

        Ok(ThreadHead {
            thread_id: thread_id.to_owned(),
            epoch,
            seq,
            record_hash: record_hash.to_owned(),
        })
    }

    /// Use the first header for this runtime epoch as a durable cut. Settings
    /// edits repeat the epoch. The new user message and any queued inputs after
    /// the cut must never be copied into the history prefix. Older writers sent
    /// a "context" notice at switch time without ever delivering the context.
    pub(crate) fn pending_runtime_context(
        &self,
        thread: &str,
        epoch: u64,
        target: RuntimeId,
    ) -> Result<Option<(String, Vec<crate::protocol::RecordBody>)>, StoreError> {
        if epoch == 0 {
            return Ok(None);
        }
        let conn = self.conn.lock().unwrap();
        let delivered: bool = conn.query_row(
            "SELECT 1 FROM records WHERE thread_id = ?1
             AND json_extract(payload_json,'$.kind') = 'notice'
             AND json_extract(payload_json,'$.data.code') = 'runtime_handoff'
             AND json_extract(payload_json,'$.data.runtimeEpoch') = ?2
             AND json_extract(payload_json,'$.data.method') IN ('tagged_prefix','native')
             ORDER BY epoch DESC, seq DESC LIMIT 1",
            params![thread, epoch], |r| r.get(0),
        ).optional()?.unwrap_or(false);
        if delivered {
            return Ok(None);
        }
        let (log_epoch, seq): (i64, i64) = conn.query_row(
            "SELECT epoch, seq FROM records WHERE thread_id = ?1
             AND json_extract(payload_json,'$.kind') = 'thread'
             AND json_extract(payload_json,'$.item') = 'itm_thread'
             AND json_extract(payload_json,'$.data.runtimeEpoch') = ?2
             AND json_extract(payload_json,'$.data.runtime') = ?3
             ORDER BY epoch, seq LIMIT 1",
            params![thread, epoch, target.as_str()], |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let source: String = conn.query_row(
            "SELECT json_extract(payload_json,'$.data.runtime') FROM records
             WHERE thread_id = ?1 AND (epoch,seq) < (?2,?3)
             AND json_extract(payload_json,'$.kind') = 'thread'
             AND json_extract(payload_json,'$.item') = 'itm_thread'
             ORDER BY epoch DESC, seq DESC LIMIT 1",
            params![thread, log_epoch, seq], |r| r.get(0),
        ).optional()?.unwrap_or_else(|| "unknown".to_owned());
        // Pre-fix builds could already have successful turns in the new
        // runtime but no real handoff. Preserve those replies when recovering
        // into a fresh adapter. Never include the current unsent request.
        let (log_epoch, seq) = conn.query_row(
            "SELECT epoch,seq FROM records WHERE thread_id = ?1
             AND (epoch,seq) > (?2,?3) AND json_extract(payload_json,'$.kind') = 'run'
             AND json_extract(payload_json,'$.status') = 'completed'
             AND coalesce(json_extract(payload_json,'$.data.interrupted'),0) = 0
             ORDER BY epoch DESC, seq DESC LIMIT 1",
            params![thread, log_epoch, seq], |r| Ok((r.get::<_,i64>(0)?, r.get::<_,i64>(1)?)),
        ).optional()?.unwrap_or((log_epoch, seq));
        Ok(Some((source, history_before(&conn, thread, log_epoch, seq)?)))
    }

    /// The conversation to give a new native session of the same runtime when the thread has had
    /// turns but no session holds them any more. `item` is the message about to be sent.
    pub(crate) fn lost_session_history(
        &self,
        thread: &str,
        item: Option<&str>,
        current_run: &str,
    ) -> Result<Option<Vec<crate::protocol::RecordBody>>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let position = |r: &rusqlite::Row<'_>| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?));
        let sent = conn.query_row(
            "SELECT epoch,seq FROM records WHERE thread_id = ?1
             AND json_extract(payload_json,'$.item') = ?2 ORDER BY epoch, seq LIMIT 1",
            params![thread, item], position,
        ).optional()?.unwrap_or((i64::MAX, i64::MAX));
        let last_run = conn.query_row(
            "SELECT epoch,seq FROM records WHERE thread_id = ?1 AND (epoch,seq) < (?2,?3)
             AND json_extract(payload_json,'$.kind') = 'run'
             AND json_extract(payload_json,'$.item') <> ?4
             AND json_extract(payload_json,'$.status') <> 'running'
             ORDER BY epoch DESC, seq DESC LIMIT 1",
            params![thread, sent.0, sent.1, current_run], position,
        ).optional()?;
        let Some(last_run) = last_run else { return Ok(None) };
        let (epoch, seq) = if sent.0 == i64::MAX { last_run } else { sent };
        history_before(&conn, thread, epoch, seq).map(Some)
    }

    /// Forgets the native session, so the next turn starts a new one.
    pub fn clear_native_session(&self, thread_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(DROP_PARKED, [thread_id])?;
        conn.execute(
            "UPDATE threads SET native_session_id = NULL, session_payer = NULL, updated_at = ?2 WHERE thread_id = ?1",
            params![thread_id, now_ms()],
        )?;
        Ok(())
    }

    /// The session that `runtime` had in this thread before a switch, and the items changed since.
    pub(crate) fn parked_session(
        &self,
        thread: &str,
        runtime: RuntimeId,
    ) -> Result<Option<(String, std::collections::HashSet<String>)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let parked = conn.query_row(
            "SELECT native_session_id, session_payer, epoch, seq FROM parked_sessions WHERE thread_id = ?1 AND runtime = ?2",
            params![thread, runtime.as_str()],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)),
        ).optional()?;
        let Some((native, payer, epoch, seq)) = parked else { return Ok(None) };
        conn.execute("UPDATE threads SET session_payer = ?2 WHERE thread_id = ?1", params![thread, payer])?;
        let mut stmt = conn.prepare(
            "SELECT DISTINCT json_extract(payload_json,'$.item') FROM records WHERE thread_id = ?1 AND (epoch,seq) > (?2,?3)",
        )?;
        let since = stmt.query_map(params![thread, epoch, seq], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(Some((native, since)))
    }

    pub fn head(&self, thread_id: &str) -> Result<Option<ThreadHead>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT epoch, seq, record_hash FROM records
                 WHERE thread_id = ?1
                 ORDER BY epoch DESC, seq DESC
                 LIMIT 1",
                params![thread_id],
                |r| {
                    Ok(ThreadHead {
                        thread_id: thread_id.to_owned(),
                        epoch: r.get::<_, i64>(0)? as u64,
                        seq: r.get::<_, i64>(1)? as u64,
                        record_hash: r.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn read_records(
        &self,
        thread_id: &str,
        epoch: u64,
        after_seq: u64,
        limit: usize,
    ) -> Result<Vec<StoredRecord>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, epoch, seq, record_hash, payload_json, appended_at
             FROM records
             WHERE thread_id = ?1 AND epoch = ?2 AND seq > ?3
             ORDER BY seq ASC
             LIMIT ?4",
        )?;
        let rows = stmt
            .query_map(
                params![thread_id, epoch as i64, after_seq as i64, limit as i64],
                |r| {
                    Ok(StoredRecord {
                        thread_id: r.get(0)?,
                        epoch: r.get::<_, i64>(1)? as u64,
                        seq: r.get::<_, i64>(2)? as u64,
                        record_hash: r.get(3)?,
                        payload_json: r.get(4)?,
                        appended_at: r.get(5)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// All records of a thread in order, a page at a time.
    pub(crate) fn record_pages<'a>(
        &'a self,
        thread_id: &'a str,
    ) -> impl Iterator<Item = Result<Vec<StoredRecord>, StoreError>> + 'a {
        const PAGE: usize = 1024;
        let mut after = Some((0, 0));
        std::iter::from_fn(move || {
            let page = self.records_after(thread_id, after?, PAGE);
            after = match &page {
                Ok(records) if records.len() == PAGE => records.last().map(|r| (r.epoch, r.seq)),
                _ => None,
            };
            Some(page)
        })
    }

    /// Last record the account relay confirmed, or `None` if that was never tracked.
    pub(crate) fn uplink_cursor(&self, thread_id: &str) -> Result<Option<(u64, u64)>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT epoch, seq FROM uplink_cursor WHERE thread_id = ?1",
                params![thread_id],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
            )
            .optional()?)
    }

    /// Advances the confirmed position and drops the envelopes up to it.
    pub(crate) fn confirm_uplink(&self, thread_id: &str, (epoch, seq): (u64, u64)) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO uplink_cursor (thread_id, epoch, seq)
             SELECT thread_id, ?2, ?3 FROM threads WHERE thread_id = ?1
             ON CONFLICT (thread_id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq
             WHERE (excluded.epoch, excluded.seq) > (epoch, seq)",
            params![thread_id, epoch as i64, seq as i64],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO uplink_sent (thread_id, epoch, seq, bytes, envelope)
             SELECT thread_id, epoch, seq, length(envelope), envelope FROM uplink_outbox
             WHERE thread_id = ?1 AND (epoch, seq) <= (?2, ?3) ORDER BY epoch, seq",
            params![thread_id, epoch as i64, seq as i64],
        )?;
        tx.execute(
            "DELETE FROM uplink_outbox WHERE thread_id = ?1 AND (epoch, seq) <= (?2, ?3)",
            params![thread_id, epoch as i64, seq as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Sealed records after a position, whether the relay has them or not. The oldest may be gone.
    pub(crate) fn sealed_after(
        &self,
        thread_id: &str,
        (epoch, seq): (u64, u64),
        limit: usize,
    ) -> Result<Vec<(u64, u64, String)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT epoch, seq, envelope FROM uplink_sent WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3)
             UNION ALL
             SELECT epoch, seq, envelope FROM uplink_outbox WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3)
             ORDER BY epoch, seq LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![thread_id, epoch as i64, seq as i64, limit as i64], |r| {
            Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get(2)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Forgets the oldest sealed records that the relay has, down to `max_bytes`.
    pub(crate) fn trim_sent(&self, max_bytes: u64) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM uplink_sent WHERE n <= (
               SELECT n FROM (SELECT n, SUM(bytes) OVER (ORDER BY n DESC) AS total FROM uplink_sent)
               WHERE total > ?1 ORDER BY n DESC LIMIT 1)",
            [max_bytes as i64],
        )?;
        Ok(())
    }

    pub(crate) fn outbox_after(
        &self,
        thread_id: &str,
        (epoch, seq): (u64, u64),
        limit: usize,
    ) -> Result<Vec<OutboxRecord>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT epoch, seq, envelope FROM uplink_outbox
             WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3)
             ORDER BY epoch, seq LIMIT ?4",
        )?;
        let rows = stmt
            .query_map(params![thread_id, epoch as i64, seq as i64, limit as i64], |r| {
                Ok(OutboxRecord {
                    epoch: r.get::<_, i64>(0)? as u64,
                    seq: r.get::<_, i64>(1)? as u64,
                    envelope: r.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Sequence numbers queued after `(epoch, seq)` within the same epoch.
    pub(crate) fn outbox_seqs(&self, thread_id: &str, (epoch, seq): (u64, u64)) -> Result<HashSet<u64>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT seq FROM uplink_outbox WHERE thread_id = ?1 AND epoch = ?2 AND seq > ?3")?;
        let seqs = stmt
            .query_map(params![thread_id, epoch as i64, seq as i64], |r| r.get::<_, i64>(0))?
            .map(|seq| seq.map(|s| s as u64))
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        Ok(seqs)
    }

    /// Queues envelopes for records already in the log and updates the hashes of re-sealed ones.
    pub(crate) fn put_outbox(&self, thread_id: &str, records: &[(String, OutboxRecord)]) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for (hash, record) in records {
            tx.execute(
                "UPDATE records SET record_hash = ?1 WHERE thread_id = ?2 AND epoch = ?3 AND seq = ?4",
                params![hash, thread_id, record.epoch as i64, record.seq as i64],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO uplink_outbox (thread_id, epoch, seq, envelope) VALUES (?1, ?2, ?3, ?4)",
                params![thread_id, record.epoch as i64, record.seq as i64, record.envelope],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn outbox_threads(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT thread_id FROM uplink_outbox")?;
        let threads = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(threads)
    }

    pub(crate) fn clear_outbox(&self, thread_id: &str) -> Result<(), StoreError> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM uplink_outbox WHERE thread_id = ?1", params![thread_id])?;
        Ok(())
    }

    /// Forgets which records the account relay has, along with everything queued for it.
    pub(crate) fn forget_uplink(&self, thread_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM uplink_outbox WHERE thread_id = ?1", params![thread_id])?;
        conn.execute("DELETE FROM uplink_cursor WHERE thread_id = ?1", params![thread_id])?;
        Ok(())
    }

    pub(crate) fn put_pending_grant(
        &self,
        scope: &str,
        key: &str,
        recipient: &str,
        envelope: &str,
    ) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO uplink_grants (scope, key_id, recipient, envelope) VALUES (?1, ?2, ?3, ?4)",
            params![scope, key, recipient, envelope],
        )?;
        Ok(())
    }

    pub(crate) fn remove_pending_grant(&self, scope: &str, key: &str, recipient: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM uplink_grants WHERE scope = ?1 AND key_id = ?2 AND recipient = ?3",
            params![scope, key, recipient],
        )?;
        Ok(())
    }

    pub(crate) fn pending_grants(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT envelope FROM uplink_grants ORDER BY n")?;
        let grants = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(grants)
    }

    /// Reads a thread from before `latest_items` into it, once. Call it before taking a lock under which
    /// an item is looked up: a long thread takes a moment.
    pub(crate) fn index_items(&self, thread_id: &str) -> Result<(), StoreError> {
        const PAGE: i64 = 1000;
        let mut after = (0, 0);
        loop {
            // Released after each page, so that records can be written meanwhile.
            let mut conn = self.conn.lock().unwrap();
            let done = "SELECT EXISTS (SELECT 1 FROM items_indexed WHERE thread_id = ?1)";
            if conn.prepare_cached(done)?.query_row(params![thread_id], |r| r.get(0))? {
                return Ok(());
            }
            let tx = conn.transaction()?;
            let end: Option<(i64, i64)> = tx
                .query_row(
                    "SELECT epoch, seq FROM records WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3)
                     ORDER BY epoch, seq LIMIT 1 OFFSET ?4",
                    params![thread_id, after.0, after.1, PAGE - 1],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let last = end.unwrap_or((i64::MAX, i64::MAX));
            tx.execute(
                "INSERT INTO latest_items (thread_id, item, kind, epoch, seq)
                 SELECT thread_id, json_extract(payload_json, '$.item'), json_extract(payload_json, '$.kind'), epoch, seq
                 FROM records WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3) AND (epoch, seq) <= (?4, ?5)
                   AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.item') END = 'text'
                 ORDER BY epoch, seq
                 ON CONFLICT (thread_id, item) DO UPDATE
                   SET kind = excluded.kind, epoch = excluded.epoch, seq = excluded.seq
                   WHERE (excluded.epoch, excluded.seq) > (latest_items.epoch, latest_items.seq)",
                params![thread_id, after.0, after.1, last.0, last.1],
            )?;
            if end.is_none() {
                tx.execute(
                    "INSERT OR IGNORE INTO items_indexed SELECT thread_id FROM threads WHERE thread_id = ?1",
                    params![thread_id],
                )?;
            }
            tx.commit()?;
            match end {
                Some(end) => after = end,
                None => return Ok(()),
            }
        }
    }

    /// Returns the newest stored body of `item`, across epochs.
    pub fn latest_record_of_item(
        &self,
        thread_id: &str,
        item: &str,
    ) -> Result<Option<String>, StoreError> {
        self.index_items(thread_id)?;
        Ok(self
            .conn
            .lock()
            .unwrap()
            .prepare_cached(
                "SELECT r.payload_json FROM latest_items i CROSS JOIN records r USING (thread_id, epoch, seq)
                 WHERE i.thread_id = ?1 AND i.item = ?2",
            )?
            .query_row(params![thread_id, item], |r| r.get(0))
            .optional()?)
    }

    pub(crate) fn latest_record_of_kind(&self, thread_id: &str, kind: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT payload_json FROM records
                 WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') = ?2
                 ORDER BY epoch DESC, seq DESC LIMIT 1",
                params![thread_id, kind],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The latest record of each item of `kind`, oldest first.
    pub(crate) fn items_of_kind(&self, thread_id: &str, kind: &str) -> Result<Vec<String>, StoreError> {
        self.index_items(thread_id)?;
        let conn = self.conn.lock().unwrap();
        // A plain JOIN may be turned around to read the whole thread.
        let mut found = conn.prepare_cached(
            "SELECT r.payload_json FROM latest_items i CROSS JOIN records r USING (thread_id, epoch, seq)
             WHERE i.thread_id = ?1 AND i.kind = ?2 ORDER BY i.epoch, i.seq",
        )?;
        let rows = found.query_map(params![thread_id, kind], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Returns the status of the newest stored record of `kind`, across epochs.
    pub(crate) fn latest_status_of_kind(
        &self,
        thread_id: &str,
        kind: &str,
    ) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT json_extract(payload_json, '$.status') FROM records
                 WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') = ?2
                 ORDER BY epoch DESC, seq DESC LIMIT 1",
                params![thread_id, kind],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub(crate) fn seen_project_context(&self, thread_id: &str) -> Result<Option<SeenContext>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT session, source, rev FROM project_context_seen WHERE thread_id = ?1",
                params![thread_id],
                |r| Ok(SeenContext { session: r.get(0)?, source: r.get(1)?, rev: r.get(2)? }),
            )
            .optional()?)
    }

    pub(crate) fn set_seen_project_context(
        &self,
        thread_id: &str,
        seen: Option<&SeenContext>,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        match seen {
            None => conn.execute("DELETE FROM project_context_seen WHERE thread_id = ?1", params![thread_id])?,
            Some(seen) => conn.execute(
                "INSERT OR REPLACE INTO project_context_seen (thread_id, session, source, rev)
                 VALUES (?1, ?2, ?3, ?4)",
                params![thread_id, seen.session, seen.source, seen.rev],
            )?,
        };
        Ok(())
    }

    pub(crate) fn seen_thread_brief(&self, thread_id: &str) -> Result<Option<SeenBrief>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT session, rev FROM thread_brief_seen WHERE thread_id = ?1",
                params![thread_id],
                |r| Ok(SeenBrief { session: r.get(0)?, rev: r.get(1)? }),
            )
            .optional()?)
    }

    pub(crate) fn set_seen_thread_brief(&self, thread_id: &str, seen: Option<&SeenBrief>) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        match seen {
            None => conn.execute("DELETE FROM thread_brief_seen WHERE thread_id = ?1", params![thread_id])?,
            Some(seen) => conn.execute(
                "INSERT OR REPLACE INTO thread_brief_seen (thread_id, session, rev) VALUES (?1, ?2, ?3)",
                params![thread_id, seen.session, seen.rev],
            )?,
        };
        Ok(())
    }

    /// Returns the stored `record_hash` for a specific `(thread_id, epoch, seq)` row.
    pub fn get_record_hash(
        &self,
        thread_id: &str,
        epoch: u64,
        seq: u64,
    ) -> Result<Option<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT record_hash FROM records
                 WHERE thread_id = ?1 AND epoch = ?2 AND seq = ?3",
                params![thread_id, epoch as i64, seq as i64],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(row)
    }

    /// Updates `record_hash` (and optionally `payload_json`) for an existing `(thread_id, epoch, seq)`
    /// row when startup reconciliation re-seals an unsynced eventlog tail onto `local-relay.db`'s head.
    pub fn update_record_envelope_fields(
        &self,
        thread_id: &str,
        epoch: u64,
        seq: u64,
        record_hash: &str,
        payload_json: Option<&str>,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        if let Some(payload) = payload_json {
            conn.execute(
                "UPDATE records SET record_hash = ?1, payload_json = ?2
                 WHERE thread_id = ?3 AND epoch = ?4 AND seq = ?5",
                params![record_hash, payload, thread_id, epoch as i64, seq as i64],
            )?;
        } else {
            conn.execute(
                "UPDATE records SET record_hash = ?1
                 WHERE thread_id = ?2 AND epoch = ?3 AND seq = ?4",
                params![record_hash, thread_id, epoch as i64, seq as i64],
            )?;
        }
        Ok(())
    }

    pub fn checkpoint_truncate(&self) -> Result<(i64, i64, i64), StoreError> {
        let conn = self.conn.lock().unwrap();
        checkpoint_truncate_conn(&conn)
    }

    /// Truncates the WAL and instructs SQLite to release cached pages back to the allocator.
    pub fn shrink_memory(&self) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;")?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 2. QueueStore (`queue.sqlite`) — durable always-sendable per-thread queue
// ---------------------------------------------------------------------------

/// What becomes of a message whose turn ended with the process. The runtime may have acted on it, so
/// it is never sent twice unasked.
pub(crate) enum AfterRestart {
    Stop,
    /// The next turn goes on with the work of the interrupted one.
    Continue,
    /// It stays in the queue until the user has decided.
    Ask,
}

pub struct QueueStore {
    conn: Mutex<Connection>,
}

impl QueueStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        configure_connection(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS queue_meta (
               thread_id TEXT PRIMARY KEY,
               next_seq  INTEGER NOT NULL DEFAULT 1,
               rev       INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS message_queue (
               id           TEXT PRIMARY KEY,
               thread_id    TEXT NOT NULL,
               queue_seq    INTEGER NOT NULL,
               sort_order   INTEGER NOT NULL,
               payload_json TEXT NOT NULL,
               status       TEXT NOT NULL,
               via          TEXT NOT NULL DEFAULT 'user',
               held         INTEGER NOT NULL DEFAULT 0,
               dedup_key    TEXT,
               wake_id      TEXT,
               created_at   INTEGER NOT NULL,
               updated_at   INTEGER NOT NULL,
               UNIQUE (thread_id, queue_seq)
             );
             CREATE INDEX IF NOT EXISTS idx_message_queue_thread_status
               ON message_queue (thread_id, status, sort_order, queue_seq);",
        )?;
        Self::ensure_column(&conn, "dedup_key", "TEXT")?;
        Self::ensure_column(&conn, "wake_id", "TEXT")?;
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_message_queue_dedup
               ON message_queue (dedup_key) WHERE dedup_key IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_message_queue_wake
               ON message_queue (wake_id, status) WHERE wake_id IS NOT NULL;",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn ensure_column(conn: &Connection, col: &str, ty: &str) -> Result<(), StoreError> {
        let mut stmt = conn.prepare("PRAGMA table_info(message_queue)")?;
        let exists = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .any(|name| name == col);
        if !exists {
            conn.execute(&format!("ALTER TABLE message_queue ADD COLUMN {col} {ty}"), [])?;
        }
        Ok(())
    }

    /// Persists a message immediately and returns an instant ACK (`queue_seq`, `queue_depth`, `rev`).
    pub fn enqueue(
        &self,
        thread_id: &str,
        payload_json: &str,
        via: QueueVia,
    ) -> Result<QueueAck, StoreError> {
        self.enqueue_with_hold(thread_id, payload_json, via, false, None)
    }

    pub(crate) fn enqueue_with_hold(
        &self,
        thread_id: &str,
        payload_json: &str,
        via: QueueVia,
        held: bool,
        dedup_key: Option<&str>,
    ) -> Result<QueueAck, StoreError> {
        let ts = now_ms();
        let id = gen_queue_id();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let (seq, rev) = Self::bump_meta_tx(&tx, thread_id, true)?;
        let sort_order = seq as i64 * 1000;

        tx.execute(
            "INSERT INTO message_queue
               (id, thread_id, queue_seq, sort_order, payload_json, status, via, held, dedup_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?8, ?9, ?7, ?7)",
            params![id, thread_id, seq as i64, sort_order, payload_json, via.as_str(), ts, held, dedup_key],
        )?;

        let depth: i64 = tx.query_row(
            "SELECT COUNT(*) FROM message_queue
             WHERE thread_id = ?1 AND status IN ('queued', 'delivering')",
            params![thread_id],
            |r| r.get(0),
        )?;

        tx.commit()?;

        Ok(QueueAck {
            id,
            thread_id: thread_id.to_owned(),
            queue_seq: seq,
            queue_depth: depth as usize,
            rev,
            accepted_at: ts,
        })
    }

    /// Inserts a brand-new message directly at the head of the queue (for `steer` with fresh text).
    pub fn enqueue_at_head(
        &self,
        thread_id: &str,
        payload_json: &str,
        via: QueueVia,
        dedup_key: Option<&str>,
    ) -> Result<QueueAck, StoreError> {
        let ts = now_ms();
        let id = gen_queue_id();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let (seq, rev) = Self::bump_meta_tx(&tx, thread_id, true)?;
        let min_sort: Option<i64> = tx.query_row(
            "SELECT MIN(sort_order) FROM message_queue WHERE thread_id = ?1 AND status = 'queued'",
            params![thread_id],
            |r| r.get(0),
        )?;
        let sort_order = min_sort.map(|m| m - 1).unwrap_or(0);

        tx.execute(
            "INSERT INTO message_queue
               (id, thread_id, queue_seq, sort_order, payload_json, status, via, held, dedup_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, 0, ?8, ?7, ?7)",
            params![id, thread_id, seq as i64, sort_order, payload_json, via.as_str(), ts, dedup_key],
        )?;

        let depth: i64 = tx.query_row(
            "SELECT COUNT(*) FROM message_queue
             WHERE thread_id = ?1 AND status IN ('queued', 'delivering')",
            params![thread_id],
            |r| r.get(0),
        )?;
        tx.commit()?;

        Ok(QueueAck {
            id,
            thread_id: thread_id.to_owned(),
            queue_seq: seq,
            queue_depth: depth as usize,
            rev,
            accepted_at: ts,
        })
    }

    /// Moves an existing queued item to the head of the thread's queue (`send_now` / `to_head`).
    pub fn move_to_head(&self, thread_id: &str, item_id: &str) -> Result<QueueItem, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let status: Option<String> = tx
            .query_row(
                "SELECT status FROM message_queue WHERE id = ?1 AND thread_id = ?2",
                params![item_id, thread_id],
                |r| r.get(0),
            )
            .optional()?;
        match status.as_deref() {
            None => return Err(StoreError::QueueItemNotFound(item_id.to_owned())),
            Some("queued") => {}
            Some(other) => return Err(StoreError::QueueItemBusy(other.to_owned())),
        }

        let min_sort: i64 = tx.query_row(
            "SELECT COALESCE(MIN(sort_order), 0) FROM message_queue
             WHERE thread_id = ?1 AND status = 'queued'",
            params![thread_id],
            |r| r.get(0),
        )?;

        tx.execute(
            "UPDATE message_queue SET sort_order = ?1, held = 0, updated_at = ?2
             WHERE id = ?3 AND thread_id = ?4",
            params![min_sort - 1, ts, item_id, thread_id],
        )?;
        Self::bump_meta_tx(&tx, thread_id, false)?;

        let item = Self::get_row_tx(&tx, thread_id, item_id)?
            .ok_or_else(|| StoreError::QueueItemNotFound(item_id.to_owned()))?;
        tx.commit()?;
        Ok(item)
    }

    /// Edits the payload of a still-queued item.
    pub fn edit(
        &self,
        thread_id: &str,
        item_id: &str,
        new_payload_json: &str,
    ) -> Result<QueueItem, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let status: Option<String> = tx
            .query_row(
                "SELECT status FROM message_queue WHERE id = ?1 AND thread_id = ?2",
                params![item_id, thread_id],
                |r| r.get(0),
            )
            .optional()?;
        match status.as_deref() {
            None => return Err(StoreError::QueueItemNotFound(item_id.to_owned())),
            Some("queued") => {}
            Some(other) => return Err(StoreError::QueueItemBusy(other.to_owned())),
        }

        tx.execute(
            "UPDATE message_queue SET payload_json = ?1, updated_at = ?2
             WHERE id = ?3 AND thread_id = ?4",
            params![new_payload_json, ts, item_id, thread_id],
        )?;
        Self::bump_meta_tx(&tx, thread_id, false)?;
        let item = Self::get_row_tx(&tx, thread_id, item_id)?
            .ok_or_else(|| StoreError::QueueItemNotFound(item_id.to_owned()))?;
        tx.commit()?;
        Ok(item)
    }

    /// A native steer may have reached the model even if the RPC reply was lost.
    /// A held row survives restart but is never claimed without an explicit retry.
    pub(crate) fn set_held(&self, thread: &str, id: &str, held: bool) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if tx.execute(
            "UPDATE message_queue SET held = ?1, updated_at = ?2
             WHERE thread_id = ?3 AND id = ?4 AND status = 'queued'",
            params![held, now_ms(), thread, id],
        )? == 0 {
            return Err(StoreError::QueueItemNotFound(id.to_owned()));
        }
        Self::bump_meta_tx(&tx, thread, false)?;
        tx.commit()?;
        Ok(())
    }

    /// Removes (cancels) a queued item before delivery.
    pub fn remove(&self, thread_id: &str, item_id: &str) -> Result<QueueItem, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let item = Self::get_row_tx(&tx, thread_id, item_id)?
            .ok_or_else(|| StoreError::QueueItemNotFound(item_id.to_owned()))?;
        if item.status != QueueStatus::Queued {
            return Err(StoreError::QueueItemBusy(item.status.as_str().to_owned()));
        }

        tx.execute(
            "UPDATE message_queue SET status = 'cancelled', updated_at = ?1
             WHERE id = ?2 AND thread_id = ?3",
            params![ts, item_id, thread_id],
        )?;
        Self::bump_meta_tx(&tx, thread_id, false)?;
        let updated = Self::get_row_tx(&tx, thread_id, item_id)?.unwrap();
        tx.commit()?;
        Ok(updated)
    }

    /// Atomically enqueues a durable message with a required `dedup_key` and optional `wake_id`.
    /// If a row with `dedup_key` already exists (in any status), returns its ACK and
    /// `newly_enqueued = false` without creating a duplicate across crash/restart retries.
    pub fn enqueue_idempotent(
        &self,
        thread_id: &str,
        payload_json: &str,
        via: QueueVia,
        dedup_key: &str,
        wake_id: Option<&str>,
    ) -> Result<(QueueAck, bool), StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        if let Some((existing_id, existing_tid, existing_seq, existing_ts)) = tx
            .query_row(
                "SELECT id, thread_id, queue_seq, created_at
                 FROM message_queue WHERE dedup_key = ?1",
                params![dedup_key],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)? as u64,
                        r.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?
        {
            let rev: u64 = tx
                .query_row(
                    "SELECT rev FROM queue_meta WHERE thread_id = ?1",
                    params![existing_tid],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
                .unwrap_or(0) as u64;
            let depth: i64 = tx.query_row(
                "SELECT COUNT(*) FROM message_queue
                 WHERE thread_id = ?1 AND status IN ('queued', 'delivering')",
                params![existing_tid],
                |r| r.get(0),
            )?;
            tx.commit()?;
            return Ok((
                QueueAck {
                    id: existing_id,
                    thread_id: existing_tid,
                    queue_seq: existing_seq,
                    queue_depth: depth as usize,
                    rev,
                    accepted_at: existing_ts,
                },
                false,
            ));
        }

        let id = gen_queue_id();
        let (seq, rev) = Self::bump_meta_tx(&tx, thread_id, true)?;
        let sort_order = seq as i64 * 1000;
        tx.execute(
            "INSERT INTO message_queue
               (id, thread_id, queue_seq, sort_order, payload_json, status, via, held, dedup_key, wake_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, 0, ?7, ?8, ?9, ?9)",
            params![
                id,
                thread_id,
                seq as i64,
                sort_order,
                payload_json,
                via.as_str(),
                dedup_key,
                wake_id,
                ts,
            ],
        )?;
        let depth: i64 = tx.query_row(
            "SELECT COUNT(*) FROM message_queue
             WHERE thread_id = ?1 AND status IN ('queued', 'delivering')",
            params![thread_id],
            |r| r.get(0),
        )?;
        tx.commit()?;

        Ok((
            QueueAck {
                id,
                thread_id: thread_id.to_owned(),
                queue_seq: seq,
                queue_depth: depth as usize,
                rev,
                accepted_at: ts,
            },
            true,
        ))
    }

    /// Cancels all still-queued (not yet delivering) items associated with `wake_id`,
    /// returning the cancelled items so callers can also mark signed timeline records cancelled.
    pub fn cancel_queued_for_wake(&self, wake_id: &str) -> Result<Vec<QueueItem>, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let mut rows = {
            let mut stmt = tx.prepare(
                "SELECT id, thread_id, queue_seq, sort_order, payload_json, status, via, held, created_at, updated_at
                 FROM message_queue
                 WHERE wake_id = ?1 AND status = 'queued'
                 ORDER BY sort_order ASC, queue_seq ASC",
            )?;
            let collected = stmt
                .query_map(params![wake_id], Self::map_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        tx.execute(
            "UPDATE message_queue SET status = 'cancelled', updated_at = ?1
             WHERE wake_id = ?2 AND status = 'queued'",
            params![ts, wake_id],
        )?;

        let mut bumped = std::collections::HashSet::new();
        for item in &mut rows {
            item.status = QueueStatus::Cancelled;
            item.updated_at = ts;
            if bumped.insert(item.thread_id.clone()) {
                Self::bump_meta_tx(&tx, &item.thread_id, false)?;
            }
        }
        tx.commit()?;
        Ok(rows)
    }

    /// Counts all queue rows (any status) recorded for a given `wake_id`.
    pub fn count_for_wake(&self, wake_id: &str) -> Result<usize, StoreError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM message_queue WHERE wake_id = ?1",
            params![wake_id],
            |r| r.get(0),
        )?;
        Ok(count as usize)
    }

    /// Cancels all queued items for `thread_id`, returning the count cleared.
    pub fn clear(&self, thread_id: &str) -> Result<usize, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let changed = tx.execute(
            "UPDATE message_queue SET status = 'cancelled', updated_at = ?1
             WHERE thread_id = ?2 AND status = 'queued'",
            params![ts, thread_id],
        )?;
        if changed > 0 {
            Self::bump_meta_tx(&tx, thread_id, false)?;
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Atomically claims the next unheld queued item in FIFO `(sort_order, queue_seq)` order.
    pub fn claim_next_queued(&self, thread_id: &str) -> Result<Option<QueueItem>, StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let next_id: Option<String> = tx
            .query_row(
                "SELECT id FROM message_queue
                 WHERE thread_id = ?1 AND status = 'queued' AND held = 0
                 ORDER BY sort_order ASC, queue_seq ASC
                 LIMIT 1",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;

        let Some(id) = next_id else {
            return Ok(None);
        };

        tx.execute(
            "UPDATE message_queue SET status = 'delivering', updated_at = ?1
             WHERE id = ?2",
            params![ts, id],
        )?;
        let item = Self::get_row_tx(&tx, thread_id, &id)?;
        tx.commit()?;
        Ok(item)
    }

    /// Takes one queued item for delivery. False when it is held or no longer waiting.
    pub(crate) fn claim(&self, thread_id: &str, item_id: &str) -> Result<bool, StoreError> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE message_queue SET status = 'delivering', updated_at = ?1
             WHERE id = ?2 AND thread_id = ?3 AND status = 'queued' AND held = 0",
            params![now_ms(), item_id, thread_id],
        )?;
        Ok(changed == 1)
    }

    pub fn mark_delivered(&self, thread_id: &str, item_id: &str) -> Result<(), StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE message_queue SET status = 'delivered', updated_at = ?1
             WHERE id = ?2 AND thread_id = ?3",
            params![ts, item_id, thread_id],
        )?;
        Self::bump_meta_tx(&tx, thread_id, false)?;
        tx.commit()?;
        Ok(())
    }

    pub fn mark_failed(&self, thread_id: &str, item_id: &str) -> Result<(), StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE message_queue SET status = 'failed', updated_at = ?1
             WHERE id = ?2 AND thread_id = ?3",
            params![ts, item_id, thread_id],
        )?;
        Self::bump_meta_tx(&tx, thread_id, false)?;
        tx.commit()?;
        Ok(())
    }

    /// Re-queues an item that could not be handed off due to a transient error.
    pub fn requeue(&self, thread_id: &str, item_id: &str) -> Result<(), StoreError> {
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE message_queue SET status = 'queued', updated_at = ?1
             WHERE id = ?2 AND thread_id = ?3 AND status = 'delivering'",
            params![ts, item_id, thread_id],
        )?;
        Ok(())
    }

    /// Notes that the runtime is about to get the messages that this thread's turn took.
    pub(crate) fn mark_sent(&self, thread_id: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE message_queue SET payload_json = json_set(payload_json, '$.sent', json('true'))
             WHERE thread_id = ?1 AND status = 'delivering'",
            params![thread_id],
        )?;
        Ok(())
    }

    /// Settles messages whose turn ended with the last process.
    pub(crate) fn settle_sent(&self, after: impl Fn(&str) -> AfterRestart) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let sent: Vec<(String, String, bool)> = {
            let mut stmt = tx.prepare(
                "SELECT id, thread_id, coalesce(json_extract(payload_json, '$.continues'), 0) FROM message_queue
                 WHERE status IN ('queued', 'delivering') AND json_extract(payload_json, '$.sent')
                 ORDER BY thread_id, sort_order, queue_seq",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let mut continued = std::collections::HashSet::new();
        for (id, thread, again) in &sent {
            let sql = match after(thread) {
                AfterRestart::Ask => {
                    "UPDATE message_queue SET status = 'delivering', updated_at = ?2,
                       payload_json = json_remove(payload_json, '$.sent') WHERE id = ?1"
                }
                // Once, so work that ends the process cannot do so forever.
                AfterRestart::Continue if !again && continued.insert(thread) => {
                    "UPDATE message_queue SET status = 'delivering', updated_at = ?2,
                       payload_json = json_remove(json_set(payload_json, '$.continues', json('true')), '$.sent') WHERE id = ?1"
                }
                _ => "UPDATE message_queue SET status = 'delivered', updated_at = ?2 WHERE id = ?1",
            };
            tx.execute(sql, params![id, now_ms()])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Crash recovery on startup: resets any `'delivering'` rows left by an unclean exit
    /// back to `'queued'`, and returns the distinct thread IDs that have pending queued items.
    /// The run that such a message named is over, so its next turn gets a new one.
    pub fn recover_in_flight(&self) -> Result<(usize, Vec<String>), StoreError> {
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let reset = tx.execute(
            "UPDATE message_queue SET status = 'queued', updated_at = ?1,
               payload_json = CASE WHEN json_extract(payload_json, '$.run') IS NULL THEN payload_json
                 ELSE json_remove(json_set(payload_json, '$.signedQueue', json('true')), '$.run') END
             WHERE status = 'delivering'",
            params![ts],
        )?;
        // The process may have stopped before it published the message, so its turn publishes it.
        tx.execute(
            "UPDATE message_queue
             SET payload_json = json_remove(json_set(payload_json, '$.signedQueue', json('true')), '$.run')
             WHERE status = 'queued' AND json_extract(payload_json, '$.signedQueue') = 0",
            [],
        )?;
        let threads = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT thread_id FROM message_queue
                 WHERE status = 'queued' AND held = 0
                 ORDER BY thread_id ASC",
            )?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        tx.commit()?;
        Ok((reset, threads))
    }

    /// Lists active (`queued` + `delivering`) items in FIFO delivery order, along with `rev`.
    pub fn list_pending(&self, thread_id: &str) -> Result<(u64, Vec<QueueItem>), StoreError> {
        let conn = self.conn.lock().unwrap();
        let rev: u64 = conn
            .query_row(
                "SELECT rev FROM queue_meta WHERE thread_id = ?1",
                params![thread_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0) as u64;

        let mut stmt = conn.prepare(
            "SELECT id, thread_id, queue_seq, sort_order, payload_json, status, via, held, created_at, updated_at
             FROM message_queue
             WHERE thread_id = ?1 AND status IN ('queued', 'delivering')
             ORDER BY sort_order ASC, queue_seq ASC",
        )?;
        let items = stmt
            .query_map(params![thread_id], Self::map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((rev, items))
    }

    /// The newest row of the message `item`, whatever became of it, also from before messages had a `dedup_key`.
    pub(crate) fn last_row_of(&self, thread_id: &str, item: &str) -> Result<Option<QueueItem>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT id, thread_id, queue_seq, sort_order, payload_json, status, via, held, created_at, updated_at
                 FROM message_queue WHERE thread_id = ?1 AND json_extract(payload_json, '$.item') = ?2
                 ORDER BY queue_seq DESC LIMIT 1",
                params![thread_id, item],
                Self::map_row,
            )
            .optional()?)
    }

    /// Finds the message `item`, also after it ran or was cancelled.
    pub(crate) fn find_message(&self, thread_id: &str, item: &str) -> Result<Option<QueueItem>, StoreError> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT id, thread_id, queue_seq, sort_order, payload_json, status, via, held, created_at, updated_at
                 FROM message_queue
                 WHERE dedup_key = ?2
                    OR (thread_id = ?1 AND status IN ('queued', 'delivering') AND json_extract(payload_json, '$.item') = ?2)",
                params![thread_id, item],
                Self::map_row,
            )
            .optional()?)
    }

    pub fn depth(&self, thread_id: &str) -> Result<usize, StoreError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM message_queue
             WHERE thread_id = ?1 AND status IN ('queued', 'delivering')",
            params![thread_id],
            |r| r.get(0),
        )?;
        Ok(count as usize)
    }

    pub fn checkpoint_truncate(&self) -> Result<(i64, i64, i64), StoreError> {
        let conn = self.conn.lock().unwrap();
        checkpoint_truncate_conn(&conn)
    }

    fn bump_meta_tx(
        tx: &rusqlite::Transaction<'_>,
        thread_id: &str,
        alloc_seq: bool,
    ) -> Result<(u64, u64), StoreError> {
        let existing: Option<(i64, i64)> = tx
            .query_row(
                "SELECT next_seq, rev FROM queue_meta WHERE thread_id = ?1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (seq, next_seq, rev) = match existing {
            None => {
                let s = 1i64;
                let ns = if alloc_seq { 2 } else { 1 };
                let r = 1i64;
                tx.execute(
                    "INSERT INTO queue_meta (thread_id, next_seq, rev) VALUES (?1, ?2, ?3)",
                    params![thread_id, ns, r],
                )?;
                (s as u64, ns as u64, r as u64)
            }
            Some((cur_next, cur_rev)) => {
                let s = cur_next;
                let ns = if alloc_seq { cur_next + 1 } else { cur_next };
                let r = cur_rev + 1;
                tx.execute(
                    "UPDATE queue_meta SET next_seq = ?1, rev = ?2 WHERE thread_id = ?3",
                    params![ns, r, thread_id],
                )?;
                (s as u64, ns as u64, r as u64)
            }
        };
        let _ = next_seq;
        Ok((seq, rev))
    }

    fn get_row_tx(
        tx: &rusqlite::Transaction<'_>,
        thread_id: &str,
        item_id: &str,
    ) -> Result<Option<QueueItem>, StoreError> {
        let row = tx
            .query_row(
                "SELECT id, thread_id, queue_seq, sort_order, payload_json, status, via, held, created_at, updated_at
                 FROM message_queue WHERE id = ?1 AND thread_id = ?2",
                params![item_id, thread_id],
                Self::map_row,
            )
            .optional()?;
        Ok(row)
    }

    fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<QueueItem> {
        let status_s: String = r.get(5)?;
        let via_s: String = r.get(6)?;
        Ok(QueueItem {
            id: r.get(0)?,
            thread_id: r.get(1)?,
            queue_seq: r.get::<_, i64>(2)? as u64,
            sort_order: r.get(3)?,
            payload_json: r.get(4)?,
            status: status_s.parse().unwrap_or(QueueStatus::Queued),
            via: via_s.parse().unwrap_or(QueueVia::Other),
            held: r.get::<_, i64>(7)? != 0,
            created_at: r.get(8)?,
            updated_at: r.get(9)?,
        })
    }
}

// ---------------------------------------------------------------------------
// 3. UsageStore (`usage.sqlite`) — quota cache, cooldowns, agy circuit breaker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedQuota {
    pub runtime: RuntimeId,
    pub account_key: String,
    pub quota_groups: Vec<RuntimeQuotaGroup>,
    pub observed_at: i64,
    pub updated_at: i64,
    pub last_error: Option<String>,
    pub last_error_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyCircuitBreakerEntry {
    pub agy_version: String,
    pub tripped_at: i64,
    pub counters_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedTurnUsage {
    pub runtime: RuntimeId,
    pub thread_id: String,
    pub native_session_id: Option<String>,
    pub model: Option<String>,
    pub ts_ms: i64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub cache_write_tokens: u64,
    pub input_includes_cached: bool,
}

static NEXT_USAGE_STORE_ID: AtomicU64 = AtomicU64::new(1);

/// In place of a file time: the cached row of the file must be made again.
pub const USAGE_CACHE_READ_AGAIN: i64 = -1;

pub struct UsageStore {
    conn: Mutex<Connection>,
    store_id: u64,
    usage_cache_gen: AtomicU64,
    /// Says whether a runtime uses a gateway, whose models the person named.
    sign_ins: std::sync::OnceLock<std::sync::Arc<crate::prs::MachinePreferencesStore>>,
}

impl UsageStore {
    pub(crate) fn follow_sign_ins(&self, prefs: std::sync::Arc<crate::prs::MachinePreferencesStore>) {
        let _ = self.sign_ins.set(prefs);
    }

    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        configure_connection(&conn)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS quota_cache (
               runtime           TEXT PRIMARY KEY,
               account_key       TEXT NOT NULL,
               quota_groups_json TEXT NOT NULL,
               observed_at       INTEGER NOT NULL,
               updated_at        INTEGER NOT NULL,
               last_error        TEXT,
               last_error_at     INTEGER
             );
             CREATE TABLE IF NOT EXISTS agy_circuit_breaker (
               agy_version   TEXT PRIMARY KEY,
               tripped_at    INTEGER NOT NULL,
               counters_json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS quota_cooldown (
               runtime        TEXT PRIMARY KEY,
               last_manual_at INTEGER NOT NULL DEFAULT 0,
               last_auto_at   INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS model_catalog_cache (
               runtime     TEXT PRIMARY KEY,
               version     TEXT NOT NULL,
               models_json TEXT NOT NULL,
               updated_at  INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS limits_cache (
               runtime     TEXT PRIMARY KEY,
               limits_json TEXT NOT NULL,
               observed_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS usage_file_cache (
               path         TEXT PRIMARY KEY,
               runtime      TEXT NOT NULL,
               mtime_ns     INTEGER NOT NULL,
               size         INTEGER NOT NULL,
               zone_key     TEXT NOT NULL,
               summary_json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS usage_request_owner (
               request BLOB PRIMARY KEY,
               file    INTEGER NOT NULL,
               size    INTEGER NOT NULL DEFAULT 0
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS recorded_turn_usage (
               id                    INTEGER PRIMARY KEY AUTOINCREMENT,
               runtime               TEXT NOT NULL,
               thread_id             TEXT NOT NULL,
               native_session_id     TEXT,
               model                 TEXT,
               ts_ms                 INTEGER NOT NULL,
               input_tokens          INTEGER NOT NULL,
               output_tokens         INTEGER NOT NULL,
               cached_tokens         INTEGER NOT NULL,
               cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
               input_includes_cached INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS idx_recorded_turn_usage_rt_ts
               ON recorded_turn_usage(runtime, ts_ms);
             CREATE INDEX IF NOT EXISTS idx_usage_file_cache_zone
               ON usage_file_cache(zone_key, path);
             CREATE INDEX IF NOT EXISTS idx_recorded_turn_usage_ts
               ON recorded_turn_usage(ts_ms, id);",
        )?;
        if conn.prepare("SELECT size FROM usage_request_owner").is_err() {
            conn.execute("ALTER TABLE usage_request_owner ADD COLUMN size INTEGER NOT NULL DEFAULT 0", [])?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
            store_id: NEXT_USAGE_STORE_ID.fetch_add(1, Ordering::Relaxed),
            usage_cache_gen: AtomicU64::new(0),
            sign_ins: Default::default(),
        })
    }

    /// Monotonic `(store_id, generation)` for `usage_file_cache` mutations in this process.
    pub fn usage_file_cache_version(&self) -> (u64, u64) {
        (self.store_id, self.usage_cache_gen.load(Ordering::Acquire))
    }

    /// Saves a successful quota reading, clearing any previous transient error.
    pub fn save_quota_good(
        &self,
        runtime: RuntimeId,
        account_key: &str,
        quota_groups: &[RuntimeQuotaGroup],
        observed_at: i64,
    ) -> Result<(), StoreError> {
        let json = serde_json::to_string(quota_groups)?;
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO quota_cache
               (runtime, account_key, quota_groups_json, observed_at, updated_at, last_error, last_error_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
             ON CONFLICT(runtime) DO UPDATE SET
               account_key = excluded.account_key,
               quota_groups_json = excluded.quota_groups_json,
               observed_at = excluded.observed_at,
               updated_at = excluded.updated_at,
               last_error = NULL,
               last_error_at = NULL",
            params![runtime.as_str(), account_key, json, observed_at, ts],
        )?;
        Ok(())
    }

    /// Records a transient CLI failure WITHOUT overwriting the last good `quotaGroups`.
    pub fn record_quota_error(
        &self,
        runtime: RuntimeId,
        error: &str,
        at_ms: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let updated = conn.execute(
            "UPDATE quota_cache SET last_error = ?1, last_error_at = ?2 WHERE runtime = ?3",
            params![error, at_ms, runtime.as_str()],
        )?;
        if updated == 0 {
            conn.execute(
                "INSERT INTO quota_cache
                   (runtime, account_key, quota_groups_json, observed_at, updated_at, last_error, last_error_at)
                 VALUES (?1, 'unknown', '[]', 0, ?2, ?3, ?2)",
                params![runtime.as_str(), at_ms, error],
            )?;
        }
        Ok(())
    }

    pub fn clear_quota_error(&self, runtime: RuntimeId) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE quota_cache SET last_error = NULL, last_error_at = NULL WHERE runtime = ?1",
            params![runtime.as_str()],
        )?;
        Ok(())
    }

    pub fn load_quota(&self, runtime: RuntimeId) -> Result<Option<CachedQuota>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT account_key, quota_groups_json, observed_at, updated_at, last_error, last_error_at
                 FROM quota_cache WHERE runtime = ?1",
                params![runtime.as_str()],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<i64>>(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((account_key, json, observed_at, updated_at, last_error, last_error_at)) = row
        else {
            return Ok(None);
        };
        let quota_groups: Vec<RuntimeQuotaGroup> = serde_json::from_str(&json)?;
        Ok(Some(CachedQuota {
            runtime,
            account_key,
            quota_groups,
            observed_at,
            updated_at,
            last_error,
            last_error_at,
        }))
    }

    /// Trips the zero-turn `usage_turned` circuit breaker for a specific `agy` version.
    pub fn trip_agy_circuit_breaker(
        &self,
        agy_version: &str,
        counters_json: &str,
        at_ms: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agy_circuit_breaker (agy_version, tripped_at, counters_json)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(agy_version) DO UPDATE SET
               tripped_at = excluded.tripped_at,
               counters_json = excluded.counters_json",
            params![agy_version, at_ms, counters_json],
        )?;
        Ok(())
    }

    pub fn agy_circuit_breaker(
        &self,
        agy_version: &str,
    ) -> Result<Option<AgyCircuitBreakerEntry>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT agy_version, tripped_at, counters_json
                 FROM agy_circuit_breaker WHERE agy_version = ?1",
                params![agy_version],
                |r| {
                    Ok(AgyCircuitBreakerEntry {
                        agy_version: r.get(0)?,
                        tripped_at: r.get(1)?,
                        counters_json: r.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn last_manual_refresh_ms(&self, runtime: RuntimeId) -> Result<Option<i64>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let ts = conn
            .query_row(
                "SELECT last_manual_at FROM quota_cooldown WHERE runtime = ?1",
                params![runtime.as_str()],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .filter(|&v| v > 0);
        Ok(ts)
    }

    pub fn record_manual_refresh_ms(&self, runtime: RuntimeId, at_ms: i64) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO quota_cooldown (runtime, last_manual_at, last_auto_at)
             VALUES (?1, ?2, 0)
             ON CONFLICT(runtime) DO UPDATE SET last_manual_at = excluded.last_manual_at",
            params![runtime.as_str(), at_ms],
        )?;
        Ok(())
    }

    pub fn save_models(
        &self,
        runtime: RuntimeId,
        version: &str,
        models: &[RuntimeModel],
    ) -> Result<(), StoreError> {
        let json = serde_json::to_string(models)?;
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO model_catalog_cache (runtime, version, models_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(runtime) DO UPDATE SET
               version = excluded.version,
               models_json = excluded.models_json,
               updated_at = excluded.updated_at",
            params![runtime.as_str(), version, json, ts],
        )?;
        Ok(())
    }

    /// Saves a new list of models. Levels that it does not tell are kept from the list of the same version.
    pub(crate) fn save_models_keeping_levels(
        &self,
        runtime: RuntimeId,
        version: &str,
        models: &[RuntimeModel],
    ) -> Result<(), StoreError> {
        let mut models = models.to_vec();
        let known = self.load_models(runtime, Some(version)).ok().flatten().unwrap_or_default();
        for model in models.iter_mut().filter(|model| model.efforts.is_none() && model.no_efforts != Some(true)) {
            if let Some(known) = known.iter().find(|known| known.id == model.id) {
                model.efforts = known.efforts.clone();
                model.no_efforts = known.no_efforts;
            }
        }
        self.save_models(runtime, version, &models)
    }

    /// Notes the levels a running session reported for its model. Returns whether the list changed.
    pub(crate) fn note_model_levels(
        &self,
        runtime: RuntimeId,
        version: &str,
        model: &str,
        levels: &[crate::protocol::ModelEffort],
    ) -> bool {
        let Some(mut models) = self.load_models(runtime, Some(version)).ok().flatten() else { return false };
        let Some(entry) = models.iter_mut().find(|entry| entry.id == model) else { return false };
        crate::runtimes::catalog::set_levels(entry, levels) && self.save_models(runtime, version, &models).is_ok()
    }

    /// Another account can offer other levels, so they are read again after a sign-in.
    pub(crate) fn forget_model_levels(&self, runtime: RuntimeId, version: &str) {
        let Some(mut models) = self.load_models(runtime, Some(version)).ok().flatten() else { return };
        for model in &mut models {
            (model.efforts, model.default_effort, model.no_efforts) = (None, None, None);
        }
        let _ = self.save_models(runtime, version, &models);
    }

    pub fn load_models(
        &self,
        runtime: RuntimeId,
        expected_version: Option<&str>,
    ) -> Result<Option<Vec<RuntimeModel>>, StoreError> {
        if let Some(gateway) = self.sign_ins.get().and_then(|prefs| prefs.gateway_in_use(runtime)) {
            return Ok(Some(gateway.catalog()));
        }
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT version, models_json FROM model_catalog_cache WHERE runtime = ?1",
                params![runtime.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((ver, json)) = row else {
            return Ok(None);
        };
        if let Some(exp) = expected_version {
            if ver != exp {
                return Ok(None);
            }
        }
        let models: Vec<RuntimeModel> = serde_json::from_str(&json)?;
        if models.is_empty() {
            Ok(None)
        } else {
            Ok(Some(models))
        }
    }

    pub fn save_limits(
        &self,
        runtime: RuntimeId,
        limits: &[RuntimeLimitSummary],
        observed_at: i64,
    ) -> Result<(), StoreError> {
        self.save_bound_limits(runtime, None, limits, observed_at)
    }

    /// Saves rate limits bound strictly to the provider `account_id` (`acct_*`) that issued them.
    /// Legacy array payloads remain readable with `account_id: None` so unattributed cached rows
    /// are never silently stamped onto a different active account.
    pub fn save_bound_limits(
        &self,
        runtime: RuntimeId,
        account_id: Option<&str>,
        limits: &[RuntimeLimitSummary],
        observed_at: i64,
    ) -> Result<(), StoreError> {
        let verified_account = account_id.filter(|id| crate::usage_history::is_local_account_id(id));
        let payload = serde_json::json!({
            "v": 1,
            "accountId": verified_account,
            "limits": limits,
        });
        let json = serde_json::to_string(&payload)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO limits_cache (runtime, limits_json, observed_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(runtime) DO UPDATE SET
               limits_json = excluded.limits_json,
               observed_at = excluded.observed_at",
            params![runtime.as_str(), json, observed_at],
        )?;
        Ok(())
    }

    pub fn load_bound_limits(
        &self,
        runtime: RuntimeId,
    ) -> Result<crate::usage_history::BoundLiveLimits, StoreError> {
        let conn = self.conn.lock().unwrap();
        let row: Option<String> = conn
            .query_row(
                "SELECT limits_json FROM limits_cache WHERE runtime = ?1",
                params![runtime.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = row else {
            return Ok(crate::usage_history::BoundLiveLimits::default());
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return Ok(crate::usage_history::BoundLiveLimits::default());
        };
        if let Some(obj) = val.as_object() {
            let account_id = obj
                .get("accountId")
                .and_then(serde_json::Value::as_str)
                .filter(|id| crate::usage_history::is_local_account_id(id))
                .map(str::to_owned);
            let limits: Vec<RuntimeLimitSummary> = obj
                .get("limits")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            return Ok(crate::usage_history::BoundLiveLimits { account_id, limits });
        }
        // Legacy pre-Build-47 array format: preserve limits with `account_id: None` (unattributed).
        let limits: Vec<RuntimeLimitSummary> = serde_json::from_value(val).unwrap_or_default();
        Ok(crate::usage_history::BoundLiveLimits {
            account_id: None,
            limits,
        })
    }

    pub fn load_limits(&self, runtime: RuntimeId) -> Result<Vec<RuntimeLimitSummary>, StoreError> {
        Ok(self.load_bound_limits(runtime)?.limits)
    }

    /// Loads cached `(zone_key, mtime_ns, size)` metadata for all usage log files.
    pub fn load_usage_file_cache_meta(&self) -> Result<HashMap<String, (String, i64, u64)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT path, zone_key, mtime_ns, size FROM usage_file_cache")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, (r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)? as u64)))
        })?;
        Ok(rows.flatten().collect())
    }

    /// Says for each request whether `file` is the one that counts it. The first file to name a
    /// request keeps it, also across restarts, until that file is no longer one of `known` or a
    /// larger copy of the request turns up. Only a file that can be read again, one with a path in
    /// `known`, gives a request up. Those files are returned, and their cached rows are outdated.
    pub fn claim_usage_requests(
        &self,
        file: i64,
        requests: &[([u8; 16], u64)],
        known: &HashMap<i64, Option<String>>,
    ) -> Result<(Vec<bool>, HashSet<i64>), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut owned = Vec::with_capacity(requests.len());
        let mut losers: HashSet<i64> = HashSet::new();
        {
            let mut find = tx.prepare_cached("SELECT file, size FROM usage_request_owner WHERE request = ?1")?;
            let mut take = tx.prepare_cached("INSERT OR REPLACE INTO usage_request_owner (request, file, size) VALUES (?1, ?2, ?3)")?;
            for (request, size) in requests {
                let size = i64::try_from(*size).unwrap_or(i64::MAX);
                let owner: Option<(i64, i64)> =
                    find.query_row([request.as_slice()], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
                let is_ours = owner.is_none_or(|(owner, owner_size)| {
                    owner == file
                        || match known.get(&owner) {
                            None => true,
                            Some(None) => false,
                            Some(Some(_)) if size > owner_size => losers.insert(owner) || true,
                            Some(Some(_)) => false,
                        }
                });
                if is_ours && owner != Some((file, size)) {
                    take.execute(params![request.as_slice(), file, size])?;
                }
                owned.push(is_ours);
            }
            let mut outdate = tx.prepare_cached("UPDATE usage_file_cache SET mtime_ns = ?2 WHERE path = ?1")?;
            for path in losers.iter().filter_map(|loser| known.get(loser)?.as_ref()) {
                outdate.execute(params![path, USAGE_CACHE_READ_AGAIN])?;
            }
        }
        tx.commit()?;
        Ok((owned, losers))
    }

    /// Upserts a batch of compact per-file usage summaries in a single SQLite transaction.
    pub fn upsert_usage_file_cache_batch(
        &self,
        entries: &[(String, RuntimeId, i64, u64, &str, String)],
    ) -> Result<(), StoreError> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO usage_file_cache (path, runtime, mtime_ns, size, zone_key, summary_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(path) DO UPDATE SET
                   runtime = excluded.runtime,
                   mtime_ns = excluded.mtime_ns,
                   size = excluded.size,
                   zone_key = excluded.zone_key,
                   summary_json = excluded.summary_json",
            )?;
            for (path, runtime, mtime_ns, size, zone_key, summary_json) in entries {
                stmt.execute(params![
                    path,
                    runtime.as_str(),
                    mtime_ns,
                    *size as i64,
                    zone_key,
                    summary_json
                ])?;
            }
        }
        tx.commit()?;
        self.usage_cache_gen.fetch_add(1, Ordering::Release);
        Ok(())
    }

    /// Streams all cached per-file summaries with their path and zone key directly from SQLite
    /// without holding the full JSON map in RAM.
    pub fn for_each_usage_file_cache<F>(&self, mut on_row: F) -> Result<(), StoreError>
    where
        F: FnMut(&str, &str, RuntimeId, &str),
    {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT path, zone_key, runtime, summary_json FROM usage_file_cache")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            let zone_key: String = row.get(1)?;
            let rt_str: String = row.get(2)?;
            let summary_json: String = row.get(3)?;
            if let Ok(rt) = rt_str.parse::<RuntimeId>() {
                on_row(&path, &zone_key, rt, &summary_json);
            }
        }
        Ok(())
    }

    pub fn remove_usage_file_cache(&self, paths: &[String]) -> Result<(), StoreError> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM usage_file_cache WHERE path = ?1")?;
            for path in paths {
                stmt.execute(params![path])?;
            }
        }
        tx.commit()?;
        self.usage_cache_gen.fetch_add(1, Ordering::Release);
        Ok(())
    }

    /// Persists one recorded ACP/live turn usage row so it survives daemon restarts.
    pub fn append_recorded_turn_usage(&self, row: &PersistedTurnUsage) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO recorded_turn_usage (
               runtime, thread_id, native_session_id, model, ts_ms,
               input_tokens, output_tokens, cached_tokens, cache_write_tokens, input_includes_cached
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                row.runtime.as_str(),
                row.thread_id,
                row.native_session_id,
                row.model,
                row.ts_ms,
                row.input_tokens as i64,
                row.output_tokens as i64,
                row.cached_tokens as i64,
                row.cache_write_tokens as i64,
                if row.input_includes_cached { 1i64 } else { 0i64 },
            ],
        )?;
        Ok(())
    }

    /// Loads persisted turn usage rows at or after `since_ms` in chronological order.
    pub fn load_recorded_turn_usage(
        &self,
        since_ms: i64,
    ) -> Result<Vec<PersistedTurnUsage>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT runtime, thread_id, native_session_id, model, ts_ms,
                    input_tokens, output_tokens, cached_tokens, cache_write_tokens, input_includes_cached
             FROM recorded_turn_usage
             WHERE ts_ms >= ?1
             ORDER BY ts_ms ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![since_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
                r.get::<_, i64>(9)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows.flatten() {
            let Ok(runtime) = row.0.parse::<RuntimeId>() else {
                continue;
            };
            if row.5 < 0 || row.6 < 0 || row.7 < 0 || row.8 < 0 {
                continue;
            }
            out.push(PersistedTurnUsage {
                runtime,
                thread_id: row.1,
                native_session_id: row.2,
                model: row.3,
                ts_ms: row.4,
                input_tokens: row.5 as u64,
                output_tokens: row.6 as u64,
                cached_tokens: row.7 as u64,
                cache_write_tokens: row.8 as u64,
                input_includes_cached: row.9 != 0,
            });
        }
        Ok(out)
    }

    /// Drops persisted turn usage rows strictly older than `before_ms`.
    pub fn prune_recorded_turn_usage(&self, before_ms: i64) -> Result<usize, StoreError> {
        let conn = self.conn.lock().unwrap();
        let removed = conn.execute(
            "DELETE FROM recorded_turn_usage WHERE ts_ms < ?1",
            params![before_ms],
        )?;
        Ok(removed)
    }

    pub fn checkpoint_truncate(&self) -> Result<(i64, i64, i64), StoreError> {
        let conn = self.conn.lock().unwrap();
        checkpoint_truncate_conn(&conn)
    }

    /// Truncates the WAL and instructs SQLite to release cached pages back to the allocator.
    pub fn shrink_memory(&self) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;")?;
        Ok(())
    }
}

/// All 3 SQLite stores owned by `bosund`.
pub struct DaemonStores {
    pub events: EventStore,
    pub queue: QueueStore,
    pub usage: UsageStore,
}

impl DaemonStores {
    pub fn open(paths: &BosunPaths) -> Result<Self, StoreError> {
        Ok(Self {
            events: EventStore::open(&paths.eventlog_db)?,
            queue: QueueStore::open(&paths.queue_db)?,
            usage: UsageStore::open(&paths.usage_db)?,
        })
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        Ok(Self {
            events: EventStore::open_in_memory()?,
            queue: QueueStore::open_in_memory()?,
            usage: UsageStore::open_in_memory()?,
        })
    }

    pub fn checkpoint_all(&self) -> Result<(), StoreError> {
        let _ = self.events.checkpoint_truncate()?;
        let _ = self.queue.checkpoint_truncate()?;
        let _ = self.usage.checkpoint_truncate()?;
        Ok(())
    }
}

/// Records fit for a history prefix, in writer order, before one position in the log.
/// Forgets the session kept for the runtime that the thread uses now.
pub(crate) const DROP_PARKED: &str = "DELETE FROM parked_sessions WHERE thread_id = ?1
    AND runtime = (SELECT runtime FROM threads WHERE thread_id = ?1)";

fn history_before(
    conn: &Connection,
    thread: &str,
    log_epoch: i64,
    seq: i64,
) -> Result<Vec<crate::protocol::RecordBody>, StoreError> {
    // Never allow the record/byte limits below to hide a secret request.
    // Even later assistant messages may quote its unlabelled value.
    let secret: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM records WHERE thread_id = ?1
         AND (epoch,seq) < (?2,?3) AND json_extract(payload_json,'$.kind') = 'secret_request')",
        params![thread, log_epoch, seq], |r| r.get(0),
    )?;
    if secret {
        return Ok(Vec::new());
    }
    // Limit memory independently of thread length. Load interaction binds
    // for masking only. No reasoning, native payloads or tool output on wire.
    let mut stmt = conn.prepare(
        "SELECT payload_json FROM records WHERE thread_id = ?1
         AND (epoch,seq) < (?2,?3)
         AND json_extract(payload_json,'$.kind') IN
             ('user_message','assistant_message','command','tool_call','file_change','plan',
              'approval_request','question','plan_review')
         ORDER BY epoch DESC, seq DESC LIMIT 512",
    )?;
    let mut rows = stmt.query(params![thread, log_epoch, seq])?;
    let mut history = Vec::new();
    let mut bytes = 0;
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        bytes += raw.len();
        if bytes > 2 * 1024 * 1024 {
            break;
        }
        history.push(serde_json::from_str(&raw)?);
    }
    history.reverse();
    // Older/large interactions can lie outside that window. Read just their
    // binding keys. Fail closed on an unusually large key set.
    let mut binds = conn.prepare(
        "SELECT DISTINCT json_extract(payload_json,'$.data.bind') FROM records
         WHERE thread_id = ?1 AND (epoch,seq) < (?2,?3)
         AND json_type(payload_json,'$.data.bind') = 'text' LIMIT 1025",
    )?;
    let mut keys = binds.query(params![thread, log_epoch, seq])?;
    let mut count = 0;
    while let Some(row) = keys.next()? {
        let key: String = row.get(0)?;
        count += 1;
        if count > 1024 || key.len() > 1024 {
            return Ok(Vec::new());
        }
        history.push(crate::protocol::RecordBody {
            kind: "approval_request".into(), item: String::new(), run: None,
            ts: 0, status: "completed".into(), native: None,
            data: serde_json::json!({"bind":key}),
        });
    }
    Ok(history)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{LimitWindowKind, RuntimeQuotaWindow};
    use tempfile::tempdir;

    #[test]
    fn sqlite_wal_pragmas_and_checkpoint_work_on_disk() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path());
        paths.ensure_dirs().unwrap();
        let stores = DaemonStores::open(&paths).unwrap();

        let conn = stores.events.conn.lock().unwrap();
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        let cache: i64 = conn.query_row("PRAGMA cache_size", [], |r| r.get(0)).unwrap();
        let limit: i64 = conn
            .query_row("PRAGMA journal_size_limit", [], |r| r.get(0))
            .unwrap();
        drop(conn);

        assert_eq!(mode.to_ascii_lowercase(), "wal");
        assert_eq!(cache, SQLITE_CACHE_SIZE_KIB);
        assert_eq!(limit, SQLITE_JOURNAL_SIZE_LIMIT_BYTES);

        stores.checkpoint_all().unwrap();
    }

    #[test]
    fn items_are_found_without_reading_the_thread_also_in_an_older_database() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("test.sqlite");
        let write = |store: &EventStore, thread: &str, epoch: u64, seq: u64, item: &str, kind: &str| {
            let body = format!(r#"{{"item":"{item}","kind":"{kind}","n":{seq}}}"#);
            store.append_record(thread, RuntimeId::Codex, epoch, seq, "h", &body).unwrap();
        };
        let latest = |store: &EventStore, thread: &str, item: &str| store.latest_record_of_item(thread, item).unwrap();
        let store = EventStore::open(&db).unwrap();
        // As a daemon from before the index left it.
        store
            .conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER records_latest_item; DROP TABLE latest_items; DROP TABLE items_indexed;")
            .unwrap();
        for seq in 1..=2500 {
            write(&store, "thr_old", 0, seq, &format!("itm_{}", seq % 1200), "text");
        }
        store.append_record("thr_old", RuntimeId::Codex, 0, 2501, "h", "not json").unwrap();
        write(&store, "thr_old", 0, 2502, "itm_a", "ticket");
        drop(store);

        let store = EventStore::open(&db).unwrap();
        // Written before the older records are read.
        write(&store, "thr_old", 1, 1, "itm_7", "text");
        write(&store, "thr_new", 0, 1, "itm_b", "ticket");
        assert_eq!(latest(&store, "thr_old", "itm_7").unwrap(), r#"{"item":"itm_7","kind":"text","n":1}"#);
        assert_eq!(latest(&store, "thr_old", "itm_8").unwrap(), r#"{"item":"itm_8","kind":"text","n":2408}"#);
        assert_eq!(latest(&store, "thr_old", "itm_b"), None);
        write(&store, "thr_old", 1, 2, "itm_c", "ticket");
        write(&store, "thr_old", 1, 3, "itm_a", "ticket");
        let tickets = store.items_of_kind("thr_old", "ticket").unwrap();
        assert_eq!(tickets.len(), 2);
        assert!(tickets[0].contains("itm_c") && tickets[1].contains(r#""itm_a","kind":"ticket","n":3"#), "{tickets:?}");
        assert_eq!(store.items_of_kind("thr_new", "ticket").unwrap().len(), 1);

        let conn = store.conn.lock().unwrap();
        let indexed: i64 = conn.query_row("SELECT count(*) FROM items_indexed", [], |r| r.get(0)).unwrap();
        assert_eq!(indexed, 2);
        drop(conn);
        store.erase_thread("thr_old").unwrap();
        assert_eq!(latest(&store, "thr_old", "itm_7"), None);
    }

    #[test]
    fn runtime_handoff_survives_restart_and_only_a_matching_receipt_consumes_it() {
        use serde_json::json;
        let dir = tempdir().unwrap();
        let db = dir.path().join("test.sqlite");
        let thread = "thr_test";
        let write = |store: &EventStore, seq: u64, runtime, kind: &str, data| {
            let body = crate::protocol::RecordBody {
                kind: kind.into(),
                item: if kind == "thread" { "itm_thread".into() } else { format!("itm_{seq}") },
                ts: 0, run: None, native: None, status: "completed".into(), data,
            };
            store.append_record(thread, runtime, 0, seq, &format!("h{seq}"),
                &serde_json::to_string(&body).unwrap()).unwrap();
        };
        let c = RuntimeId::Codex;
        let a = RuntimeId::Agy;
        let store = EventStore::open(&db).unwrap();
        store.ensure_thread(thread, c, Some("codex-native")).unwrap();
        write(&store, 1, c, "thread", json!({"runtime":"codex","runtimeEpoch":0}));
        write(&store, 2, c, "approval_request", json!({"bind":"opaque-value"}));
        write(&store, 3, c, "assistant_message", json!({"text":"MARKER-7\nopaque-value"}));
        assert_eq!(store.get_thread(thread).unwrap().unwrap().native_session_id.as_deref(), Some("codex-native"));
        write(&store, 4, a, "thread", json!({"runtime":"agy","runtimeEpoch":1}));
        write(&store, 5, a, "notice", json!({"code":"runtime_handoff","runtimeEpoch":1,"method":"context"}));
        write(&store, 6, a, "user_message", json!({"text":"CURRENT-INPUT"}));
        write(&store, 7, a, "thread", json!({"runtime":"agy","runtimeEpoch":1,"effort":"high"}));
        write(&store, 8, a, "notice", json!({"code":"runtime_handoff","runtimeEpoch":0,"method":"native"}));
        drop(store);
        let store = EventStore::open(&db).unwrap();
        let row = store.get_thread(thread).unwrap().unwrap();
        assert_eq!(row.runtime, a);
        assert!(row.native_session_id.is_none());
        let (source, history) = store.pending_runtime_context(thread, 1, a).unwrap().unwrap();
        assert_eq!(source, "codex");
        let prefix = crate::runtime_handoff::excerpt(&history, &source, "agy", true);
        assert!(prefix.contains("MARKER-7"));
        assert!(!prefix.contains("opaque-value") && !prefix.contains("CURRENT-INPUT"));
        write(&store, 9, a, "assistant_message", json!({"text":"AGY-RESPONSE"}));
        write(&store, 10, a, "notice", json!({"code":"runtime_handoff","runtimeEpoch":1,"method":"tagged_prefix"}));
        assert!(store.pending_runtime_context(thread, 1, a).unwrap().is_none());
        store.ensure_thread(thread, a, Some("agy-native")).unwrap();
        write(&store, 11, c, "thread", json!({"runtime":"codex","runtimeEpoch":2}));
        assert!(store.get_thread(thread).unwrap().unwrap().native_session_id.is_none());
        let (source, history) = store.pending_runtime_context(thread, 2, c).unwrap().unwrap();
        assert_eq!(source, "agy");
        assert!(crate::runtime_handoff::excerpt(&history, &source, "codex", true).contains("AGY-RESPONSE"));
        write(&store, 12, c, "assistant_message", json!({"text":"LEGACY-RESPONSE"}));
        write(&store, 13, c, "run", json!({"runtime":"codex"}));
        write(&store, 14, c, "user_message", json!({"text":"QUEUED-TEXT"}));
        let (source, history) = store.pending_runtime_context(thread, 2, c).unwrap().unwrap();
        let recovered = crate::runtime_handoff::excerpt(&history, &source, "codex", true);
        assert!(recovered.contains("LEGACY-RESPONSE") && !recovered.contains("QUEUED-TEXT"));
        write(&store, 15, c, "secret_request", json!({"bind":"private-bind"}));
        write(&store, 16, c, "assistant_message", json!({"text":"unlabelled-value"}));
        write(&store, 17, a, "thread", json!({"runtime":"agy","runtimeEpoch":3}));
        assert!(store.pending_runtime_context(thread, 3, a).unwrap().unwrap().1.is_empty());
    }

    #[test]
    fn event_store_enforces_monotonic_epoch_seq() {
        let store = EventStore::open_in_memory().unwrap();
        let h1 = store
            .append_record("thr_1", RuntimeId::Claude, 0, 1, "hash1", r#"{"k":"a"}"#)
            .unwrap();
        assert_eq!(h1.seq, 1);

        let h2 = store
            .append_record("thr_1", RuntimeId::Claude, 0, 2, "hash2", r#"{"k":"b"}"#)
            .unwrap();
        assert_eq!(h2.seq, 2);

        // Skipping seq 3 fails
        assert!(matches!(
            store.append_record("thr_1", RuntimeId::Claude, 0, 4, "hash4", "{}"),
            Err(StoreError::AppendConflict { .. })
        ));

        // Next epoch starts at seq 1
        let h3 = store
            .append_record("thr_1", RuntimeId::Claude, 1, 1, "hash3", r#"{"k":"c"}"#)
            .unwrap();
        assert_eq!(h3.epoch, 1);
        assert_eq!(h3.seq, 1);
    }

    #[test]
    fn quota_cache_retains_last_good_across_transient_errors() {
        let usage = UsageStore::open_in_memory().unwrap();
        let groups = vec![RuntimeQuotaGroup {
            key: "gemini".into(),
            label: Some("Gemini 模型".into()),
            windows: vec![RuntimeQuotaWindow {
                window: LimitWindowKind::FiveHour,
                remaining: Some(0.85),
                reset_at: Some(1_734_018_000_000),
                observed_at: Some(1_734_000_000_000),
                limited: false,
                not_started: None,
            }],
        }];
        usage
            .save_quota_good(RuntimeId::Agy, "acct_1", &groups, 1_734_000_000_000)
            .unwrap();

        usage
            .record_quota_error(RuntimeId::Agy, "timeout", 1_734_000_060_000)
            .unwrap();

        let cached = usage.load_quota(RuntimeId::Agy).unwrap().unwrap();
        assert_eq!(cached.quota_groups, groups);
        assert_eq!(cached.last_error.as_deref(), Some("timeout"));
        assert_eq!(cached.last_error_at, Some(1_734_000_060_000));
    }

    #[test]
    fn queue_store_survives_restart_and_recovers_in_flight() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("queue.sqlite");
        {
            let q = QueueStore::open(&db_path).unwrap();
            let ack1 = q.enqueue("thr_a", r#"{"text":"first"}"#, QueueVia::User).unwrap();
            let ack2 = q.enqueue("thr_a", r#"{"text":"second"}"#, QueueVia::User).unwrap();
            assert_eq!(ack1.queue_seq, 1);
            assert_eq!(ack2.queue_seq, 2);
            assert_eq!(ack2.queue_depth, 2);

            // Simulate process dying mid-delivery of first item.
            let claimed = q.claim_next_queued("thr_a").unwrap().unwrap();
            assert_eq!(claimed.id, ack1.id);
            assert_eq!(claimed.status, QueueStatus::Delivering);
        }

        // Re-open after simulated crash.
        let q2 = QueueStore::open(&db_path).unwrap();
        let (reset, pending_threads) = q2.recover_in_flight().unwrap();
        assert_eq!(reset, 1);
        assert_eq!(pending_threads, vec!["thr_a".to_owned()]);

        let (_, items) = q2.list_pending("thr_a").unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].status, QueueStatus::Queued);
        assert_eq!(items[0].payload_json, r#"{"text":"first"}"#);
        assert_eq!(items[1].payload_json, r#"{"text":"second"}"#);
    }

    #[test]
    fn recorded_turn_usage_persists_across_restart_and_prunes_old_rows() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("usage.sqlite");
        let old_row = PersistedTurnUsage {
            runtime: RuntimeId::Agy,
            thread_id: "thr_old".into(),
            native_session_id: Some("sess_old".into()),
            model: Some("gemini-4-neon".into()),
            ts_ms: 1_700_000_000_000,
            input_tokens: 1_000,
            output_tokens: 50,
            cached_tokens: 200,
            cache_write_tokens: 0,
            input_includes_cached: true,
        };
        let recent_row = PersistedTurnUsage {
            runtime: RuntimeId::Agy,
            thread_id: "thr_new".into(),
            native_session_id: Some("sess_new".into()),
            model: Some("claude-opus-5-5-high".into()),
            ts_ms: 1_797_200_000_000,
            input_tokens: 12_780,
            output_tokens: 230,
            cached_tokens: 10_000,
            cache_write_tokens: 0,
            input_includes_cached: true,
        };
        {
            let store = UsageStore::open(&db_path).unwrap();
            store.append_recorded_turn_usage(&old_row).unwrap();
            store.append_recorded_turn_usage(&recent_row).unwrap();
        }
        let reopened = UsageStore::open(&db_path).unwrap();
        assert_eq!(reopened.load_recorded_turn_usage(0).unwrap(), vec![old_row, recent_row.clone()]);
        assert_eq!(
            reopened.prune_recorded_turn_usage(1_750_000_000_000).unwrap(),
            1
        );
        assert_eq!(
            reopened.load_recorded_turn_usage(0).unwrap(),
            vec![recent_row]
        );
    }

    #[test]
    fn bound_limits_cache_persists_account_id_and_preserves_legacy_unattributed_rows() {
        let store = UsageStore::open_in_memory().unwrap();
        let acct_a = crate::usage_history::account_id(
            RuntimeId::Codex,
            &crate::usage_history::codex_account_key("u_alpha", "ws_alpha"),
        );
        let lim = vec![RuntimeLimitSummary {
            window: LimitWindowKind::Weekly,
            remaining: Some(0.58),
            reset_at: Some(1_800_500_000_000),
            observed_at: Some(1_799_000_000_000),
            limited: false,
        }];

        // 1. Valid local account ID round-trips cleanly.
        store
            .save_bound_limits(RuntimeId::Codex, Some(&acct_a), &lim, 1_799_000_000_000)
            .unwrap();
        let loaded = store.load_bound_limits(RuntimeId::Codex).unwrap();
        assert_eq!(loaded.account_id.as_deref(), Some(acct_a.as_str()));
        assert_eq!(loaded.limits, lim);
        assert_eq!(store.load_limits(RuntimeId::Codex).unwrap(), lim);

        // 2. Non-canonical raw ID is stripped to None so unverified strings are never persisted.
        store
            .save_bound_limits(RuntimeId::Claude, Some("raw_invalid"), &lim, 1_799_000_000_000)
            .unwrap();
        let loaded_invalid = store.load_bound_limits(RuntimeId::Claude).unwrap();
        assert_eq!(loaded_invalid.account_id, None);
        assert_eq!(loaded_invalid.limits, lim);

        // 3. Legacy pre-Build-47 JSON array row loads with `account_id: None` (unattributed).
        store.save_limits(RuntimeId::Codex, &lim, 1_799_000_000_000).unwrap();
        let loaded_legacy = store.load_bound_limits(RuntimeId::Codex).unwrap();
        assert_eq!(loaded_legacy.account_id, None);
        assert_eq!(loaded_legacy.limits, lim);
    }
}
