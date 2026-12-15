use crate::model::{HistoryOperation, HistoryStage, Position, Projection, Record};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn apply(
    db: &mut Connection,
    mut projection: Projection,
    refresh: bool,
) -> Result<(), String> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| "Could not begin projection update")?;
    if let Some(stage) = projection.history_stage.take() {
        if refresh {
            return Err("Invalid cutoff staging update".into());
        }
        if !matches!(stage.operation, HistoryOperation::Discard)
            && crate::thread_deletion::is_deleted(&tx, &stage.thread).map_err(|_| "Could not check thread deletion fence")?
        {
            return Err("Thread was deleted".into());
        }
        stage_history(&tx, stage, projection)
            .map_err(|_| "Could not stage or install thread history")?;
        return tx
            .commit()
            .map_err(|_| "Could not commit cutoff history update".into());
    }
    if refresh {
        // Readers see the previous projection until commit. Rollback restores all
        // rows and the search index if any part of the replacement fails.
        tx.execute_batch(
            "CREATE TEMP TABLE retained_meta_envelopes AS SELECT * FROM meta_envelopes;
             CREATE TEMP TABLE retained_search_archives AS SELECT * FROM search_archive_flags;
             DELETE FROM threads; DELETE FROM devices; DELETE FROM machines; DELETE FROM projects;",
        )
        .map_err(|_| "Could not reset the relay projection")?;
    }
    let search_archives = std::mem::take(&mut projection.search_archives);
    write(&tx, projection).map_err(|_| "Could not apply the relay projection")?;
    if refresh {
        tx.execute_batch(
            "INSERT OR IGNORE INTO meta_envelopes
             SELECT r.* FROM retained_meta_envelopes r JOIN threads t ON t.id=r.thread_id;
             INSERT OR IGNORE INTO search_archive_flags
             SELECT r.* FROM retained_search_archives r JOIN threads t ON t.id=r.thread_id;
             DROP TABLE retained_meta_envelopes;
             DROP TABLE retained_search_archives;",
        )
        .map_err(|_| "Could not restore retained metadata proofs")?;
    }
    for flag in search_archives {
        match flag.archived {
            Some(archived) => tx.execute(
                "INSERT INTO search_archive_flags (thread_id, archived) VALUES (?1, ?2)
                 ON CONFLICT(thread_id) DO UPDATE SET archived=excluded.archived",
                params![flag.thread, archived],
            ),
            None => tx.execute(
                "DELETE FROM search_archive_flags WHERE thread_id=?1",
                [&flag.thread],
            ),
        }
        .map_err(|_| "Could not apply a search archive flag")?;
    }
    tx.execute_batch(
        "DELETE FROM attachment_cache WHERE NOT EXISTS (
        SELECT 1 FROM attachments WHERE attachments.id=attachment_cache.id
            AND attachments.file_key=attachment_cache.file_key
    );",
    )
    .map_err(|_| "Could not reconcile the attachment cache")?;
    tx.commit()
        .map_err(|_| "Could not commit the relay projection".into())
}

fn reset_thread_history(tx: &Transaction<'_>, thread: &str) -> rusqlite::Result<()> {
    // Keep local flags, independently signed proofs, outbox and replay state.
    for sql in [
        "DELETE FROM records WHERE thread_id=?1",
        "DELETE FROM cursors WHERE thread_id=?1",
        "DELETE FROM meta WHERE thread_id=?1",
        "DELETE FROM attachments WHERE thread_id=?1",
    ] {
        tx.execute(sql, [thread])?;
    }
    Ok(())
}

