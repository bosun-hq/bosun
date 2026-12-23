use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::Value;

use super::model::{
    HistoryOperation, HistoryStage, LocalStoreError, LogPosition, ProjectionBatch,
    SearchResultRow, StoredRecord, TimelineAround, TimelineCursor, TimelineRow,
};
use super::thread_deletion;

pub(crate) fn apply(
    db: &mut Connection,
    mut projection: ProjectionBatch,
    refresh: bool,
) -> Result<(), LocalStoreError> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if let Some(stage) = projection.history_stage.take() {
        if refresh {
            return Err(LocalStoreError::InvalidInput(
                "Invalid cutoff staging update".into(),
            ));
        }
        if !matches!(stage.operation, HistoryOperation::Discard)
            && thread_deletion::is_deleted(&tx, &stage.thread)?
        {
            return Err(LocalStoreError::ThreadDeleted);
        }
        stage_history(&tx, stage, projection)?;
        tx.commit()?;
        return Ok(());
    }
    if refresh {
        tx.execute_batch(
            "CREATE TEMP TABLE retained_meta_envelopes AS SELECT * FROM meta_envelopes;
             CREATE TEMP TABLE retained_search_archives AS SELECT * FROM search_archive_flags;
             DELETE FROM threads; DELETE FROM devices; DELETE FROM machines; DELETE FROM projects;",
        )?;
    }
    let search_archives = std::mem::take(&mut projection.search_archives);
    write(&tx, projection)?;
    if refresh {
        tx.execute_batch(
            "INSERT OR IGNORE INTO meta_envelopes
             SELECT r.* FROM retained_meta_envelopes r JOIN threads t ON t.id=r.thread_id;
             INSERT OR IGNORE INTO search_archive_flags
             SELECT r.* FROM retained_search_archives r JOIN threads t ON t.id=r.thread_id;
             DROP TABLE retained_meta_envelopes;
             DROP TABLE retained_search_archives;",
        )?;
    }
    for flag in search_archives {
        match flag.archived {
            Some(archived) => tx.execute(
                "INSERT INTO search_archive_flags (thread_id, archived) VALUES (?1, ?2)
                 ON CONFLICT(thread_id) DO UPDATE SET archived=excluded.archived",
                params![flag.thread, archived],
            )?,
            None => tx.execute(
                "DELETE FROM search_archive_flags WHERE thread_id=?1",
                [&flag.thread],
            )?,
        };
    }
    tx.execute_batch(
        "DELETE FROM attachment_cache WHERE NOT EXISTS (
            SELECT 1 FROM attachments WHERE attachments.id=attachment_cache.id
                AND attachments.file_key=attachment_cache.file_key
        );",
    )?;
    tx.commit()?;
    Ok(())
}

