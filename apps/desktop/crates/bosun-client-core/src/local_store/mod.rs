//! SQLCipher encrypted local store (schema v1..v7, trigram + short-gram FTS5 search,
//! durable command outbox, frame replay guard, artifact storage, and thread tombstones).

mod artifact_storage;
mod model;
mod projection;
mod schema;
mod thread_deletion;

pub use model::{
    ArtifactStorageData, ArtifactStorageWriteResult, AttachmentRecord, DirectorySnapshot,
    FrameAcceptStatus, HistoryOperation, HistoryStage, LocalStoreError, LogPosition,
    MetaReadAdmissions, MetaSync, OutboxEntry, ProjectionBatch, SearchArchiveFlag,
    SearchResultRow, StoredAttachment, StoredCursor, StoredEntity, StoredHlc, StoredMeta,
    StoredRecord, StoredThread, ThreadDeletionCommit, ThreadDeletionEntry, ThreadDeletionState,
    ThreadStateSnapshot, ThreadTombstone, TimelineAround, TimelineCursor, TimelineRow,
};

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, ffi, params};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::credentials::{CredentialKey, CredentialStore};

/// The verified grants of an account, as the engine keeps them.
pub(crate) const GRANTS_KEY: &str = "sync.grants.v0";
const PROJECTION_ACCOUNT_KEY: &str = "projection-account-v0";
const ACCOUNT_PROFILE_KEY: &str = "account-profile-v0";
/// Only the old desktop client (`apps/client`) writes this setting.
const OLD_CLIENT_IDENTITY_KEY: &str = "device-identity-v0";

/// Encrypted local projection, search index, settings, and durable command outbox.
pub struct LocalStore {
    db: Connection,
    /// Closed after the database.
    _lock: Option<StoreLock>,
}

/// Held by the one engine that uses the folder.
struct StoreLock(fs::File);

impl Drop for StoreLock {
    fn drop(&mut self) {
        // Closing the file is not enough: a process that is being started right now has a copy of it.
        let _ = self.0.unlock();
    }
}