fn stage_history(
    tx: &Transaction<'_>,
    stage: HistoryStage,
    projection: Projection,
) -> rusqlite::Result<()> {
    let HistoryStage {
        id,
        thread,
        operation,
    } = stage;
    if let HistoryOperation::Discard = operation {
        tx.execute(
            "DELETE FROM history_stage WHERE id=?1 AND thread_id=?2",
            params![id, thread],
        )?;
        return Ok(());
    }
    if let HistoryOperation::Install { epoch, seq, hash } = operation {
        let anchored: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM history_stage s JOIN history_stage_cursors c ON c.stage=s.id
             WHERE s.id=?1 AND s.thread_id=?2 AND c.epoch=?3 AND c.seq=?4 AND c.head_hash=?5
             AND NOT EXISTS(SELECT 1 FROM history_stage_cursors WHERE stage=s.id AND epoch>c.epoch))",
            params![id, thread, epoch, seq, hash], |row| row.get(0))?;
        if !anchored || projection.threads.len() != 1 || projection.threads[0].id != thread {
            return Err(rusqlite::Error::InvalidQuery);
        }
        reset_thread_history(tx, &thread)?;
        write(
            tx,
            Projection {
                threads: projection.threads,
                ..Default::default()
            },
        )?;
        for sql in [
            "INSERT INTO record_timeline_order
             SELECT ?2,item_id,first_epoch,first_seq,seed_order FROM history_stage_records WHERE stage=?1",
            "INSERT INTO records SELECT ?2,epoch,seq,item_id,item,searchable FROM history_stage_records WHERE stage=?1",
            "INSERT INTO cursors SELECT ?2,epoch,seq,head_hash,frame_key FROM history_stage_cursors WHERE stage=?1",
            "INSERT OR IGNORE INTO meta_envelopes SELECT ?2,signature,envelope FROM history_stage_proofs WHERE stage=?1",
            "DELETE FROM history_stage WHERE id=?1 AND thread_id=?2",
        ] {
            tx.execute(sql, params![id, thread])?;
        }
        tx.execute(
            "DELETE FROM attachment_cache WHERE NOT EXISTS (
            SELECT 1 FROM attachments WHERE attachments.id=attachment_cache.id
                AND attachments.file_key=attachment_cache.file_key)",
            [],
        )?;
        return Ok(());
    }

    tx.execute(
        "INSERT OR IGNORE INTO history_stage VALUES (?1, ?2)",
        params![id, thread],
    )?;
    let same_thread: bool = tx.query_row(
        "SELECT thread_id=?2 FROM history_stage WHERE id=?1",
        params![id, thread],
        |row| row.get(0),
    )?;
    if !same_thread
        || projection.cursors.iter().any(|row| row.thread_id != thread)
        || projection.records.iter().any(|row| row.thread_id != thread)
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut records = tx.prepare("INSERT INTO history_stage_records VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
        ON CONFLICT(stage,item_id) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq,
            item=excluded.item,searchable=excluded.searchable
        WHERE NOT ?10 AND (excluded.epoch,excluded.seq) > (history_stage_records.epoch,history_stage_records.seq)")?;
    for row in projection.records {
        let (first_epoch, first_seq, seed_order) = record_order(&row)?;
        records.execute(params![
            id,
            row.position.epoch,
            row.position.seq,
            row.item_id,
            row.item.to_string(),
            row.searchable,
            first_epoch,
            first_seq,
            seed_order,
            row.seed
        ])?;
    }
    for cursor in projection.cursors {
        tx.execute(
            "INSERT INTO history_stage_cursors VALUES (?1,?2,?3,?4,?5)
            ON CONFLICT(stage,epoch) DO UPDATE SET seq=excluded.seq,head_hash=excluded.head_hash,
                frame_key=excluded.frame_key WHERE excluded.seq > history_stage_cursors.seq",
            params![
                id,
                cursor.position.epoch,
                cursor.position.seq,
                cursor.head_hash,
                cursor.frame_key
            ],
        )?;
    }
    for proof in projection.meta_envelopes {
        let signature = proof["sig"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
        if proof["thread"].as_str() != Some(thread.as_str()) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        tx.execute(
            "INSERT OR IGNORE INTO history_stage_proofs VALUES (?1,?2,?3)",
            params![id, signature, proof.to_string()],
        )?;
    }
    Ok(())
}

fn record_order(record: &Record) -> rusqlite::Result<(i64, i64, i64)> {
    let latest = (record.position.epoch, record.position.seq);
    let first = match (record.first_epoch, record.first_seq) {
        (Some(epoch), Some(seq)) => (epoch, seq),
        (None, None) => latest,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    if first.0 < 0 || first.1 < 0 || first > latest {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if record.seed_order.is_some_and(|order| {
        order <= 0 || first.0 < 1 || first.1 != 1 || (!record.seed && first == latest)
    }) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok((first.0, first.1, record.seed_order.unwrap_or(0)))
}

fn write(tx: &Transaction<'_>, projection: Projection) -> rusqlite::Result<()> {
    for thread in projection.threads {
        tx.execute("INSERT INTO threads VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET machine_id=excluded.machine_id, project_id=excluded.project_id,
            header=excluded.header,
            unread=CASE WHEN ?8 THEN threads.unread ELSE excluded.unread END,
            pinned=CASE WHEN ?8 THEN threads.pinned ELSE excluded.pinned END,
            archived=CASE WHEN ?8 THEN threads.archived ELSE excluded.archived END",
            params![thread.id, thread.machine_id, thread.project_id, thread.header.to_string(),
                thread.unread, thread.pinned, thread.archived, thread.preserve_local_flags])?;
    }
    {
        let mut statement = tx.prepare(
            "INSERT INTO records VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(thread_id, item_id) DO UPDATE SET epoch=excluded.epoch, seq=excluded.seq,
                item=excluded.item, searchable=excluded.searchable
            WHERE NOT ?7 AND (excluded.epoch, excluded.seq) > (records.epoch, records.seq)",
        )?;
        let mut order = tx.prepare(
            "INSERT INTO record_timeline_order VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(thread_id, item_id) DO NOTHING",
        )?;
        for record in projection.records {
            let (first_epoch, first_seq, seed_order) = record_order(&record)?;
            // Insert explicit order before the record's default insert trigger runs.
            // The foreign key is deferred to the same transaction's commit.
            order.execute(params![
                record.thread_id,
                record.item_id,
                first_epoch,
                first_seq,
                seed_order,
            ])?;
            statement.execute(params![
                record.thread_id,
                record.position.epoch,
                record.position.seq,
                record.item_id,
                record.item.to_string(),
                record.searchable,
                record.seed,
            ])?;
        }
    }
    for cursor in projection.cursors {
        tx.execute(
            "INSERT INTO cursors (thread_id, epoch, seq, head_hash, frame_key) VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(thread_id, epoch) DO UPDATE SET seq=excluded.seq, head_hash=excluded.head_hash,
                frame_key=excluded.frame_key
            WHERE excluded.seq > cursors.seq OR (excluded.seq=cursors.seq AND cursors.head_hash IS NULL)",
            params![cursor.thread_id, cursor.position.epoch, cursor.position.seq, cursor.head_hash, cursor.frame_key],
        )?;
    }
    for meta in projection.meta {
        let read = if meta.field == "readUpTo" {
            let position: Position = serde_json::from_value(meta.value.clone())
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            if position.epoch < 0 || position.seq < 0 {
                return Err(rusqlite::Error::InvalidQuery);
            }
            Some(position)
        } else {
            None
        };
        tx.execute("INSERT INTO meta VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(thread_id, field) DO UPDATE SET value=excluded.value, wall=excluded.wall,
                counter=excluded.counter, device=excluded.device, read_epoch=excluded.read_epoch,
                read_seq=excluded.read_seq
            WHERE CASE WHEN excluded.field='readUpTo'
                THEN (excluded.read_epoch, excluded.read_seq) > (meta.read_epoch, meta.read_seq)
                ELSE (excluded.wall, excluded.counter, excluded.device) > (meta.wall, meta.counter, meta.device)
            END", params![meta.thread_id, meta.field, meta.value.to_string(), meta.hlc.wall, meta.hlc.n,
                meta.hlc.dev, read.as_ref().map(|p| p.epoch), read.as_ref().map(|p| p.seq)])?;
    }
    for state in &projection.meta_sync {
        if state.replace_proofs {
            tx.execute("DELETE FROM meta_envelopes WHERE thread_id=?1", [&state.thread])?;
            tx.execute("DELETE FROM meta WHERE thread_id=?1", [&state.thread])?;
        }
    }
    for envelope in projection.meta_envelopes {
        let thread = envelope["thread"]
            .as_str()
            .ok_or(rusqlite::Error::InvalidQuery)?;
        let signature = envelope["sig"]
            .as_str()
            .ok_or(rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO meta_envelopes VALUES (?1, ?2, ?3)
            ON CONFLICT(thread_id, signature) DO NOTHING",
            params![thread, signature, envelope.to_string()],
        )?;
    }
    for state in projection.meta_sync {
        if state.account.is_empty()
            || state.thread.is_empty()
            || crate::thread_deletion::is_deleted(tx, &state.thread)?
            || state.revision < 0
            || !state
                .revision
                .checked_add(1)
                .is_some_and(|revision| state.value["revision"].as_i64() == Some(revision))
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let key = format!("meta.resume.v0:{}", state.thread);
        let rows = tx.execute(
            "INSERT INTO settings (scope, owner, key, value)
            SELECT 'account', ?1, ?2, ?3 WHERE ?4 = 0 OR EXISTS (
                SELECT 1 FROM settings WHERE scope='account' AND owner=?1 AND key=?2
            )
            ON CONFLICT(scope, owner, key) DO UPDATE SET value=excluded.value
            WHERE json_extract(settings.value, '$.revision') = ?4",
            params![state.account, key, state.value.to_string(), state.revision],
        )?;
        if rows != 1 {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    for accepted in projection.meta_read_admissions {
        if accepted.account.is_empty() || accepted.thread.is_empty() {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let prefix = format!("meta.read.v0:{}:", accepted.thread);
        let mut statement = tx.prepare(
            "INSERT OR IGNORE INTO settings (scope, owner, key, value)
            SELECT 'account', ?1, ?2 || e.signature, 'true' FROM meta_envelopes e
            WHERE e.thread_id=?3 AND e.signature=?4",
        )?;
        for signature in accepted.signatures {
            statement.execute(params![
                accepted.account,
                prefix,
                accepted.thread,
                signature
            ])?;
        }
    }
    for attachment in projection.attachments {
        tx.execute(
            "INSERT INTO attachments VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id, metadata=excluded.metadata,
                file_key=excluded.file_key",
            params![
                attachment.id,
                attachment.thread_id,
                attachment.metadata.to_string(),
                attachment.file_key
            ],
        )?;
    }
    for (sql, entities) in [
        (
            "INSERT OR REPLACE INTO devices VALUES (?1, ?2)",
            projection.devices,
        ),
        (
            "INSERT OR REPLACE INTO machines VALUES (?1, ?2)",
            projection.machines,
        ),
        (
            "INSERT OR REPLACE INTO projects VALUES (?1, ?2)",
            projection.projects,
        ),
    ] {
        for entity in entities {
            tx.execute(sql, params![entity.id, entity.value.to_string()])?;
        }
    }
    Ok(())
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TimelineCursor {
    pub epoch: i64,
    pub seq: i64,
    pub first_epoch: Option<i64>,
    pub first_seq: Option<i64>,
    pub item_id: Option<String>,
    pub seed_order: Option<i64>,
}

impl TimelineCursor {
    fn order(&self, db: &Connection, thread: &str) -> rusqlite::Result<(i64, i64, i64)> {
        match (self.first_epoch, self.first_seq) {
            (Some(epoch), Some(seq)) => return Ok((epoch, seq, self.seed_order.unwrap_or(0))),
            (None, None) => {}
            _ => return Err(rusqlite::Error::InvalidQuery),
        }
        // Legacy callers can anchor by item even when its latest revision moved.
        if let Some(item) = &self.item_id
            && let Some(order) = db
                .query_row(
                    "SELECT first_epoch,first_seq,seed_order FROM record_timeline_order
                     WHERE thread_id=?1 AND item_id=?2",
                    params![thread, item],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?
        {
            return Ok(order);
        }
        Ok((self.epoch, self.seq, self.seed_order.unwrap_or(0)))
    }
}

const TIMELINE_COLUMNS: &str =
    "r.thread_id, r.epoch, r.seq, r.item_id, r.item, o.first_epoch, o.first_seq, o.seed_order";
const TIMELINE_ROWS: &str = "record_timeline_order o CROSS JOIN records r
    ON r.thread_id=o.thread_id AND r.item_id=o.item_id";
const TIMELINE_POSITION: &str = "o.first_epoch, o.first_seq";
const TIMELINE_KEY: &str = "o.first_epoch, o.first_seq, o.seed_order, o.item_id";

const VISIBLE_RECORDS: &str = "AND bosun_record_visible(r.item_id, r.item) = 1";

enum LenientString {
    Missing,
    Null,
    Str(String),
    Other,
}

impl<'de> serde::Deserialize<'de> for LenientString {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = LenientString;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LenientString::Str(v.to_owned()))
            }
            fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(LenientString::Str(v))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(LenientString::Null)
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(LenientString::Null)
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LenientString::Other)
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientString::Other)
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientString::Other)
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientString::Other)
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientString::Other)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientString::Other)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct IsJsonNull(bool);

