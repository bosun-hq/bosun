//! Client-local persistence for sandboxed artifact `localStorage` and `sessionStorage` shims.
//! Enforces a 5 MiB per-area cap and a 20 MiB global LRU budget per `(account, area)`.

use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Map, Value, json};

use super::model::{ArtifactStorageData, ArtifactStorageWriteResult, LocalStoreError};

pub(crate) const MAX_AREA_BYTES: usize = 5 * 1024 * 1024;
pub(crate) const GLOBAL_AREA_BUDGET_BYTES: usize = 20 * 1024 * 1024;

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS artifact_storage (
    account TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    area TEXT NOT NULL CHECK (area IN ('local', 'session')),
    data_json TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    last_used_at INTEGER NOT NULL CHECK (last_used_at >= 0),
    PRIMARY KEY (account, artifact_id, area)
) STRICT;
CREATE INDEX IF NOT EXISTS artifact_storage_lru
    ON artifact_storage(account, area, last_used_at);
"#;

fn validate_area(area: &str) -> Result<(), LocalStoreError> {
    if area == "local" || area == "session" {
        Ok(())
    } else {
        Err(LocalStoreError::InvalidInput("Invalid storage area".into()))
    }
}

fn validate_map_json(data_json: &str) -> Result<(String, usize), LocalStoreError> {
    if data_json.len() > MAX_AREA_BYTES {
        return Err(LocalStoreError::Other("QUOTA_EXCEEDED".into()));
    }
    let parsed: Value = serde_json::from_str(data_json)
        .map_err(|_| LocalStoreError::InvalidInput("Invalid storage JSON".into()))?;
    let Some(obj) = parsed.as_object() else {
        return Err(LocalStoreError::InvalidInput(
            "Storage payload must be a JSON object".into(),
        ));
    };
    let mut clean = Map::with_capacity(obj.len());
    for (k, v) in obj {
        let Some(s) = v.as_str() else {
            return Err(LocalStoreError::InvalidInput(
                "Storage values must be strings".into(),
            ));
        };
        clean.insert(k.clone(), Value::String(s.to_owned()));
    }
    let serialized = Value::Object(clean).to_string();
    if serialized.len() > MAX_AREA_BYTES {
        return Err(LocalStoreError::Other("QUOTA_EXCEEDED".into()));
    }
    let len = serialized.len();
    Ok((serialized, len))
}

pub(crate) fn get(
    db: &mut Connection,
    account: &str,
    artifact_id: &str,
    now: i64,
) -> Result<ArtifactStorageData, LocalStoreError> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err(LocalStoreError::InvalidInput(
            "Missing account or artifact ID".into(),
        ));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE artifact_storage SET last_used_at=?3 WHERE account=?1 AND artifact_id=?2",
        params![account, artifact_id, now.max(0)],
    )?;

    let mut local = json!({});
    let mut session = json!({});
    {
        let mut stmt = tx.prepare(
            "SELECT area, data_json FROM artifact_storage WHERE account=?1 AND artifact_id=?2",
        )?;
        let mut rows = stmt.query(params![account, artifact_id])?;
        while let Some(row) = rows.next()? {
            let area: String = row.get(0)?;
            let raw: String = row.get(1)?;
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if area == "local" {
                    local = val;
                } else if area == "session" {
                    session = val;
                }
            }
        }
    }
    tx.commit()?;
    Ok(ArtifactStorageData { local, session })
}

pub(crate) fn set(
    db: &mut Connection,
    account: &str,
    artifact_id: &str,
    area: &str,
    data_json: &str,
    now: i64,
) -> Result<ArtifactStorageWriteResult, LocalStoreError> {
    set_with_budget(
        db,
        account,
        artifact_id,
        area,
        data_json,
        now,
        GLOBAL_AREA_BUDGET_BYTES,
    )
}

pub(crate) fn set_with_budget(
    db: &mut Connection,
    account: &str,
    artifact_id: &str,
    area: &str,
    data_json: &str,
    now: i64,
    global_budget: usize,
) -> Result<ArtifactStorageWriteResult, LocalStoreError> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err(LocalStoreError::InvalidInput(
            "Missing account or artifact ID".into(),
        ));
    }
    validate_area(area)?;
    let (canonical, byte_size) = validate_map_json(data_json)?;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut evicted = Vec::new();
    if canonical == "{}" {
        tx.execute(
            "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id=?2 AND area=?3",
            params![account, artifact_id, area],
        )?;
    } else {
        tx.execute(
            "INSERT INTO artifact_storage (account, artifact_id, area, data_json, byte_size, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(account, artifact_id, area)
             DO UPDATE SET data_json=excluded.data_json, byte_size=excluded.byte_size, last_used_at=excluded.last_used_at",
            params![account, artifact_id, area, canonical, byte_size as i64, now.max(0)],
        )?;

        let mut total: i64 = tx.query_row(
            "SELECT COALESCE(SUM(byte_size), 0) FROM artifact_storage WHERE account=?1 AND area=?2",
            params![account, area],
            |row| row.get(0),
        )?;

        if total as usize > global_budget {
            let candidates: Vec<(String, i64)> = {
                let mut stmt = tx.prepare(
                    "SELECT artifact_id, byte_size FROM artifact_storage
                     WHERE account=?1 AND area=?2 AND artifact_id <> ?3
                     ORDER BY last_used_at ASC, artifact_id ASC",
                )?;
                let mut rows = stmt.query(params![account, area, artifact_id])?;
                let mut list = Vec::new();
                while let Some(row) = rows.next()? {
                    list.push((row.get::<_, String>(0)?, row.get::<_, i64>(1)?));
                }
                list
            };

            for (victim_id, victim_bytes) in candidates {
                if total as usize <= global_budget {
                    break;
                }
                tx.execute(
                    "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id=?2 AND area=?3",
                    params![account, victim_id, area],
                )?;
                total -= victim_bytes;
                evicted.push(victim_id);
            }
        }
    }

    tx.commit()?;
    Ok(ArtifactStorageWriteResult {
        evicted,
        bytes: byte_size,
    })
}

pub(crate) fn delete(
    db: &Connection,
    account: &str,
    artifact_id: &str,
) -> Result<(), LocalStoreError> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err(LocalStoreError::InvalidInput(
            "Missing account or artifact ID".into(),
        ));
    }
    db.execute(
        "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id=?2",
        params![account, artifact_id],
    )?;
    Ok(())
}

pub(crate) fn purge_account(db: &Connection, account: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM artifact_storage WHERE account=?1", [account])?;
    Ok(())
}
