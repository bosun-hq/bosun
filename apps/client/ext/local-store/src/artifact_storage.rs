//! Client-local persistence for sandboxed artifact `localStorage` and `sessionStorage` shims.
//! Enforces a 5 MiB per-area cap and a 20 MiB global LRU budget per `(account, area)`.

use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Map, Value, json};

pub(crate) const MAX_AREA_BYTES: usize = 5 * 1024 * 1024;
pub(crate) const GLOBAL_AREA_BUDGET_BYTES: usize = 20 * 1024 * 1024;

pub(crate) const SCHEMA: &str = "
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
";

fn validate_area(area: &str) -> Result<(), String> {
    if area == "local" || area == "session" {
        Ok(())
    } else {
        Err("Invalid storage area".into())
    }
}

fn validate_map_json(data_json: &str) -> Result<(String, usize), String> {
    if data_json.len() > MAX_AREA_BYTES {
        return Err("QUOTA_EXCEEDED".into());
    }
    let parsed: Value = serde_json::from_str(data_json).map_err(|_| "Invalid storage JSON")?;
    let Some(obj) = parsed.as_object() else {
        return Err("Storage payload must be a JSON object".into());
    };
    let mut clean = Map::with_capacity(obj.len());
    for (k, v) in obj {
        let Some(s) = v.as_str() else {
            return Err("Storage values must be strings".into());
        };
        clean.insert(k.clone(), Value::String(s.to_owned()));
    }
    let serialized = Value::Object(clean).to_string();
    if serialized.len() > MAX_AREA_BYTES {
        return Err("QUOTA_EXCEEDED".into());
    }
    let len = serialized.len();
    Ok((serialized, len))
}

pub(crate) fn get(
    db: &mut Connection,
    account: &str,
    artifact_id: &str,
    now: i64,
) -> Result<Value, String> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err("Missing account or artifact ID".into());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "Could not start storage read transaction")?;
    tx.execute(
        "UPDATE artifact_storage SET last_used_at=?3 WHERE account=?1 AND artifact_id=?2",
        params![account, artifact_id, now.max(0)],
    )
    .map_err(|_| "Could not touch artifact storage timestamp")?;

    let mut local = json!({});
    let mut session = json!({});
    {
        let mut stmt = tx
            .prepare("SELECT area, data_json FROM artifact_storage WHERE account=?1 AND artifact_id=?2")
            .map_err(|_| "Could not query artifact storage")?;
        let mut rows = stmt
            .query(params![account, artifact_id])
            .map_err(|_| "Could not read artifact storage")?;
        while let Some(row) = rows.next().map_err(|_| "Could not iterate artifact storage")? {
            let area: String = row.get(0).map_err(|_| "Invalid area")?;
            let raw: String = row.get(1).map_err(|_| "Invalid storage data")?;
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if area == "local" {
                    local = val;
                } else if area == "session" {
                    session = val;
                }
            }
        }
    }
    tx.commit()
        .map_err(|_| "Could not commit artifact storage read")?;
    Ok(json!({ "local": local, "session": session }))
}