impl<'de> serde::Deserialize<'de> for IsJsonNull {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = IsJsonNull;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(IsJsonNull(true))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(IsJsonNull(true))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(IsJsonNull(false))
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(IsJsonNull(false))
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(IsJsonNull(false))
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(IsJsonNull(false))
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(IsJsonNull(false))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(IsJsonNull(false))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(IsJsonNull(false))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct IsEmptyJsonArray(bool);

impl<'de> serde::Deserialize<'de> for IsEmptyJsonArray {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = IsEmptyJsonArray;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut empty = true;
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    empty = false;
                }
                Ok(IsEmptyJsonArray(empty))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(IsEmptyJsonArray(false))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(IsEmptyJsonArray(false))
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct LenientNative {
    provider_is_codex: bool,
}

impl<'de> serde::Deserialize<'de> for LenientNative {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = LenientNative;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = LenientNative::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key == "provider" {
                        if let LenientString::Str(s) = map.next_value::<LenientString>()? {
                            out.provider_is_codex = s == "codex";
                        } else {
                            out.provider_is_codex = false;
                        }
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(LenientNative::default()) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientNative::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default)]
struct LenientData {
    origin_is_native: bool,
    tool_is_wait: bool,
    native_child_is_null: bool,
    native_children_is_empty_array: bool,
}

impl<'de> serde::Deserialize<'de> for LenientData {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = LenientData;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = LenientData::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "origin" => {
                            out.origin_is_native = matches!(map.next_value::<LenientString>()?, LenientString::Str(s) if s == "native");
                        }
                        "tool" => {
                            out.tool_is_wait = matches!(map.next_value::<LenientString>()?, LenientString::Str(s) if s == "wait");
                        }
                        "nativeChild" => {
                            out.native_child_is_null = map.next_value::<IsJsonNull>()?.0;
                        }
                        "nativeChildren" => {
                            out.native_children_is_empty_array = map.next_value::<IsEmptyJsonArray>()?.0;
                        }
                        _ => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(out)
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(LenientData::default()) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientData::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct VisibleProbe {
    kind: LenientString,
    status: LenientString,
    native: LenientNative,
    data: LenientData,
}

impl Default for VisibleProbe {
    fn default() -> Self {
        Self {
            kind: LenientString::Missing,
            status: LenientString::Missing,
            native: LenientNative::default(),
            data: LenientData::default(),
        }
    }
}

impl<'de> serde::Deserialize<'de> for VisibleProbe {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = VisibleProbe;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = VisibleProbe::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "kind" => out.kind = map.next_value::<LenientString>()?,
                        "status" => out.status = map.next_value::<LenientString>()?,
                        "native" => out.native = map.next_value::<LenientNative>()?,
                        "data" => out.data = map.next_value::<LenientData>()?,
                        _ => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(out)
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(VisibleProbe::default()) }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(VisibleProbe::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Fast single-pass zero-DOM Rust visibility filter matching SQLite `json_extract` semantics
/// exactly (handles escaped JSON strings, non-object sibling types, and non-string status values).
pub(crate) fn is_visible_record(item_id: &str, item_json: &str) -> bool {
    let Ok(probe) = serde_json::from_str::<VisibleProbe>(item_json) else {
        return true;
    };
    let kind = match &probe.kind {
        LenientString::Str(s) => s.as_str(),
        _ => "",
    };
    if matches!(kind, "thread" | "run" | "snapshot" | "run_progress") {
        return false;
    }
    if item_id == "itm_pr_snapshot" && kind == "notice" {
        return false;
    }
    if kind == "user_message" {
        let completed = match &probe.status {
            LenientString::Missing | LenientString::Null => true,
            LenientString::Str(s) => s == "completed",
            LenientString::Other => false,
        };
        if !completed {
            return false;
        }
    }
    if kind == "subagent"
        && probe.native.provider_is_codex
        && probe.data.origin_is_native
        && probe.data.tool_is_wait
        && probe.data.native_child_is_null
        && probe.data.native_children_is_empty_array
    {
        return false;
    }
    true
}

pub(crate) fn timeline(
    db: &Connection,
    thread: &str,
    before: Option<TimelineCursor>,
    limit: i64,
    visible_only: bool,
) -> rusqlite::Result<Vec<Value>> {
    let order =
        "ORDER BY o.first_epoch DESC, o.first_seq DESC, o.seed_order DESC, o.item_id DESC LIMIT ?2";
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let limit = limit.clamp(1, 200);
    match before {
        Some(cursor) => {
            let (epoch, seq, seed_order) = cursor.order(db, thread)?;
            rows(
                db,
                &format!(
                    "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS}
                     WHERE o.thread_id=?1 AND ({TIMELINE_KEY})<(?3,?4,?5,?6) {filter} {order}"
                ),
                params![
                    thread,
                    limit,
                    epoch,
                    seq,
                    seed_order,
                    cursor.item_id.unwrap_or_default()
                ],
                timeline_record,
            )
        }
        None => rows(
            db,
            &format!(
                "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1 {filter} {order}"
            ),
            params![thread, limit],
            timeline_record,
        ),
    }
}

pub(crate) fn timeline_after(
    db: &Connection,
    thread: &str,
    after: TimelineCursor,
    limit: i64,
    visible_only: bool,
) -> rusqlite::Result<Vec<Value>> {
    let (epoch, seq, seed_order) = after.order(db, thread)?;
    let (columns, cursor) = if after.item_id.is_some() {
        (TIMELINE_KEY, "?2,?3,?5,?6")
    } else {
        (TIMELINE_POSITION, "?2,?3")
    };
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let sql = format!(
        "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1
         AND ({columns})>({cursor}) {filter} ORDER BY {TIMELINE_KEY} LIMIT ?4"
    );
    let limit = limit.clamp(1, 200);
    match after.item_id {
        Some(id) => rows(
            db,
            &sql,
            params![thread, epoch, seq, limit, seed_order, id],
            timeline_record,
        ),
        None => rows(
            db,
            &sql,
            params![thread, epoch, seq, limit],
            timeline_record,
        ),
    }
}

pub(crate) fn timeline_around(
    db: &Connection,
    thread: &str,
    item_id: &str,
    limit: i64,
    visible_only: bool,
) -> rusqlite::Result<Value> {
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let center = db.query_row(
        &format!("SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1 AND o.item_id=?2 {filter}"),
        params![thread, item_id],
        |row| Ok((timeline_record(row)?, TimelineCursor {
            epoch: row.get(1)?,
            seq: row.get(2)?,
            first_epoch: row.get(5)?,
            first_seq: row.get(6)?,
            seed_order: row.get(7)?,
            item_id: Some(item_id.to_owned()),
        })),
    ).optional()?;
    let Some((item, cursor)) = center else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "item": item,
        "older": timeline(db, thread, Some(cursor.clone()), limit, visible_only)?,
        "newer": timeline_after(db, thread, cursor, limit, visible_only)?,
    }))
}

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
fn push_hex6(out: &mut String, cp: u32) {
    let bytes = [
        HEX_LOWER[((cp >> 20) & 0xf) as usize],
        HEX_LOWER[((cp >> 16) & 0xf) as usize],
        HEX_LOWER[((cp >> 12) & 0xf) as usize],
        HEX_LOWER[((cp >> 8) & 0xf) as usize],
        HEX_LOWER[((cp >> 4) & 0xf) as usize],
        HEX_LOWER[(cp & 0xf) as usize],
    ];
    // SAFETY: `HEX_LOWER` contains only ASCII bytes.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&bytes) });
}