fn reset_thread_history(tx: &Transaction<'_>, thread: &str) -> rusqlite::Result<()> {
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
    projection: ProjectionBatch,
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
            params![id, thread, epoch, seq, hash],
            |row| row.get(0),
        )?;
        if !anchored || projection.threads.len() != 1 || projection.threads[0].id != thread {
            return Err(rusqlite::Error::InvalidQuery);
        }
        reset_thread_history(tx, &thread)?;
        write(
            tx,
            ProjectionBatch {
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
    let mut records = tx.prepare(
        "INSERT INTO history_stage_records VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
        ON CONFLICT(stage,item_id) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq,
            item=excluded.item,searchable=excluded.searchable
        WHERE NOT ?10 AND (excluded.epoch,excluded.seq) > (history_stage_records.epoch,history_stage_records.seq)",
    )?;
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

fn record_order(record: &StoredRecord) -> rusqlite::Result<(i64, i64, i64)> {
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

fn write(tx: &Transaction<'_>, projection: ProjectionBatch) -> rusqlite::Result<()> {
    for thread in projection.threads {
        tx.execute(
            "INSERT INTO threads VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET machine_id=excluded.machine_id, project_id=excluded.project_id,
            header=excluded.header,
            unread=CASE WHEN ?8 THEN threads.unread ELSE excluded.unread END,
            pinned=CASE WHEN ?8 THEN threads.pinned ELSE excluded.pinned END,
            archived=CASE WHEN ?8 THEN threads.archived ELSE excluded.archived END",
            params![
                thread.id,
                thread.machine_id,
                thread.project_id,
                thread.header.to_string(),
                thread.unread,
                thread.pinned,
                thread.archived,
                thread.preserve_local_flags
            ],
        )?;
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
            params![
                cursor.thread_id,
                cursor.position.epoch,
                cursor.position.seq,
                cursor.head_hash,
                cursor.frame_key
            ],
        )?;
    }
    for meta in projection.meta {
        let read = if meta.field == "readUpTo" {
            let position: LogPosition = serde_json::from_value(meta.value.clone())
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            if position.epoch < 0 || position.seq < 0 {
                return Err(rusqlite::Error::InvalidQuery);
            }
            Some(position)
        } else {
            None
        };
        tx.execute(
            "INSERT INTO meta VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(thread_id, field) DO UPDATE SET value=excluded.value, wall=excluded.wall,
                counter=excluded.counter, device=excluded.device, read_epoch=excluded.read_epoch,
                read_seq=excluded.read_seq
            WHERE CASE WHEN excluded.field='readUpTo'
                THEN (excluded.read_epoch, excluded.read_seq) > (meta.read_epoch, meta.read_seq)
                ELSE (excluded.wall, excluded.counter, excluded.device) > (meta.wall, meta.counter, meta.device)
            END",
            params![
                meta.thread_id,
                meta.field,
                meta.value.to_string(),
                meta.hlc.wall,
                meta.hlc.n,
                meta.hlc.dev,
                read.map(|p| p.epoch),
                read.map(|p| p.seq)
            ],
        )?;
    }
    for state in &projection.meta_sync {
        if state.replace_proofs {
            tx.execute(
                "DELETE FROM meta_envelopes WHERE thread_id=?1",
                [&state.thread],
            )?;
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
            || thread_deletion::is_deleted(tx, &state.thread)?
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

fn cursor_order(
    cursor: &TimelineCursor,
    db: &Connection,
    thread: &str,
) -> rusqlite::Result<(i64, i64, i64)> {
    match (cursor.first_epoch, cursor.first_seq) {
        (Some(epoch), Some(seq)) => return Ok((epoch, seq, cursor.seed_order.unwrap_or(0))),
        (None, None) => {}
        _ => return Err(rusqlite::Error::InvalidQuery),
    }
    if let Some(item) = &cursor.item_id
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
    Ok((cursor.epoch, cursor.seq, cursor.seed_order.unwrap_or(0)))
}

const TIMELINE_COLUMNS: &str =
    "r.thread_id, r.epoch, r.seq, r.item_id, r.item, o.first_epoch, o.first_seq, o.seed_order";
const TIMELINE_ROWS: &str = "record_timeline_order o CROSS JOIN records r
    ON r.thread_id=o.thread_id AND r.item_id=o.item_id";
const TIMELINE_POSITION: &str = "o.first_epoch, o.first_seq";
const TIMELINE_KEY: &str = "o.first_epoch, o.first_seq, o.seed_order, o.item_id";
const VISIBLE_RECORDS: &str = "AND bosun_record_visible(r.item_id, r.item) = 1";

pub(crate) fn is_visible_record(item_id: &str, item_json: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(item_json) else {
        return true;
    };
    let kind = val.get("kind").and_then(Value::as_str).unwrap_or("");
    if matches!(kind, "thread" | "run" | "snapshot" | "run_progress") {
        return false;
    }
    if item_id == "itm_pr_snapshot" && kind == "notice" {
        return false;
    }
    if kind == "user_message" {
        let completed = match val.get("status") {
            None | Some(Value::Null) => true,
            Some(Value::String(s)) => s == "completed",
            _ => false,
        };
        if !completed {
            return false;
        }
    }
    if kind == "subagent"
        && val.pointer("/native/provider").and_then(Value::as_str) == Some("codex")
        && val.pointer("/data/origin").and_then(Value::as_str) == Some("native")
        && val.pointer("/data/tool").and_then(Value::as_str) == Some("wait")
        && matches!(val.pointer("/data/nativeChild"), Some(Value::Null))
        && val
            .pointer("/data/nativeChildren")
            .and_then(Value::as_array)
            .is_some_and(|a| a.is_empty())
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
) -> rusqlite::Result<Vec<TimelineRow>> {
    let order =
        "ORDER BY o.first_epoch DESC, o.first_seq DESC, o.seed_order DESC, o.item_id DESC LIMIT ?2";
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let limit = limit.clamp(1, 200);
    match before {
        Some(cursor) => {
            let (epoch, seq, seed_order) = cursor_order(&cursor, db, thread)?;
            let sql = format!(
                "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS}
                 WHERE o.thread_id=?1 AND ({TIMELINE_KEY})<(?3,?4,?5,?6) {filter} {order}"
            );
            db.prepare_cached(&sql)?
                .query_map(
                    params![
                        thread,
                        limit,
                        epoch,
                        seq,
                        seed_order,
                        cursor.item_id.unwrap_or_default()
                    ],
                    timeline_row,
                )?
                .collect()
        }
        None => {
            let sql = format!(
                "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1 {filter} {order}"
            );
            db.prepare_cached(&sql)?
                .query_map(params![thread, limit], timeline_row)?
                .collect()
        }
    }
}

pub(crate) fn timeline_after(
    db: &Connection,
    thread: &str,
    after: TimelineCursor,
    limit: i64,
    visible_only: bool,
) -> rusqlite::Result<Vec<TimelineRow>> {
    let (epoch, seq, seed_order) = cursor_order(&after, db, thread)?;
    let (columns, cursor_expr) = if after.item_id.is_some() {
        (TIMELINE_KEY, "?2,?3,?5,?6")
    } else {
        (TIMELINE_POSITION, "?2,?3")
    };
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let sql = format!(
        "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1
         AND ({columns})>({cursor_expr}) {filter} ORDER BY {TIMELINE_KEY} LIMIT ?4"
    );
    let limit = limit.clamp(1, 200);
    match after.item_id {
        Some(id) => db
            .prepare_cached(&sql)?
            .query_map(
                params![thread, epoch, seq, limit, seed_order, id],
                timeline_row,
            )?
            .collect(),
        None => db
            .prepare_cached(&sql)?
            .query_map(params![thread, epoch, seq, limit], timeline_row)?
            .collect(),
    }
}

pub(crate) fn timeline_around(
    db: &Connection,
    thread: &str,
    item_id: &str,
    limit: i64,
    visible_only: bool,
) -> rusqlite::Result<Option<TimelineAround>> {
    let filter = if visible_only { VISIBLE_RECORDS } else { "" };
    let center = db
        .query_row(
            &format!(
                "SELECT {TIMELINE_COLUMNS} FROM {TIMELINE_ROWS} WHERE o.thread_id=?1 AND o.item_id=?2 {filter}"
            ),
            params![thread, item_id],
            |row| {
                let item = timeline_row(row)?;
                let cursor = TimelineCursor {
                    epoch: item.epoch,
                    seq: item.seq,
                    first_epoch: Some(item.first_epoch),
                    first_seq: Some(item.first_seq),
                    seed_order: item.seed_order,
                    item_id: Some(item_id.to_owned()),
                };
                Ok((item, cursor))
            },
        )
        .optional()?;
    let Some((item, cursor)) = center else {
        return Ok(None);
    };
    Ok(Some(TimelineAround {
        item,
        older: timeline(db, thread, Some(cursor.clone()), limit, visible_only)?,
        newer: timeline_after(db, thread, cursor, limit, visible_only)?,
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
    // SAFETY: HEX_LOWER contains only ASCII hex bytes.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&bytes) });
}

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
) -> rusqlite::Result<Vec<SearchResultRow>> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut chars = query.chars().map(fold);
    let first = chars.next().expect("nonempty query");
    let second = chars.next();
    let (index, phrase) = if chars.next().is_none() {
        ("search_short", gram(first, second))
    } else {
        ("search", format!("\"{}\"", query.replace('"', "\"\"")))
    };
    let limit = limit.clamp(1, 200);
    match thread {
        Some(thread) => {
            let sql = format!(
                "SELECT r.thread_id, r.epoch, r.seq, r.item_id, r.item
                 FROM records r CROSS JOIN {index} ON {index}.rowid=r.rowid
                 WHERE r.thread_id=?3 AND {index} MATCH ?1
                 ORDER BY r.epoch DESC, r.seq DESC LIMIT ?2"
            );
            db.prepare_cached(&sql)?
                .query_map(params![phrase, limit, thread], search_row)?
                .collect()
        }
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
            let sql = format!(
                "SELECT r.thread_id, r.epoch, r.seq, r.item_id, r.item
                 FROM {index} CROSS JOIN records r ON r.rowid={index}.rowid
                 {archive_join} WHERE {index} MATCH ?1 {archive_filter}
                 ORDER BY {index}.rowid DESC LIMIT ?2"
            );
            db.prepare_cached(&sql)?
                .query_map(params![phrase, limit], search_row)?
                .collect()
        }
    }
}

fn timeline_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelineRow> {
    let seed_raw: i64 = row.get(7)?;
    Ok(TimelineRow {
        thread_id: row.get(0)?,
        epoch: row.get(1)?,
        seq: row.get(2)?,
        item_id: row.get(3)?,
        item: json_col(row, 4)?,
        first_epoch: row.get(5)?,
        first_seq: row.get(6)?,
        seed_order: (seed_raw != 0).then_some(seed_raw),
    })
}

fn search_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SearchResultRow> {
    Ok(SearchResultRow {
        thread_id: row.get(0)?,
        epoch: row.get(1)?,
        seq: row.get(2)?,
        item_id: row.get(3)?,
        item: json_col(row, 4)?,
    })
}

pub(crate) fn json_col(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Value> {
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