impl LocalStore {
    /// Opens (or initializes) an encrypted SQLCipher store in `directory` using the provided `CredentialStore`.
    pub fn open(directory: &Path, creds: &dyn CredentialStore) -> Result<Self, LocalStoreError> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(directory)?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(directory)?;
        }

        let lock = lock_store(directory)?;
        let db_path = directory.join("client.sqlite");
        let existing = db_path.try_exists()?;
        let cred_key = CredentialKey::sqlcipher_key();
        let stored_key = creds.get_bytes(&cred_key)?;
        let raw_key = match stored_key {
            Some(bytes) => bytes,
            None if existing => return Err(LocalStoreError::CredentialMissing),
            None => {
                let key = Zeroizing::new(bosun_crypto::random_bytes::<32>().to_vec());
                creds.set_bytes(&cred_key, &key)?;
                key
            }
        };
        let key: &[u8; 32] = raw_key
            .as_slice()
            .try_into()
            .map_err(|_| LocalStoreError::Unreadable)?;
        let db = open_encrypted_connection(&db_path, key)?;
        Ok(Self {
            db,
            _lock: Some(lock),
        })
    }

    /// Opens the store in `directory`. A signed-in store that the old desktop client left there is
    /// first moved, not deleted, into a new `old-client-backup` folder beside it, whose path is
    /// returned. The database key stays the same, so the backup can still be decrypted.
    pub fn open_replacing_old_client(
        directory: &Path,
        creds: &dyn CredentialStore,
    ) -> Result<(Self, Option<PathBuf>), LocalStoreError> {
        let store = Self::open(directory, creds)?;
        if !store.is_signed_in_old_client()? {
            return Ok((store, None));
        }
        let key = creds
            .get_bytes(&CredentialKey::sqlcipher_key())?
            .ok_or(LocalStoreError::CredentialMissing)?;
        let key: &[u8; 32] = key
            .as_slice()
            .try_into()
            .map_err(|_| LocalStoreError::Unreadable)?;

        // Hold the store lock throughout, so no other instance opens a half-moved database.
        let Self { db, _lock: lock } = store;
        let busy: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        if busy != 0 {
            return Err(LocalStoreError::Busy);
        }
        db.close().map_err(|(_, error)| error)?;
        let backup = create_backup_directory(directory)?;
        // The database goes last: if a move is interrupted, the next launch still finds it.
        for name in [
            "client.sqlite-journal",
            "client.sqlite-wal",
            "client.sqlite-shm",
            "client.sqlite",
        ] {
            match fs::rename(directory.join(name), backup.join(name)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(error.into());
                }
                _ => {}
            }
        }
        let db = open_encrypted_connection(&directory.join("client.sqlite"), key)?;
        Ok((Self { db, _lock: lock }, Some(backup)))
    }

    /// The old client saved its account profile and device identity as JSON text inside a JSON
    /// string. This app saves the profile as an object and never writes the identity setting.
    fn is_signed_in_old_client(&self) -> Result<bool, LocalStoreError> {
        let names_account = |value: Value| {
            value
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .is_some_and(|saved| saved["account"].is_string())
        };
        match self.get_setting(None, ACCOUNT_PROFILE_KEY)? {
            None | Some(Value::Null) => Ok(self
                .get_setting(None, OLD_CLIENT_IDENTITY_KEY)?
                .is_some_and(names_account)),
            Some(profile) => Ok(names_account(profile)),
        }
    }

    /// Opens an encrypted SQLCipher database at `path` directly using a 32-byte key.
    pub fn open_with_key(path: &Path, key: &[u8; 32]) -> Result<Self, LocalStoreError> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        let db = open_encrypted_connection(path, key)?;
        Ok(Self { db, _lock: None })
    }

    /// Opens an in-memory SQLite store with the exact same schema, FTS indexes, and scalar functions.
    pub fn open_in_memory() -> Result<Self, LocalStoreError> {
        let mut db = Connection::open_in_memory()?;
        configure_and_migrate(&mut db, false)?;
        Ok(Self { db, _lock: None })
    }

    /// Claims the local projection slot for `account`. Returns `true` if bound to `account`,
    /// or `false` if already claimed by a different account.
    pub fn bind_account(&mut self, account: &str) -> Result<bool, LocalStoreError> {
        if account.is_empty() {
            return Err(LocalStoreError::InvalidInput("Missing account ID".into()));
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(owner) = projection_account(&tx)? {
            return Ok(owner == account);
        }
        tx.execute(
            "INSERT INTO settings VALUES ('local', '', ?1, ?2)",
            params![PROJECTION_ACCOUNT_KEY, json!(account).to_string()],
        )?;
        tx.commit()?;
        let _ = self.db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA journal_size_limit = 33554432;",
        );
        Ok(true)
    }

    /// Purges projection data and account settings for `account`.
    pub fn purge_account(
        &mut self,
        account: &str,
        discard_drafts: bool,
        replacement_account: Option<&str>,
    ) -> Result<(), LocalStoreError> {
        if account.is_empty()
            || replacement_account.is_some_and(|next| next.is_empty() || next == account)
        {
            return Err(LocalStoreError::InvalidInput("Missing account ID".into()));
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if projection_account(&tx)?.is_some_and(|owner| owner != account) {
            return Err(LocalStoreError::InvalidInput(
                "Projection belongs to another account".into(),
            ));
        }
        tx.execute_batch(
            "DELETE FROM history_stage;
             DELETE FROM attachment_cache;
             DELETE FROM threads;
             INSERT INTO search(search) VALUES('optimize');
             INSERT INTO search_short(search_short) VALUES('optimize');
             DELETE FROM outbox;
             DELETE FROM devices;
             DELETE FROM machines;
             DELETE FROM projects;
             DELETE FROM frame_counters;
             DELETE FROM frame_clock;",
        )?;
        tx.execute(
            "DELETE FROM settings WHERE (scope='account' AND owner=?1
                AND (?2 OR (key NOT GLOB 'composer.draft.v1:*' AND key NOT GLOB 'composer.draft.receipt.v1:*')))
              OR (scope='local' AND (key IN ('draft', 'device-identity-v0', 'account-profile-v0', 'projection-account-v0')
                OR instr(key, 'acct/v0/' || ?1 || '/')=1
                OR instr(key, 'pair-invitation-')=1))",
            params![account, discard_drafts],
        )?;
        tx.execute(
            "UPDATE settings SET value=json_remove(value, '$.command.replay')
             WHERE scope='account' AND owner=?1 AND key GLOB 'composer.draft.receipt.v1:*'",
            [account],
        )?;
        tx.execute("DELETE FROM thread_tombstones WHERE account=?1", [account])?;
        tx.execute("DELETE FROM thread_deletion_cursor WHERE account=?1", [account])?;
        artifact_storage::purge_account(&tx, account)?;
        if let Some(next) = replacement_account {
            tx.execute(
                "INSERT INTO settings VALUES ('local', '', ?1, ?2)",
                params![PROJECTION_ACCOUNT_KEY, json!(next).to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Drops the cached threads that are proven to be of another account than `account`, such as those from before the
    /// sign-in. A thread id commits to its account, and a grant names what the id was made from. Their own machine
    /// keeps them, and serves them to a client of their account again.
    pub fn drop_threads_of_other_accounts(&mut self, account: &str) -> Result<usize, LocalStoreError> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let foreign = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT t.id, s.owner, g.value ->> '$.writer', g.value ->> '$.tnonce'
                 FROM settings s, json_each(s.value) g JOIN threads t ON t.id = g.value ->> '$.scope'
                 WHERE s.scope='account' AND s.owner<>?1 AND s.key=?2 AND json_type(s.value)='array'
                   AND json_type(g.value, '$.writer')='text' AND json_type(g.value, '$.tnonce')='text'",
            )?;
            let rows = stmt.query_map([account, GRANTS_KEY], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))
            })?;
            let mut foreign = std::collections::BTreeSet::new();
            for row in rows {
                let (thread, owner, writer, nonce) = row?;
                if bosun_crypto::thread_id_of(&owner, &writer, &nonce).is_ok_and(|id| id == thread) {
                    foreign.insert(thread);
                }
            }
            foreign
        };
        for thread in &foreign {
            for sql in [
                "DELETE FROM attachment_cache WHERE id IN (SELECT id FROM attachments WHERE thread_id=?1)",
                "DELETE FROM history_stage WHERE thread_id=?1",
                "DELETE FROM frame_counters WHERE thread=?1",
                "DELETE FROM threads WHERE id=?1",
            ] {
                tx.execute(sql, [thread])?;
            }
        }
        tx.commit()?;
        Ok(foreign.len())
    }

    pub fn apply_projection(&mut self, batch: ProjectionBatch) -> Result<(), LocalStoreError> {
        projection::apply(&mut self.db, batch, false)
    }

    pub fn refresh_projection(&mut self, batch: ProjectionBatch) -> Result<(), LocalStoreError> {
        projection::apply(&mut self.db, batch, true)
    }

    pub fn list_threads(&self) -> Result<Vec<StoredThread>, LocalStoreError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, machine_id, project_id, header, unread, pinned, archived
             FROM threads ORDER BY archived, pinned DESC, id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(StoredThread {
                    id: row.get(0)?,
                    machine_id: row.get(1)?,
                    project_id: row.get(2)?,
                    header: projection::json_col(row, 3)?,
                    unread: row.get(4)?,
                    pinned: row.get(5)?,
                    archived: row.get(6)?,
                    preserve_local_flags: false,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_thread(&self, thread_id: &str) -> Result<Option<StoredThread>, LocalStoreError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, machine_id, project_id, header, unread, pinned, archived
             FROM threads WHERE id=?1",
        )?;
        let row = stmt
            .query_row([thread_id], |row| {
                Ok(StoredThread {
                    id: row.get(0)?,
                    machine_id: row.get(1)?,
                    project_id: row.get(2)?,
                    header: projection::json_col(row, 3)?,
                    unread: row.get(4)?,
                    pinned: row.get(5)?,
                    archived: row.get(6)?,
                    preserve_local_flags: false,
                })
            })
            .optional()?;
        Ok(row)
    }

    pub fn thread_state(
        &self,
        thread_id: &str,
        include_meta_proofs: bool,
        metadata_account: Option<&str>,
    ) -> Result<ThreadStateSnapshot, LocalStoreError> {
        let cursors = self
            .db
            .prepare_cached(
                "SELECT epoch, seq, head_hash, frame_key FROM cursors WHERE thread_id=?1 ORDER BY epoch",
            )?
            .query_map([thread_id], |row| {
                Ok(StoredCursor {
                    thread_id: thread_id.to_owned(),
                    position: LogPosition {
                        epoch: row.get(0)?,
                        seq: row.get(1)?,
                    },
                    head_hash: row.get(2)?,
                    frame_key: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let meta = self
            .db
            .prepare_cached(
                "SELECT field, value, wall, counter, device FROM meta WHERE thread_id=?1 ORDER BY field",
            )?
            .query_map([thread_id], |row| {
                Ok(StoredMeta {
                    thread_id: thread_id.to_owned(),
                    field: row.get(0)?,
                    value: projection::json_col(row, 1)?,
                    hlc: StoredHlc {
                        wall: row.get(2)?,
                        n: row.get(3)?,
                        dev: row.get(4)?,
                    },
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut search_archive = None;
        let mut meta_envelopes = Vec::new();
        let mut admitted_read_proofs = Vec::new();
        if include_meta_proofs {
            search_archive = self
                .db
                .query_row(
                    "SELECT archived FROM search_archive_flags WHERE thread_id=?1",
                    [thread_id],
                    |row| row.get(0),
                )
                .optional()?;
            meta_envelopes = self
                .db
                .prepare_cached("SELECT envelope FROM meta_envelopes WHERE thread_id=?1")?
                .query_map([thread_id], |row| projection::json_col(row, 0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if let Some(account) = metadata_account {
                let prefix = format!("meta.read.v0:{thread_id}:");
                admitted_read_proofs = self
                    .db
                    .prepare_cached(
                        "SELECT e.signature FROM meta_envelopes e
                         JOIN settings s ON s.scope='account' AND s.owner=?2 AND s.key=?3 || e.signature
                         WHERE e.thread_id=?1",
                    )?
                    .query_map(params![thread_id, account, prefix], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
            }
        }
        Ok(ThreadStateSnapshot {
            cursors,
            meta,
            search_archive,
            meta_envelopes,
            admitted_read_proofs,
        })
    }

    pub fn timeline(
        &self,
        thread_id: &str,
        before: Option<TimelineCursor>,
        limit: i64,
        visible_only: bool,
    ) -> Result<Vec<TimelineRow>, LocalStoreError> {
        Ok(projection::timeline(
            &self.db,
            thread_id,
            before,
            limit,
            visible_only,
        )?)
    }

    pub fn timeline_after(
        &self,
        thread_id: &str,
        after: TimelineCursor,
        limit: i64,
        visible_only: bool,
    ) -> Result<Vec<TimelineRow>, LocalStoreError> {
        Ok(projection::timeline_after(
            &self.db,
            thread_id,
            after,
            limit,
            visible_only,
        )?)
    }

    pub fn timeline_around(
        &self,
        thread_id: &str,
        item_id: &str,
        limit: i64,
        visible_only: bool,
    ) -> Result<Option<TimelineAround>, LocalStoreError> {
        Ok(projection::timeline_around(
            &self.db,
            thread_id,
            item_id,
            limit,
            visible_only,
        )?)
    }

    /// Global trigram (>= 3 chars) or short-gram (1-2 chars) FTS5 search across threads.
    pub fn search(
        &self,
        query: &str,
        limit: i64,
        include_archived: bool,
    ) -> Result<Vec<SearchResultRow>, LocalStoreError> {
        Ok(projection::search(
            &self.db,
            query,
            None,
            limit,
            include_archived,
        )?)
    }

    /// Scoped FTS5 search inside one thread.
    pub fn search_thread(
        &self,
        thread_id: &str,
        query: &str,
        limit: i64,
    ) -> Result<Vec<SearchResultRow>, LocalStoreError> {
        Ok(projection::search(
            &self.db,
            query,
            Some(thread_id),
            limit,
            true,
        )?)
    }

    pub fn accept_frame(
        &mut self,
        thread: &str,
        author: &str,
        boot: &str,
        n: i64,
        at: i64,
        now: i64,
    ) -> Result<FrameAcceptStatus, LocalStoreError> {
        const MAX_AGE_MS: i64 = 120_000;
        const MAX_FUTURE_MS: i64 = 30_000;
        const MAX_BOOTS: i64 = 16;

        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if thread_deletion::is_deleted(&tx, thread)? {
            return Ok(FrameAcceptStatus::StaleFrame);
        }
        let effective_now: i64 = tx
            .prepare_cached(
                "INSERT INTO frame_clock (id, wall) VALUES (1, ?1)
                 ON CONFLICT (id) DO UPDATE SET wall=max(frame_clock.wall, excluded.wall)
                 RETURNING wall",
            )?
            .query_row([now], |row| row.get(0))?;
        let earliest = effective_now - MAX_AGE_MS;
        tx.prepare_cached(
            "DELETE FROM frame_counters WHERE thread=?1 AND author=?2 AND signed_at < ?3",
        )?
        .execute(params![thread, author, earliest])?;
        let result = if at < earliest || at - effective_now > MAX_FUTURE_MS {
            FrameAcceptStatus::StaleFrame
        } else {
            let previous: Option<(i64, i64)> = tx
                .prepare_cached(
                    "SELECT counter, signed_at FROM frame_counters WHERE thread=?1 AND author=?2 AND boot=?3",
                )?
                .query_row(params![thread, author, boot], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            if previous.is_some_and(|(high_n, high_at)| n <= high_n || at < high_at) {
                FrameAcceptStatus::Replay
            } else if previous.is_none()
                && tx
                    .prepare_cached(
                        "SELECT count(*) FROM frame_counters WHERE thread=?1 AND author=?2",
                    )?
                    .query_row(params![thread, author], |row| row.get::<_, i64>(0))?
                    >= MAX_BOOTS
            {
                FrameAcceptStatus::TooManyBoots
            } else {
                tx.prepare_cached(
                    "INSERT INTO frame_counters (thread, author, boot, counter, signed_at) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (thread, author, boot) DO UPDATE SET counter=excluded.counter, signed_at=excluded.signed_at",
                )?
                .execute(params![thread, author, boot, n, at])?;
                FrameAcceptStatus::Accepted
            }
        };
        tx.commit()?;
        Ok(result)
    }

    /// Durable command outbox: idempotently enqueues a signed command for relay delivery.
    pub fn enqueue_command(&self, id: &str, command: &Value) -> Result<(), LocalStoreError> {
        if id.is_empty() {
            return Err(LocalStoreError::InvalidInput("Missing command ID".into()));
        }
        if command["op"].as_str() != Some("scratch_remove") {
            for thread in [
                command["thread"].as_str(),
                command["sourceThread"].as_str(),
            ]
            .into_iter()
            .flatten()
            {
                if thread_deletion::is_deleted(&self.db, thread)? {
                    return Err(LocalStoreError::ThreadDeleted);
                }
            }
        }
        self.db.execute(
            "INSERT INTO outbox(id, command) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",
            params![id, command.to_string()],
        )?;
        Ok(())
    }

    pub fn pending_commands(&self, limit: i64) -> Result<Vec<OutboxEntry>, LocalStoreError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, command FROM outbox WHERE command IS NOT NULL ORDER BY ordinal LIMIT ?1",
        )?;
        let rows = stmt
            .query_map([limit.clamp(1, 200)], |row| {
                Ok(OutboxEntry {
                    id: row.get(0)?,
                    command: projection::json_col(row, 1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Marks an outbox command acknowledged by the relay (idempotent).
    pub fn acknowledge_command(&self, id: &str) -> Result<(), LocalStoreError> {
        self.db
            .execute("UPDATE outbox SET command=NULL WHERE id=?1", [id])?;
        Ok(())
    }

    pub fn directory(&self) -> Result<DirectorySnapshot, LocalStoreError> {
        let read_entities = |sql: &str| -> rusqlite::Result<Vec<StoredEntity>> {
            self.db
                .prepare_cached(sql)?
                .query_map([], |row| {
                    Ok(StoredEntity {
                        id: row.get(0)?,
                        value: projection::json_col(row, 1)?,
                    })
                })?
                .collect()
        };
        Ok(DirectorySnapshot {
            devices: read_entities("SELECT id, value FROM devices ORDER BY id")?,
            machines: read_entities("SELECT id, value FROM machines ORDER BY id")?,
            projects: read_entities("SELECT id, value FROM projects ORDER BY id")?,
        })
    }

    pub fn attachment(&self, id: &str) -> Result<Option<AttachmentRecord>, LocalStoreError> {
        let row = self
            .db
            .query_row(
                "SELECT a.thread_id, a.metadata, c.path, a.file_key FROM attachments a
                 LEFT JOIN attachment_cache c ON c.id=a.id AND c.file_key=a.file_key WHERE a.id=?1",
                [id],
                |row| {
                    Ok(AttachmentRecord {
                        thread_id: row.get(0)?,
                        metadata: projection::json_col(row, 1)?,
                        cache_path: row.get(2)?,
                        file_key: row.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn set_attachment_cache(
        &self,
        id: &str,
        path: Option<&str>,
    ) -> Result<(), LocalStoreError> {
        if let Some(path) = path {
            let count = self.db.execute(
                "INSERT INTO attachment_cache SELECT id, file_key, ?2 FROM attachments WHERE id=?1
                 ON CONFLICT(id) DO UPDATE SET file_key=excluded.file_key, path=excluded.path",
                params![id, path],
            )?;
            if count == 0 {
                return Err(LocalStoreError::InvalidInput(
                    "Attachment does not exist".into(),
                ));
            }
        } else {
            self.db
                .execute("DELETE FROM attachment_cache WHERE id=?1", [id])?;
        }
        Ok(())
    }

    pub fn get_setting(
        &self,
        account_id: Option<&str>,
        key: &str,
    ) -> Result<Option<Value>, LocalStoreError> {
        let (scope, owner) = setting_scope(account_id)?;
        let val = self
            .db
            .query_row(
                "SELECT value FROM settings WHERE scope=?1 AND owner=?2 AND key=?3",
                params![scope, owner, key],
                |row| projection::json_col(row, 0),
            )
            .optional()?;
        Ok(val)
    }

    pub fn set_setting(
        &self,
        account_id: Option<&str>,
        key: &str,
        value: Value,
    ) -> Result<(), LocalStoreError> {
        let (scope, owner) = setting_scope(account_id)?;
        let value = if scope == "account" {
            let Some(kept) = thread_deletion::scrub_setting(&self.db, &owner, key, value)? else {
                return Ok(());
            };
            kept
        } else {
            value
        };
        self.db.execute(
            "INSERT INTO settings VALUES (?1,?2,?3,?4)
             ON CONFLICT(scope,owner,key) DO UPDATE SET value=excluded.value",
            params![scope, owner, key, value.to_string()],
        )?;
        Ok(())
    }

    /// Writes `value`, or erases the setting with `Null`, only if the stored value still equals
    /// `previous` (`Null` when there is none). Returns whether it did.
    pub fn replace_account_setting(
        &mut self,
        account: &str,
        key: &str,
        previous: &Value,
        value: Value,
    ) -> Result<bool, LocalStoreError> {
        let (scope, owner) = setting_scope(Some(account))?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored: Option<Value> = tx
            .query_row(
                "SELECT value FROM settings WHERE scope=?1 AND owner=?2 AND key=?3",
                params![scope, owner, key],
                |row| projection::json_col(row, 0),
            )
            .optional()?;
        if stored.unwrap_or(Value::Null) != *previous {
            return Ok(false);
        }
        match thread_deletion::scrub_setting(&tx, account, key, value)? {
            None | Some(Value::Null) => tx.execute(
                "DELETE FROM settings WHERE scope=?1 AND owner=?2 AND key=?3",
                params![scope, owner, key],
            )?,
            Some(kept) => tx.execute(
                "INSERT INTO settings VALUES (?1,?2,?3,?4)
                 ON CONFLICT(scope,owner,key) DO UPDATE SET value=excluded.value",
                params![scope, owner, key, kept.to_string()],
            )?,
        };
        tx.commit()?;
        Ok(true)
    }

    pub fn get_artifact_storage(
        &mut self,
        account: &str,
        artifact_id: &str,
        now_ms: i64,
    ) -> Result<ArtifactStorageData, LocalStoreError> {
        artifact_storage::get(&mut self.db, account, artifact_id, now_ms)
    }

    pub fn set_artifact_storage(
        &mut self,
        account: &str,
        artifact_id: &str,
        area: &str,
        data_json: &str,
        now_ms: i64,
    ) -> Result<ArtifactStorageWriteResult, LocalStoreError> {
        artifact_storage::set(&mut self.db, account, artifact_id, area, data_json, now_ms)
    }

    pub fn delete_artifact_storage(
        &self,
        account: &str,
        artifact_id: &str,
    ) -> Result<(), LocalStoreError> {
        artifact_storage::delete(&self.db, account, artifact_id)
    }

    pub fn thread_deletion_state(
        &self,
        account: &str,
    ) -> Result<ThreadDeletionState, LocalStoreError> {
        Ok(thread_deletion::state(&self.db, account)?)
    }

    pub fn commit_thread_deletions(
        &mut self,
        account: &str,
        commit: ThreadDeletionCommit,
    ) -> Result<(), LocalStoreError> {
        thread_deletion::commit(&mut self.db, account, commit)?;
        Ok(())
    }
}

fn setting_scope(account_id: Option<&str>) -> Result<(&'static str, String), LocalStoreError> {
    match account_id {
        Some("") => Err(LocalStoreError::InvalidInput("Missing account ID".into())),
        Some(id) => Ok(("account", id.to_owned())),
        None => Ok(("local", String::new())),
    }
}

fn projection_account(db: &Connection) -> rusqlite::Result<Option<String>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE scope='local' AND owner='' AND key=?1",
            [PROJECTION_ACCOUNT_KEY],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|value| serde_json::from_str(&value).map_err(|_| rusqlite::Error::InvalidQuery))
        .transpose()
}

fn create_backup_directory(directory: &Path) -> Result<PathBuf, LocalStoreError> {
    let mut attempt = 1;
    loop {
        let path = directory.join(match attempt {
            1 => "old-client-backup".to_owned(),
            n => format!("old-client-backup-{n}"),
        });
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => attempt += 1,
            Err(error) => return Err(error.into()),
        }
    }
}

fn lock_store(directory: &Path) -> Result<StoreLock, LocalStoreError> {
    let path = directory.join("initialize.lock");
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        #[cfg(target_os = "macos")]
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let lock = options.open(&path)?;
    lock.try_lock().map_err(|error| match error {
        fs::TryLockError::WouldBlock => LocalStoreError::Busy,
        fs::TryLockError::Error(io_err) => LocalStoreError::Io(io_err),
    })?;
    Ok(StoreLock(lock))
}

fn classify_read_error(error: rusqlite::Error) -> LocalStoreError {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt) => {
            LocalStoreError::Unreadable
        }
        _ => LocalStoreError::Sqlite(error),
    }
}

fn attach_sqlcipher_key(db: &Connection, key: &[u8; 32]) -> Result<(), LocalStoreError> {
    // SQLCipher copies these 32 bytes directly via C API; no key ever enters SQL text.
    let result = unsafe { ffi::sqlite3_key(db.handle(), key.as_ptr().cast(), 32) };
    if result == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(LocalStoreError::Other(
            "Could not configure SQLCipher key".into(),
        ))
    }
}

fn open_encrypted_connection(path: &Path, key: &[u8; 32]) -> Result<Connection, LocalStoreError> {
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    attach_sqlcipher_key(&db, key)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
        row.get::<_, i64>(0)
    })
    .map_err(classify_read_error)?;
    configure_and_migrate(&mut db, true)?;
    Ok(db)
}

fn configure_and_migrate(db: &mut Connection, enable_wal: bool) -> Result<(), LocalStoreError> {
    let pragmas = if enable_wal {
        "PRAGMA cache_size = -8000;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA secure_delete = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA journal_size_limit = 33554432;"
    } else {
        "PRAGMA cache_size = -8000;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;"
    };
    db.execute_batch(pragmas)?;

    db.create_scalar_function(
        "bosun_record_visible",
        2,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            let item_id = context
                .get_raw(0)
                .as_str()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            let item = context
                .get_raw(1)
                .as_str()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            Ok(projection::is_visible_record(item_id, item))
        },
    )?;

    db.create_scalar_function(
        "bosun_short_grams",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            Ok(projection::short_grams(
                context
                    .get_raw(0)
                    .as_str()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
            ))
        },
    )?;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(classify_read_error)?;
    if !(0..=7).contains(&version) {
        return Err(LocalStoreError::Other(format!(
            "Unsupported store schema version {version}"
        )));
    }
    if version == 0 {
        tx.execute_batch(schema::SCHEMA_V1)?;
    }
    if version < 3 {
        tx.execute_batch(schema::RECORDS_V3)?;
        tx.execute_batch(schema::SEARCH_V2)?;
    }
    if version < 5 {
        tx.execute_batch(schema::THREAD_INDEX_V4)?;
        tx.execute_batch(schema::META_V5)?;
    }
    if version < 6 {
        tx.execute_batch(schema::FRAME_REPLAY_V6)?;
    }
    if version < 7 {
        tx.execute_batch(schema::SNAPSHOT_ORDER)?;
        tx.execute_batch(schema::TIMELINE_ORDER_V7)?;
        tx.pragma_update(None, "user_version", 7)?;
    }
    tx.execute_batch(schema::HISTORY_STAGE)?;
    tx.execute_batch(schema::ARCHIVE_SEARCH)?;
    tx.execute_batch(thread_deletion::SCHEMA)?;
    tx.execute_batch(artifact_storage::SCHEMA)?;
    tx.commit()?;
    Ok(())
}