// Fixed-width code points make each unigram or bigram a single ASCII FTS term.
fn gram(first: char, second: Option<char>) -> String {
    let mut out = String::with_capacity(if second.is_some() { 13 } else { 7 });
    out.push('g');
    push_hex6(&mut out, first as u32);
    if let Some(second) = second {
        push_hex6(&mut out, second as u32);
    }
    out
}

fn fold(ch: char) -> char {
    if ch.is_ascii() {
        return ch.to_ascii_lowercase();
    }
    let mut lower = ch.to_lowercase();
    let first = lower.next().expect("lowercase code point");
    if lower.next().is_some() { ch } else { first }
}

pub(crate) fn short_grams(text: &str) -> String {
    use std::collections::HashSet;

    let mut seen: HashSet<u64> = HashSet::with_capacity(text.len().min(2048));
    let mut terms = String::with_capacity((text.len().min(4096)) * 12);
    let mut chars = text.chars().map(fold).peekable();
    while let Some(first) = chars.next() {
        let a = first as u32;
        let uni_key = (u64::from(a) << 32) | u64::from(u32::MAX);
        if seen.insert(uni_key) {
            terms.push('g');
            push_hex6(&mut terms, a);
            terms.push(' ');
        }
        if let Some(&second) = chars.peek() {
            let b = second as u32;
            let bi_key = (u64::from(a) << 32) | u64::from(b);
            if seen.insert(bi_key) {
                terms.push('g');
                push_hex6(&mut terms, a);
                push_hex6(&mut terms, b);
                terms.push(' ');
            }
        }
    }
    terms
}