pub(crate) fn set(
    db: &mut Connection,
    account: &str,
    artifact_id: &str,
    area: &str,
    data_json: &str,
    now: i64,
) -> Result<Value, String> {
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
) -> Result<Value, String> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err("Missing account or artifact ID".into());
    }
    validate_area(area)?;
    let (canonical, byte_size) = validate_map_json(data_json)?;

    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "Could not start storage write transaction")?;

    let mut evicted: Vec<String> = Vec::new();
    if canonical == "{}" {
        tx.execute(
            "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id=?2 AND area=?3",
            params![account, artifact_id, area],
        )
        .map_err(|_| "Could not clear artifact storage")?;
    } else {
        tx.execute(
            "INSERT INTO artifact_storage (account, artifact_id, area, data_json, byte_size, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(account, artifact_id, area)
             DO UPDATE SET data_json=excluded.data_json, byte_size=excluded.byte_size, last_used_at=excluded.last_used_at",
            params![account, artifact_id, area, canonical, byte_size as i64, now.max(0)],
        )
        .map_err(|_| "Could not save artifact storage")?;

        let mut total: i64 = tx
            .query_row(
                "SELECT COALESCE(SUM(byte_size), 0) FROM artifact_storage WHERE account=?1 AND area=?2",
                params![account, area],
                |row| row.get(0),
            )
            .map_err(|_| "Could not compute artifact storage budget")?;

        if total as usize > global_budget {
            let candidates: Vec<(String, i64)> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT artifact_id, byte_size FROM artifact_storage
                         WHERE account=?1 AND area=?2 AND artifact_id <> ?3
                         ORDER BY last_used_at ASC, artifact_id ASC",
                    )
                    .map_err(|_| "Could not query LRU eviction candidates")?;
                let mut rows = stmt
                    .query(params![account, area, artifact_id])
                    .map_err(|_| "Could not read LRU eviction candidates")?;
                let mut list = Vec::new();
                while let Some(row) = rows.next().map_err(|_| "Could not iterate LRU rows")? {
                    list.push((
                        row.get::<_, String>(0).map_err(|_| "Invalid artifact id")?,
                        row.get::<_, i64>(1).map_err(|_| "Invalid byte size")?,
                    ));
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
                )
                .map_err(|_| "Could not evict LRU artifact storage")?;
                total -= victim_bytes;
                evicted.push(victim_id);
            }
        }
    }

    tx.commit()
        .map_err(|_| "Could not commit artifact storage write")?;
    Ok(json!({ "evicted": evicted, "bytes": byte_size }))
}

pub(crate) fn delete(db: &Connection, account: &str, artifact_id: &str) -> Result<(), String> {
    if account.is_empty() || artifact_id.is_empty() {
        return Err("Missing account or artifact ID".into());
    }
    db.execute(
        "DELETE FROM artifact_storage WHERE account=?1 AND artifact_id=?2",
        params![account, artifact_id],
    )
    .map(|_| ())
    .map_err(|_| "Could not delete artifact storage".into())
}

pub(crate) fn purge_account(db: &Connection, account: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM artifact_storage WHERE account=?1", [account])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db
    }

    #[test]
    fn round_trip_quota_and_lru_eviction() {
        let mut db = mem_db();
        let acc = "acc_1";

        // Write two artifacts and verify LRU eviction order under a tight test budget
        let payload_a = json!({ "k": "a".repeat(600) }).to_string();
        let payload_b = json!({ "k": "b".repeat(600) }).to_string();
        let payload_c = json!({ "k": "c".repeat(600) }).to_string();

        let r1 = set_with_budget(&mut db, acc, "art_a", "local", &payload_a, 100, 1500).unwrap();
        assert_eq!(r1["evicted"], json!([]));
        let r2 = set_with_budget(&mut db, acc, "art_b", "local", &payload_b, 200, 1500).unwrap();
        assert_eq!(r2["evicted"], json!([]));

        // Touch art_a at t=300 so art_b becomes the oldest!
        let got_a = get(&mut db, acc, "art_a", 300).unwrap();
        assert_eq!(got_a["local"]["k"].as_str().unwrap().len(), 600);

        // Adding art_c exceeds 1500 bytes -> must evict art_b (oldest) and keep art_a!
        let r3 = set_with_budget(&mut db, acc, "art_c", "local", &payload_c, 400, 1500).unwrap();
        assert_eq!(r3["evicted"], json!(["art_b"]));

        assert_eq!(get(&mut db, acc, "art_b", 500).unwrap()["local"], json!({}));
        assert_eq!(get(&mut db, acc, "art_a", 500).unwrap()["local"]["k"].as_str().unwrap().len(), 600);

        // Reject > 5 MiB single area write with QUOTA_EXCEEDED
        let huge = json!({ "big": "x".repeat(MAX_AREA_BYTES + 16) }).to_string();
        assert_eq!(set(&mut db, acc, "art_c", "local", &huge, 600).unwrap_err(), "QUOTA_EXCEEDED");

        // Purge account wipes all rows for acc_1
        purge_account(&db, acc).unwrap();
        assert_eq!(get(&mut db, acc, "art_a", 700).unwrap()["local"], json!({}));
        assert_eq!(get(&mut db, acc, "art_c", 700).unwrap()["local"], json!({}));
    }
}
