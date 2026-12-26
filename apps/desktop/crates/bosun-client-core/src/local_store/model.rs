use crate::credentials::CredentialError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LocalStoreError {
    #[error("STORE_CREDENTIAL_MISSING: database exists but credential is missing")]
    CredentialMissing,
    #[error("STORE_UNREADABLE: database could not be decrypted or is corrupted")]
    Unreadable,
    #[error("STORE_CREDENTIAL_LOCKED: credential store is locked")]
    CredentialLocked,
    #[error("STORE_CREDENTIAL_UNREADABLE: stored credential is unreadable")]
    CredentialUnreadable,
    #[error("STORE_BUSY: store is locked by another process")]
    Busy,
    #[error("Thread was deleted")]
    ThreadDeleted,
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Credential error: {0}")]
    Credential(CredentialError),
    #[error("{0}")]
    Other(String),
}

impl LocalStoreError {
    /// The code for the person when the app could not keep something in its own data.
    pub fn not_saved(&self) -> Option<&'static str> {
        let full = match self {
            Self::Sqlite(err) => err.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull),
            Self::Io(err) => err.kind() == std::io::ErrorKind::StorageFull,
            _ => return None,
        };
        Some(if full { "app_disk_full" } else { "app_store_failed" })
    }
}

impl From<CredentialError> for LocalStoreError {
    fn from(error: CredentialError) -> Self {
        match error {
            CredentialError::Locked | CredentialError::UnlockCancelled => Self::CredentialLocked,
            CredentialError::Unreadable => Self::CredentialUnreadable,
            other => Self::Credential(other),
        }
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectionBatch {
    pub history_stage: Option<HistoryStage>,
    pub threads: Vec<StoredThread>,
    pub cursors: Vec<StoredCursor>,
    pub records: Vec<StoredRecord>,
    pub meta: Vec<StoredMeta>,
    pub meta_envelopes: Vec<Value>,
    pub meta_sync: Vec<MetaSync>,
    pub meta_read_admissions: Vec<MetaReadAdmissions>,
    pub search_archives: Vec<SearchArchiveFlag>,
    pub attachments: Vec<StoredAttachment>,
    pub devices: Vec<StoredEntity>,
    pub machines: Vec<StoredEntity>,
    pub projects: Vec<StoredEntity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchArchiveFlag {
    pub thread: String,
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStage {
    pub id: String,
    pub thread: String,
    pub operation: HistoryOperation,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum HistoryOperation {
    Append,
    Discard,
    Install { epoch: i64, seq: i64, hash: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaSync {
    pub account: String,
    pub thread: String,
    pub revision: i64,
    pub value: Value,
    #[serde(default)]
    pub replace_proofs: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaReadAdmissions {
    pub account: String,
    pub thread: String,
    pub signatures: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredThread {
    pub id: String,
    pub machine_id: String,
    pub project_id: Option<String>,
    pub header: Value,
    pub unread: i64,
    pub pinned: bool,
    pub archived: bool,
    #[serde(default)]
    pub preserve_local_flags: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCursor {
    pub thread_id: String,
    pub head_hash: Option<String>,
    pub frame_key: Option<String>,
    #[serde(flatten)]
    pub position: LogPosition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogPosition {
    pub epoch: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecord {
    pub thread_id: String,
    #[serde(flatten)]
    pub position: LogPosition,
    #[serde(default)]
    pub first_epoch: Option<i64>,
    #[serde(default)]
    pub first_seq: Option<i64>,
    pub item_id: String,
    pub item: Value,
    #[serde(default)]
    pub searchable: String,
    #[serde(default)]
    pub seed: bool,
    #[serde(default)]
    pub seed_order: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMeta {
    pub thread_id: String,
    pub field: String,
    pub value: Value,
    pub hlc: StoredHlc,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredHlc {
    pub wall: i64,
    pub n: i64,
    pub dev: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAttachment {
    pub id: String,
    pub thread_id: String,
    pub metadata: Value,
    pub file_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredEntity {
    pub id: String,
    pub value: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineCursor {
    pub epoch: i64,
    pub seq: i64,
    #[serde(default)]
    pub first_epoch: Option<i64>,
    #[serde(default)]
    pub first_seq: Option<i64>,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub seed_order: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineRow {
    pub thread_id: String,
    pub epoch: i64,
    pub seq: i64,
    pub item_id: String,
    pub item: Value,
    pub first_epoch: i64,
    pub first_seq: i64,
    pub seed_order: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineAround {
    pub item: TimelineRow,
    pub older: Vec<TimelineRow>,
    pub newer: Vec<TimelineRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultRow {
    pub thread_id: String,
    pub epoch: i64,
    pub seq: i64,
    pub item_id: String,
    pub item: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub id: String,
    pub command: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FrameAcceptStatus {
    Accepted,
    Replay,
    StaleFrame,
    TooManyBoots,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStateSnapshot {
    pub cursors: Vec<StoredCursor>,
    pub meta: Vec<StoredMeta>,
    pub search_archive: Option<bool>,
    pub meta_envelopes: Vec<Value>,
    pub admitted_read_proofs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectorySnapshot {
    pub devices: Vec<StoredEntity>,
    pub machines: Vec<StoredEntity>,
    pub projects: Vec<StoredEntity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRecord {
    pub thread_id: String,
    pub metadata: Value,
    pub cache_path: Option<String>,
    pub file_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactStorageData {
    pub local: Value,
    pub session: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactStorageWriteResult {
    pub evicted: Vec<String>,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadDeletionCommit {
    pub after: i64,
    pub next: i64,
    pub entries: Vec<ThreadDeletionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadDeletionEntry {
    pub marker: Value,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadTombstone {
    pub thread: String,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadDeletionState {
    pub after: i64,
    pub tombstones: Vec<ThreadTombstone>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_disk_has_a_code_of_its_own() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.query_row("PRAGMA max_page_count = 2", [], |_| Ok(())).unwrap();
        let full = db.execute_batch("CREATE TABLE a (b); CREATE TABLE c (d);").unwrap_err();
        assert_eq!(LocalStoreError::from(full).not_saved(), Some("app_disk_full"));
        let broken = db.execute_batch("SELECT nothing").unwrap_err();
        assert_eq!(LocalStoreError::from(broken).not_saved(), Some("app_store_failed"));
        assert_eq!(LocalStoreError::ThreadDeleted.not_saved(), None);
    }
}