pub(crate) fn search(
    db: &Connection,
    query: &str,
    thread: Option<&str>,
    limit: i64,
    include_archived: bool,
) -> rusqlite::Result<Vec<Value>> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut chars = query.chars().map(fold);
    let first = chars.next().expect("nonempty query");
    let second = chars.next();
    let (index, phrase) = if chars.next().is_none() {
        ("search_short", gram(first, second))
    } else {
        // SQL parameters alone do not escape FTS syntax.
        ("search", format!("\"{}\"", query.replace('"', "\"\"")))
    };
    let limit = limit.clamp(1, 200);
    match thread {
        Some(thread) => rows(
            db,
            // Scan one thread in timeline order. Pass each rowid constraint to
            // FTS so a common term does not drive a database-wide posting scan.
            &format!(
                "SELECT r.thread_id, r.epoch, r.seq, r.item_id, r.item
                FROM records r CROSS JOIN {index} ON {index}.rowid=r.rowid
                WHERE r.thread_id=?3 AND {index} MATCH ?1
                ORDER BY r.epoch DESC, r.seq DESC LIMIT ?2"
            ),
            params![phrase, limit, thread],
            record,
        ),
        None => {
            let (archive_join, archive_filter) = if include_archived {
                ("", "")
            } else {
                (
                    "CROSS JOIN threads t ON t.id=r.thread_id
                     LEFT JOIN search_archive_flags a ON a.thread_id=t.id",
                    "AND COALESCE(a.archived, t.archived)=0",
                )
            };
            // Insertion order is shared across threads, unlike epoch and seq.
            // FTS can walk either index newest-first and stop at the limit.
            rows(
                db,
                &format!(
                    "SELECT r.thread_id, r.epoch, r.seq, r.item_id, r.item
                    FROM {index} CROSS JOIN records r ON r.rowid={index}.rowid
                    {archive_join} WHERE {index} MATCH ?1 {archive_filter} ORDER BY {index}.rowid DESC LIMIT ?2"
                ),
                params![phrase, limit],
                record,
            )
        }
    }
}

fn timeline_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut item = record(row)?;
    item["firstEpoch"] = json!(row.get::<_, i64>(5)?);
    item["firstSeq"] = json!(row.get::<_, i64>(6)?);
    let seed_order: i64 = row.get(7)?;
    if seed_order != 0 {
        item["seedOrder"] = json!(seed_order);
    }
    Ok(item)
}

fn record(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "threadId": row.get::<_, String>(0)?, "epoch": row.get::<_, i64>(1)?,
        "seq": row.get::<_, i64>(2)?, "itemId": row.get::<_, String>(3)?, "item": value(row, 4)?,
    }))
}

pub(crate) fn value(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Value> {
    let text = row
        .get_ref(column)?
        .as_str()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    serde_json::from_str(text).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

pub(crate) fn rows(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<Value>,
) -> rusqlite::Result<Vec<Value>> {
    db.prepare_cached(sql)?.query_map(params, map)?.collect()
}
