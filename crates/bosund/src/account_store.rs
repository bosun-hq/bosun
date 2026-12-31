//! What the event store keeps about an account besides records: copies of local threads, files on their
//! way to the account, devices that hold thread keys, and deletions in progress.

use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;

use crate::files::StoredRefEntry;
use crate::kept_threads::Kept;
use crate::protocol::RuntimeId;
use crate::store::{EventStore, StoreError, StoredRecord};
use crate::thread_ops::LimitState;
use crate::upgrade::DirectRouteTarget;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS account_copies (
  copy_id  TEXT PRIMARY KEY,
  original TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS kept_threads (
  thread_id    TEXT PRIMARY KEY,
  origin       TEXT NOT NULL,
  thread_epoch INTEGER NOT NULL DEFAULT 0,
  thread_seq   INTEGER NOT NULL DEFAULT 0,
  origin_epoch INTEGER NOT NULL DEFAULT 0,
  origin_seq   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS copy_snapshots (
  copy_id TEXT NOT NULL,
  epoch   INTEGER NOT NULL,
  PRIMARY KEY (copy_id, epoch)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unsent_blobs (
  thread_id TEXT NOT NULL,
  blob      TEXT NOT NULL,
  PRIMARY KEY (thread_id, blob)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS granted_keys (
  scope     TEXT NOT NULL,
  key_id    TEXT NOT NULL,
  recipient TEXT NOT NULL,
  PRIMARY KEY (scope, key_id, recipient)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_deletions (
  thread_id TEXT PRIMARY KEY,
  account   TEXT NOT NULL,
  remote    INTEGER NOT NULL,
  nonce     TEXT NOT NULL,
  marker    TEXT,
  done      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_pauses (
  thread_id TEXT PRIMARY KEY,
  run       TEXT NOT NULL,
  state     TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_forks (
  thread_id TEXT PRIMARY KEY,
  intent    TEXT NOT NULL,
  seed      TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_refs (
  ref_id    TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  record    TEXT NOT NULL,
  root      TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS native_history_consent (
  account TEXT NOT NULL,
  device  TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  PRIMARY KEY (account, device)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS native_imports (
  account TEXT NOT NULL,
  runtime TEXT NOT NULL,
  session TEXT NOT NULL,
  import  TEXT NOT NULL,
  PRIMARY KEY (account, runtime, session)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS native_continuations (
  thread_id TEXT PRIMARY KEY,
  state     TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS context_usages (
  thread_id TEXT PRIMARY KEY,
  usage     TEXT NOT NULL
) WITHOUT ROWID;";

/// A conversation from outside Bosun that this machine published as a read-only thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct NativeImport {
    pub(crate) runtime: RuntimeId,
    pub(crate) session: String,
    pub(crate) thread: String,
    /// Lines of its file that are published, and what they contained.
    pub(crate) through: usize,
    pub(crate) digest: String,
    pub(crate) records: usize,
    pub(crate) cwd: Option<PathBuf>,
    pub(crate) project: Option<String>,
    /// The proposed project it is listed under, until the person adds one.
    pub(crate) candidate: Option<String>,
}

/// Recipients by `(thread, key id)`.
pub(crate) type GrantedKeys = HashMap<(String, String), HashSet<String>>;

/// What the first turn of a fork carries, until the runtime has it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ForkSeed {
    pub(crate) text: String,
    pub(crate) attempt: Option<SeedAttempt>,
}

/// The turn that carried a fork's excerpt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SeedAttempt {
    pub(crate) id: String,
    pub(crate) item: String,
    pub(crate) run: String,
    /// The turn is over and nothing shows whether the runtime got the excerpt.
    pub(crate) uncertain: bool,
}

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

    /// Whether an account got a copy of this thread that is not `copy`.
    pub(crate) fn is_copied_elsewhere(&self, original: &str, copy: &str) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM account_copies WHERE original = ?1)
                AND NOT EXISTS (SELECT 1 FROM account_copies WHERE original = ?1 AND copy_id = ?2)",
        )?;
        Ok(stmt.query_row(params![original, copy], |r| r.get(0))?)
    }

    pub(crate) fn put_kept_thread(&self, thread: &str, origin: &str) -> Result<(), StoreError> {
        self.change("INSERT OR IGNORE INTO kept_threads (thread_id, origin) VALUES (?1, ?2)", params![thread, origin])
    }

    pub(crate) fn kept_threads(&self) -> Result<Vec<Kept>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, origin, thread_epoch, thread_seq, origin_epoch, origin_seq FROM kept_threads",
        )?;
        let rows = stmt.query_map([], |r| {
            let at = |epoch, seq| Ok::<_, rusqlite::Error>((r.get::<_, i64>(epoch)? as u64, r.get::<_, i64>(seq)? as u64));
            Ok(Kept { thread: r.get(0)?, origin: r.get(1)?, thread_at: at(2, 3)?, origin_at: at(4, 5)? })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn kept_thread(&self, thread: &str) -> Result<Option<Kept>, StoreError> {
        Ok(self.kept_threads()?.into_iter().find(|kept| kept.thread == thread))
    }

    /// Both have the same conversation up to these positions. Either of them may be the copy.
    pub(crate) fn move_kept_thread(
        &self,
        (a, a_at): (&str, (u64, u64)),
        (b, b_at): (&str, (u64, u64)),
    ) -> Result<(), StoreError> {
        for ((thread, thread_at), (origin, origin_at)) in [((a, a_at), (b, b_at)), ((b, b_at), (a, a_at))] {
            self.change(
                "UPDATE kept_threads SET thread_epoch = ?3, thread_seq = ?4, origin_epoch = ?5, origin_seq = ?6
                 WHERE thread_id = ?1 AND origin = ?2",
                params![
                    thread, origin, thread_at.0 as i64, thread_at.1 as i64, origin_at.0 as i64, origin_at.1 as i64
                ],
            )?;
        }
        Ok(())
    }

    /// What an earlier copy had on its own is in the current one now.
    pub(crate) fn forget_kept_news(&self, thread: &str) -> Result<(), StoreError> {
        self.change(
            "UPDATE kept_threads SET (thread_epoch, thread_seq) =
               (SELECT epoch, seq FROM records WHERE thread_id = ?1 ORDER BY epoch DESC, seq DESC LIMIT 1)
             WHERE thread_id = ?1 AND EXISTS (SELECT 1 FROM records WHERE thread_id = ?1)",
            params![thread],
        )
    }

    /// The runtime's session goes on in whichever thread was used last.
    pub(crate) fn take_native_session(&self, from: &str, to: &str) -> Result<(), StoreError> {
        self.change(
            "UPDATE threads SET (native_session_id, session_payer) =
               (SELECT native_session_id, session_payer FROM threads WHERE thread_id = ?1)
             WHERE thread_id = ?2 AND runtime = (SELECT runtime FROM threads WHERE thread_id = ?1)",
            params![from, to],
        )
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

    /// Epochs of a copy that a snapshot opened. They keep the key of the epoch before.
    pub(crate) fn copy_snapshots(&self, copy: &str) -> Result<BTreeSet<u64>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT epoch FROM copy_snapshots WHERE copy_id = ?1")?;
        let rows = stmt.query_map(params![copy], |r| Ok(r.get::<_, i64>(0)? as u64))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn put_copy_snapshot(&self, copy: &str, epoch: u64) -> Result<(), StoreError> {
        self.change("INSERT OR IGNORE INTO copy_snapshots VALUES (?1, ?2)", params![copy, epoch as i64])
    }

    pub(crate) fn remove_copy_snapshot(&self, copy: &str, epoch: u64) -> Result<(), StoreError> {
        self.change("DELETE FROM copy_snapshots WHERE copy_id = ?1 AND epoch = ?2", params![copy, epoch as i64])
    }

    /// When the first record of an epoch was written.
    pub(crate) fn opened_at(&self, thread: &str, epoch: u64) -> Result<Option<i64>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let sql = "SELECT appended_at FROM records WHERE thread_id = ?1 AND epoch = ?2 AND seq = 1";
        Ok(conn.query_row(sql, params![thread, epoch as i64], |r| r.get(0)).optional()?)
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

    /// Threads that wait for a usage limit, with the paused run and the state as JSON.
    pub(crate) fn pauses(&self) -> Result<Vec<(String, String, String)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT thread_id, run, state FROM thread_pauses")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn put_pause(&self, thread: &str, pause: Option<(&str, &LimitState)>) -> Result<(), StoreError> {
        match pause {
            None => self.change("DELETE FROM thread_pauses WHERE thread_id = ?1", params![thread]),
            Some((run, state)) => self.change(
                "INSERT OR REPLACE INTO thread_pauses VALUES (?1, ?2, ?3)",
                params![thread, run, serde_json::to_string(state)?],
            ),
        }
    }

    pub(crate) fn put_fork(&self, thread: &str, intent: &str, seed: &ForkSeed) -> Result<(), StoreError> {
        self.change(
            "INSERT OR REPLACE INTO thread_forks VALUES (?1, ?2, ?3)",
            params![thread, intent, serde_json::to_string(seed)?],
        )
    }

    pub(crate) fn fork_intent(&self, thread: &str) -> Result<Option<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT intent FROM thread_forks WHERE thread_id = ?1")?;
        Ok(stmt.query_row(params![thread], |r| r.get(0)).optional()?)
    }

    pub(crate) fn fork_seed(&self, thread: &str) -> Result<Option<ForkSeed>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT seed FROM thread_forks WHERE thread_id = ?1")?;
        let seed: Option<Option<String>> = stmt.query_row(params![thread], |r| r.get(0)).optional()?;
        Ok(seed.flatten().map(|seed| serde_json::from_str(&seed)).transpose()?)
    }

    pub(crate) fn put_fork_seed(&self, thread: &str, seed: Option<&ForkSeed>) -> Result<(), StoreError> {
        let seed = seed.map(serde_json::to_string).transpose()?;
        self.change("UPDATE thread_forks SET seed = ?2 WHERE thread_id = ?1", params![thread, seed])
    }

    pub(crate) fn allows_native_history(&self, account: &str, device: &str) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        let sql = "SELECT enabled FROM native_history_consent WHERE account = ?1 AND device = ?2";
        Ok(conn.query_row(sql, params![account, device], |r| r.get(0)).optional()?.unwrap_or(false))
    }

    pub(crate) fn allow_native_history(&self, account: &str, device: &str, enabled: bool) -> Result<(), StoreError> {
        self.change("INSERT OR REPLACE INTO native_history_consent VALUES (?1, ?2, ?3)", params![account, device, enabled])
    }

    pub(crate) fn native_imports(&self, account: &str) -> Result<Vec<NativeImport>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT import FROM native_imports WHERE account = ?1")?;
        let rows = stmt.query_map(params![account], |r| r.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub(crate) fn put_native_import(&self, account: &str, import: &NativeImport) -> Result<(), StoreError> {
        self.change(
            "INSERT OR REPLACE INTO native_imports VALUES (?1, ?2, ?3, ?4)",
            params![account, import.runtime.as_str(), import.session, serde_json::to_string(import)?],
        )
    }

    /// The session that the first turn of this thread branches off, as JSON.
    pub(crate) fn native_continuation(&self, thread: &str) -> Result<Option<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let sql = "SELECT state FROM native_continuations WHERE thread_id = ?1";
        Ok(conn.query_row(sql, params![thread], |r| r.get(0)).optional()?)
    }

    pub(crate) fn put_native_continuation(&self, thread: &str, state: &str) -> Result<(), StoreError> {
        self.change("INSERT OR REPLACE INTO native_continuations VALUES (?1, ?2)", params![thread, state])
    }

    pub(crate) fn context_usages(&self) -> Result<HashMap<String, Value>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT thread_id, usage FROM context_usages")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))?;
        rows.map(|row| row.map(|(thread, usage)| (thread, serde_json::from_str(&usage).unwrap_or_default())))
            .collect::<rusqlite::Result<_>>()
            .map_err(StoreError::from)
    }

    pub(crate) fn put_context_usage(&self, thread: &str, usage: &Value) -> Result<(), StoreError> {
        self.change("INSERT OR REPLACE INTO context_usages VALUES (?1, ?2)", params![thread, usage.to_string()])
    }

    /// Native sessions that this machine's threads run in.
    pub(crate) fn own_native_sessions(&self) -> Result<HashSet<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT native_session_id FROM threads WHERE native_session_id IS NOT NULL")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Whether the runtime answered in this run.
    pub(crate) fn run_has_output(&self, thread: &str, run: &str) -> Result<bool, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM records WHERE thread_id = ?1
             AND json_extract(payload_json, '$.run') = ?2
             AND json_extract(payload_json, '$.kind') NOT IN ('run', 'run_progress', 'user_message', 'error', 'notice'))",
            params![thread, run],
            |r| r.get(0),
        )?)
    }

    /// The files of a thread's artifacts and of its last snapshot that the account server keeps.
    pub(crate) fn artifact_blobs(&self, thread: &str) -> Result<Vec<String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT json_extract(payload_json, '$.item'), json_extract(payload_json, '$.data.blob') FROM records
             WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') = 'artifact'
             AND json_extract(payload_json, '$.data.storageId') IS NULL ORDER BY epoch, seq",
        )?;
        let rows = stmt.query_map(params![thread], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let latest: HashMap<String, Option<String>> = rows.collect::<rusqlite::Result<_>>()?;
        let mut parts = conn.prepare(
            "SELECT json_extract(part.value, '$.blob') FROM
               (SELECT payload_json FROM records WHERE thread_id = ?1 AND epoch > 0 AND seq = 1
                AND json_extract(payload_json, '$.data.state.carry') IS NULL ORDER BY epoch DESC LIMIT 1) AS opener,
               json_each(json_array(json_extract(payload_json, '$.data.state.parts'),
                 json_extract(payload_json, '$.data.meta.parts'))) AS list, json_each(list.value) AS part
             WHERE json_extract(part.value, '$.storageId') IS NULL",
        )?;
        let parts = parts.query_map(params![thread], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(latest.into_values().flatten().chain(parts).collect())
    }

    /// The files of the artifacts that a thread shows, unless they are in the user's own storage.
    pub(crate) fn artifact_files(&self, thread: &str) -> Result<Vec<Value>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT json_extract(payload_json, '$.item'), json_extract(payload_json, '$.data') FROM records
             WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') = 'artifact' ORDER BY epoch, seq",
        )?;
        let rows = stmt.query_map(params![thread], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let latest: HashMap<String, String> = rows.collect::<rusqlite::Result<_>>()?;
        let files = latest.into_values().map(|data| serde_json::from_str::<Value>(&data)).collect::<Result<Vec<_>, _>>()?;
        Ok(files.into_iter().filter(|data| data["blob"].is_string() && data["storageId"].is_null()).collect())
    }

    pub(crate) fn latest_run(&self, thread: &str) -> Result<Option<String>, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT json_extract(payload_json, '$.item') FROM records
             WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') = 'run' ORDER BY epoch DESC, seq DESC LIMIT 1",
            params![thread],
            |r| r.get(0),
        ).optional()?)
    }

    pub(crate) fn forget_native_session(&self, thread: &str) -> Result<(), StoreError> {
        self.change(crate::store::DROP_PARKED, params![thread])?;
        self.change("UPDATE threads SET native_session_id = NULL, session_payer = NULL WHERE thread_id = ?1", params![thread])
    }

    pub(crate) fn put_reference(&self, id: &str, entry: &StoredRefEntry) -> Result<(), StoreError> {
        let root = entry.root.as_ref().map(|root| root.to_string_lossy());
        self.change(
            "INSERT OR REPLACE INTO thread_refs VALUES (?1, ?2, ?3, ?4)",
            params![id, entry.thread, entry.record.to_string(), root],
        )
    }

    pub(crate) fn reference(&self, id: &str) -> Result<Option<StoredRefEntry>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let sql = "SELECT thread_id, record, root FROM thread_refs WHERE ref_id = ?1";
        let row = conn.query_row(sql, params![id], |r| {
            Ok(StoredRefEntry {
                thread: r.get(0)?,
                record: serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or_default(),
                root: r.get::<_, Option<String>>(2)?.map(Into::into),
            })
        });
        Ok(row.optional()?)
    }

    pub(crate) fn put_granted_key(&self, scope: &str, key: &str, recipient: &str) -> Result<(), StoreError> {
        self.change("INSERT OR IGNORE INTO granted_keys VALUES (?1, ?2, ?3)", params![scope, key, recipient])
    }

    pub(crate) fn remove_granted_key(&self, scope: &str, key: &str, recipient: &str) -> Result<(), StoreError> {
        self.change(
            "DELETE FROM granted_keys WHERE scope = ?1 AND key_id = ?2 AND recipient = ?3",
            params![scope, key, recipient],
        )
    }

    /// Who was sent which key, by thread and key id.
    pub(crate) fn granted_keys(&self) -> Result<GrantedKeys, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT scope, key_id, recipient FROM granted_keys")?;
        let mut rows = stmt.query([])?;
        let mut granted = GrantedKeys::new();
        while let Some(row) = rows.next()? {
            granted.entry((row.get(0)?, row.get(1)?)).or_default().insert(row.get(2)?);
        }
        Ok(granted)
    }

    /// Number of records without the ones that only open an epoch. A thread and its copy have the same
    /// content, but not always the same epochs.
    pub(crate) fn content_count(&self, thread: &str) -> Result<u64, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT count(*) FROM records WHERE thread_id = ?1 AND NOT (epoch > 0 AND seq = 1)",
            params![thread],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// How many of those records there are up to a position.
    pub(crate) fn content_index(&self, thread: &str, (epoch, seq): (u64, u64)) -> Result<u64, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT count(*) FROM records WHERE thread_id = ?1 AND NOT (epoch > 0 AND seq = 1)
             AND (epoch, seq) <= (?2, ?3)",
            params![thread, epoch as i64, seq as i64],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    pub(crate) fn item_count(&self, thread: &str) -> Result<u64, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT count(DISTINCT json_extract(payload_json, '$.item')) FROM records
             WHERE thread_id = ?1 AND json_extract(payload_json, '$.kind') != 'snapshot'",
            params![thread],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// Position of the `n`th of those records, counted from 1.
    pub(crate) fn content_position(&self, thread: &str, n: u64) -> Result<Option<(u64, u64)>, StoreError> {
        if n == 0 {
            return Ok(Some((0, 0)));
        }
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT epoch, seq FROM records WHERE thread_id = ?1 AND NOT (epoch > 0 AND seq = 1)
                 ORDER BY epoch, seq LIMIT 1 OFFSET ?2",
                params![thread, n as i64 - 1],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
            )
            .optional()?)
    }

    /// Records after a position, across epochs.
    pub(crate) fn records_after(
        &self,
        thread: &str,
        (epoch, seq): (u64, u64),
        limit: usize,
    ) -> Result<Vec<StoredRecord>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, epoch, seq, record_hash, payload_json, appended_at FROM records
             WHERE thread_id = ?1 AND (epoch, seq) > (?2, ?3) ORDER BY epoch, seq LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![thread, epoch as i64, seq as i64, limit as i64], |r| {
            Ok(StoredRecord {
                thread_id: r.get(0)?,
                epoch: r.get::<_, i64>(1)? as u64,
                seq: r.get::<_, i64>(2)? as u64,
                record_hash: r.get(3)?,
                payload_json: r.get(4)?,
                appended_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn put_deletions(&self, deletions: &[Deletion]) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for deletion in deletions {
            tx.execute(
                "INSERT OR IGNORE INTO thread_deletions (thread_id, account, remote, nonce) VALUES (?1, ?2, ?3, ?4)",
                params![
                    deletion.thread,
                    deletion.account,
                    deletion.route == DirectRouteTarget::Remote,
                    deletion.nonce
                ],
            )?;
        }
        Ok(tx.commit()?)
    }

    pub(crate) fn was_deleted(&self, thread: &str) -> Result<bool, StoreError> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM thread_deletions WHERE thread_id = ?1)",
            params![thread],
            |r| r.get(0),
        )?)
    }

    /// The threads of the subtasks that a thread started on other machines, with their machines.
    /// Every attempt had a card.
    pub(crate) fn children_elsewhere(&self, thread: &str, here: &str) -> Result<Vec<(String, String)>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT json_extract(payload_json, '$.data.childThread'), json_extract(payload_json, '$.data.target.machine')
             FROM records WHERE thread_id = ?1 AND instr(payload_json, 'childThread') > 0
               AND json_extract(payload_json, '$.kind') = 'task'
               AND json_type(payload_json, '$.data.childThread') = 'text'
               AND json_extract(payload_json, '$.data.target.machine') <> ?2",
        )?;
        let rows = stmt.query_map(params![thread, here], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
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
        crate::s3_deletes::queue_in(&tx, thread, None)?;
        for sql in [
            "DELETE FROM uplink_outbox WHERE thread_id = ?1",
            "DELETE FROM uplink_cursor WHERE thread_id = ?1",
            "DELETE FROM uplink_grants WHERE scope = ?1",
            "DELETE FROM granted_keys WHERE scope = ?1",
            "DELETE FROM unsent_blobs WHERE thread_id = ?1",
            "DELETE FROM copy_snapshots WHERE copy_id = ?1",
            "DELETE FROM kept_threads WHERE thread_id = ?1",
            // With the passages that its parent shared with it.
            "DELETE FROM thread_refs WHERE thread_id = ?1 OR substr(ref_id, 1, length(?1) + 1) = ?1 || '/'",
            "DELETE FROM thread_pauses WHERE thread_id = ?1",
            "DELETE FROM thread_forks WHERE thread_id = ?1",
            "DELETE FROM native_continuations WHERE thread_id = ?1",
            "DELETE FROM context_usages WHERE thread_id = ?1",
            "DELETE FROM parked_sessions WHERE thread_id = ?1",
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
