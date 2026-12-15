use super::*;
use std::{path::Path, time::Instant};

fn batch(value: JsonValue) -> Projection {
    serde_json::from_value(value).unwrap()
}

fn fixture() -> (tempfile::TempDir, Connection) {
    let directory = tempfile::tempdir().unwrap();
    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    (directory, db)
}

fn count(db: &Connection, query: &str) -> i64 {
    db.query_row(query, [], |row| row.get(0)).unwrap()
}

fn snapshot() -> JsonValue {
    json!({
        "threads": [{"id":"thread","machineId":"machine","header":{},"unread":1,"pinned":false,"archived":false}],
        "cursors": [{"threadId":"thread","epoch":0,"seq":10}],
        "records": [{"threadId":"thread","epoch":0,"seq":10,"itemId":"item","item":"old secret", "searchable":"old secret"}],
        "meta": [{"threadId":"thread","field":"title","value":"Title","hlc":{"wall":5,"n":0,"dev":"device"}}]
    })
}

fn tail() -> JsonValue {
    json!({
        "records": [{"threadId":"thread","epoch":1,"seq":1,"itemId":"item","item":"new secret", "searchable":"new secret"}],
        "cursors": [{"threadId":"thread","epoch":1,"seq":1}],
        "meta": [{"threadId":"thread","field":"title","value":"Stale","hlc":{"wall":4,"n":0,"dev":"device"}}]
    })
}

fn open_fixture_connection(path: &Path, key: &[u8; 32]) -> Connection {
    let db = Connection::open(path).unwrap();
    assert_eq!(
        unsafe { rusqlite::ffi::sqlite3_key(db.handle(), key.as_ptr().cast(), 32) },
        rusqlite::ffi::SQLITE_OK,
    );
    db.create_scalar_function(
        "bosun_short_grams",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |context| Ok(projection::short_grams(&context.get::<String>(0)?)),
    )
    .unwrap();
    db
}

fn main_v4_fixture(path: &Path, key: &[u8; 32]) -> Connection {
    let db = open_fixture_connection(path, key);
    // Build the deployed v4 layout with its original migrations, before any
    // replay tables or cursor columns exist.
    db.execute_batch(include_str!("schema.sql")).unwrap();
    db.execute_batch(include_str!("records-v3.sql")).unwrap();
    db.execute_batch(include_str!("search-v2.sql")).unwrap();
    db.execute_batch(
        r#"INSERT INTO threads VALUES ('thread', 'machine', NULL, '{"title":"Saved thread"}', 2, 1, 0);
           INSERT INTO cursors VALUES ('thread', 0, 10, 'verified-head');
           INSERT INTO records(thread_id, epoch, seq, item_id, item, searchable)
               VALUES ('thread', 0, 10, 'item', '{"kind":"assistant_message","ts":42}', 'retained text');
           INSERT INTO meta VALUES ('thread', 'title', '"Saved title"', 5, 0, 'device', NULL, NULL);
           INSERT INTO settings VALUES ('local', '', 'draft', '"Saved draft"');"#,
    )
    .unwrap();
    db.execute_batch(include_str!("thread-index-v4.sql"))
        .unwrap();
    db.pragma_update(None, "user_version", 4).unwrap();
    db
}

fn drop_frame_replay_schema(db: &Connection) {
    db.execute_batch(
        "ALTER TABLE cursors DROP COLUMN frame_key;
         DROP TABLE frame_counters;
         DROP TABLE frame_clock;",
    )
    .unwrap();
}

fn drop_timeline_order_schema(db: &Connection) {
    db.execute_batch(
        "DROP TRIGGER record_timeline_order_insert; DROP TABLE record_timeline_order;",
    )
    .unwrap();
}

#[test]
fn migrates_v4_and_preserves_the_projection() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.sqlite");
    let key = [42_u8; 32];
    drop(main_v4_fixture(&path, &key));

    let mut db = connection::open(&path, &key).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        7,
    );
    let cursor = db
        .query_row("SELECT seq, head_hash, frame_key FROM cursors", [], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .unwrap();
    assert_eq!(cursor, (10, "verified-head".into(), None));
    let header = db
        .query_row("SELECT header FROM threads", [], |row| {
            projection::value(row, 0)
        })
        .unwrap();
    assert_eq!(
        header["cachedIndex"],
        json!({"title":"Saved thread","updatedAt":42,"messageCount":1})
    );
    let item: String = db.query_row(
        "SELECT item_id FROM records JOIN search ON search.rowid = records.rowid WHERE search MATCH 'retained'",
        [],
        |row| row.get(0),
    ).unwrap();
    assert_eq!(item, "item");
    assert_eq!(
        db.query_row("SELECT value FROM meta", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        json!("Saved title"),
    );
    assert_eq!(
        db.query_row("SELECT value FROM settings", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        json!("Saved draft"),
    );
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "boot", 0, 42, 42).unwrap(),
        "accepted"
    );
    drop(db);

    let mut db = connection::open(&path, &key).unwrap();
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "boot", 0, 42, 42).unwrap(),
        "replay"
    );
}

fn metadata_v5_fixture(path: &Path, key: &[u8; 32]) -> (Connection, &'static str) {
    let db = main_v4_fixture(path, key);
    // Build the landed v5 layout, including #171's additive seed ordering.
    db.execute_batch(include_str!("meta-v5.sql")).unwrap();
    db.execute_batch(include_str!("snapshot-order.sql"))
        .unwrap();
    db.execute(
        "INSERT INTO snapshot_item_order VALUES ('thread', 'item', 3)",
        [],
    )
    .unwrap();
    let proof = concat!(
        r#"{"v":0,"t":"meta","thread":"thread","author":"device","key":"k1","#,
        r#""nonce":"HR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0d","#,
        r#""ct":"rFmbzvLHcybh20KKKGAifHEAfqgL0d0LRo5AHMRFsuhWnPEM8YQpMS7onOVjYzb_3xi5_qmdVSLONdQQSVWSRp-mDpZcg2wT7UgijVR0mj0GQFkkm8__4fbcXV32","#,
        r#""sig":"PIZEux4qF80Z49ixCQOS7kf2woR9sdGUIQEp46oFbpMlqsU4ZGe-L4tL98Zr-dPCzP6qCYEAzqXbLloQdtvFAA"}"#,
    );
    let envelope: JsonValue = serde_json::from_str(proof).unwrap();
    let signature = envelope["sig"].as_str().unwrap();
    db.execute(
        "INSERT INTO meta_envelopes (thread_id, signature, envelope) VALUES (?1, ?2, ?3)",
        params!["thread", signature, proof],
    )
    .unwrap();
    db.pragma_update(None, "user_version", 5).unwrap();
    (db, proof)
}

#[test]
fn migrates_metadata_v5_without_rewriting_the_signed_proof() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.sqlite");
    let key = [42_u8; 32];
    let (db, proof) = metadata_v5_fixture(&path, &key);
    drop(db);

    let mut db = connection::open(&path, &key).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        7,
    );
    let cursor = db
        .query_row(
            "SELECT seq, head_hash, frame_key FROM cursors WHERE thread_id='thread' AND epoch=0",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(cursor, (10, "verified-head".into(), None));
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "boot", 0, 42, 42).unwrap(),
        "accepted",
    );
    drop(db);

    let mut db = connection::open(&path, &key).unwrap();
    let envelope: JsonValue = serde_json::from_str(proof).unwrap();
    let signature = envelope["sig"].as_str().unwrap();
    let stored: String = db
        .query_row(
            "SELECT envelope FROM meta_envelopes WHERE thread_id=?1 AND signature=?2",
            params!["thread", signature],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored, proof);
    assert_eq!(
        db.query_row("SELECT seed_order FROM record_timeline_order", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        3,
    );
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "boot", 0, 42, 42).unwrap(),
        "replay",
    );
}

#[test]
fn metadata_v5_migration_rolls_back_partial_v6_schema() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.sqlite");
    let key = [42_u8; 32];
    let (db, proof) = metadata_v5_fixture(&path, &key);
    // Force the last migration statement to fail after the first two have run.
    db.execute_batch("CREATE TABLE frame_clock (fixture INTEGER)")
        .unwrap();
    drop(db);

    let Err(error) = connection::open(&path, &key) else {
        panic!("the conflicting table should block the migration");
    };
    assert_eq!(error.code(), "Could not create frame replay state");

    let db = open_fixture_connection(&path, &key);
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        5,
    );
    let pending_changes: i64 = db
        .query_row(
            "SELECT (SELECT count(*) FROM pragma_table_info('cursors') WHERE name='frame_key')
                  + (SELECT count(*) FROM sqlite_schema WHERE name='frame_counters')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(pending_changes, 0);
    let stored: String = db
        .query_row(
            "SELECT envelope FROM meta_envelopes WHERE thread_id='thread'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored, proof);
    let cursor: (i64, String) = db
        .query_row(
            "SELECT seq, head_hash FROM cursors WHERE thread_id='thread' AND epoch=0",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(cursor, (10, "verified-head".into()));
    assert_eq!(
        db.query_row("SELECT seed_order FROM snapshot_item_order", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        3,
    );

    db.execute_batch("DROP TABLE frame_clock").unwrap();
    drop(db);
    let db = connection::open(&path, &key).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        7,
    );
}

#[test]
fn v6_timeline_order_migration_preserves_the_cached_seed_tie() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.sqlite");
    let key = [42_u8; 32];
    let (db, proof) = metadata_v5_fixture(&path, &key);
    db.execute_batch(include_str!("frame-replay-v6.sql"))
        .unwrap();
    db.pragma_update(None, "user_version", 6).unwrap();
    drop(db);

    let db = connection::open(&path, &key).unwrap();
    let timeline = raw_timeline(&db, "thread", None, 1).unwrap();
    assert_eq!(
        timeline[0],
        json!({
            "threadId":"thread", "itemId":"item", "epoch":0, "seq":10,
            "firstEpoch":0, "firstSeq":10, "seedOrder":3,
            "item":{"kind":"assistant_message","ts":42}
        })
    );
    let retained_proof: String = db
        .query_row("SELECT envelope FROM meta_envelopes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(retained_proof, proof);

    // A normal six-column record insert also appears without an explicit order.
    db.execute(
        "INSERT INTO records VALUES ('thread', 1, 9, 'raw', '{}', '')",
        [],
    )
    .unwrap();
    let raw = &raw_timeline(&db, "thread", None, 1).unwrap()[0];
    assert_eq!(raw["itemId"], "raw");
    assert_eq!(raw["firstEpoch"], 1);
    assert_eq!(raw["firstSeq"], 9);
}

#[test]
fn frame_replay_uses_signed_expiry_and_persists_both_high_water_marks_and_clock() {
    let (directory, mut db) = fixture();
    let wall = 1_000_000;
    let at = wall + 30_000;
    let expiry = at + 120_000;
    let accept = |db: &mut Connection, boot: &str, n, signed_at, now| {
        accept_frame(db, "thread", "author", boot, n, signed_at, now).unwrap()
    };
    assert_eq!(accept(&mut db, "boot", 99, at + 1, wall), "stale_frame");
    assert_eq!(accept(&mut db, "boot", 4, at, wall), "accepted");
    for boot in 1..16 {
        assert_eq!(accept(&mut db, &boot.to_string(), 0, at, wall), "accepted");
    }
    assert_eq!(accept(&mut db, "new", 0, at, wall), "too_many_boots");
    assert_eq!(
        accept_frame(&mut db, "thread", "other-author", "boot", 0, at, wall).unwrap(),
        "accepted"
    );
    assert_eq!(
        accept_frame(&mut db, "other-thread", "author", "boot", 0, at, wall).unwrap(),
        "accepted"
    );
    drop(db);

    let path = directory.path().join("test.sqlite");
    let mut db = connection::open(&path, &[42; 32]).unwrap();
    assert_eq!(accept(&mut db, "boot", 4, at, wall - 1), "replay");
    assert_eq!(accept(&mut db, "boot", 5, at - 1, wall), "replay");
    assert_eq!(accept(&mut db, "new", 0, expiry, expiry), "too_many_boots");
    assert_eq!(accept(&mut db, "boot", 4, at, expiry), "replay");
    assert_eq!(accept(&mut db, "boot", 5, at, expiry), "accepted");
    assert_eq!(accept(&mut db, "boot", 5, at, expiry + 1), "stale_frame");
    drop(db);

    let mut db = connection::open(&path, &[42; 32]).unwrap();
    assert_eq!(accept(&mut db, "boot", 5, at, wall), "stale_frame");
    assert_eq!(accept(&mut db, "new", 0, expiry + 1, wall), "accepted");
    let retained: i64 = db
        .query_row(
            "SELECT count(*) FROM frame_counters WHERE thread='thread' AND author='author'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retained, 1);
}

#[test]
fn a_failed_frame_write_rolls_back_the_clock_floor_and_eviction() {
    let (_directory, mut db) = fixture();
    let at = 1_000_000;
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "old", 0, at, at).unwrap(),
        "accepted"
    );
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_frame BEFORE INSERT ON frame_counters WHEN NEW.boot='new'
         BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;",
    )
    .unwrap();
    let later = at + 120_001;
    assert!(accept_frame(&mut db, "thread", "author", "new", 0, later, later).is_err());

    // If the failed write committed the floor or eviction, this would be stale or accepted.
    assert_eq!(
        accept_frame(&mut db, "thread", "author", "old", 0, at, at).unwrap(),
        "replay"
    );
}

#[test]
fn encrypted_file_requires_the_original_key() {
    let (directory, mut db) = fixture();
    let path = directory.path().join("test.sqlite");
    let version: String = db
        .query_row("PRAGMA cipher_version", [], |row| row.get(0))
        .unwrap();
    let provider: String = db
        .query_row("PRAGMA cipher_provider", [], |row| row.get(0))
        .unwrap();
    eprintln!("SQLCipher {version} ({provider})");
    write_setting(
        &db,
        "local",
        "",
        "draft",
        json!("private fixture plaintext"),
    )
    .unwrap();
    let header =
        json!({"cachedIndex":{"title":"private cached thread","updatedAt":42,"messageCount":1}});
    projection::apply(&mut db, batch(json!({
        "threads": [{"id":"thread","machineId":"machine","header":header,"unread":0,"pinned":false,"archived":false}]
    })), false).unwrap();
    drop(db);
    let bytes = std::fs::read(&path).unwrap();
    assert!(!bytes.starts_with(b"SQLite format 3"));
    assert!(
        !bytes
            .windows(b"private fixture plaintext".len())
            .any(|window| window == b"private fixture plaintext")
    );
    assert!(
        !bytes
            .windows(b"private cached thread".len())
            .any(|window| window == b"private cached thread")
    );
    let unkeyed = Connection::open(&path).unwrap();
    assert!(
        unkeyed
            .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row
                .get::<_, i64>(0))
            .is_err()
    );
    assert!(connection::open(&path, &[43; 32]).is_err());
    let reopened = connection::open(&path, &[42; 32]).unwrap();
    assert_eq!(
        reopened
            .query_row("SELECT header FROM threads", [], |row| projection::value(
                row, 0
            ))
            .unwrap(),
        header
    );
    assert_eq!(
        reopened
            .query_row("SELECT value FROM settings", [], |row| projection::value(
                row, 0
            ))
            .unwrap(),
        json!("private fixture plaintext")
    );
}

#[test]
fn backfills_an_idle_verified_thread_on_offline_reopen() {
    let (directory, mut db) = fixture();
    projection::apply(&mut db, batch(json!({
        "threads": [{"id":"thread","machineId":"machine","header":{"runtime":"codex"},"unread":2,"pinned":true,"archived":true}],
        "cursors": [{"threadId":"thread","epoch":0,"seq":3,"headHash":"verified-head"}],
        "records": [
            {"threadId":"thread","epoch":0,"seq":1,"itemId":"first","searchable":"",
             "item":{"kind":"user_message","status":"completed","ts":2,"data":{"text":"Cached conversation"}}},
            {"threadId":"thread","epoch":0,"seq":2,"itemId":"reply","searchable":"",
             "item":{"kind":"assistant_message","status":"completed","ts":3,"data":{"text":"Reply"}}},
            {"threadId":"thread","epoch":0,"seq":3,"itemId":"queued","searchable":"",
             "item":{"kind":"user_message","status":"pending","ts":4,"data":{"text":"Queued"}}}
        ]
    })), false).unwrap();
    drop_frame_replay_schema(&db);
    drop_timeline_order_schema(&db);
    db.pragma_update(None, "user_version", 3).unwrap();
    drop(db);

    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    let (header, unread, pinned, archived) = db
        .query_row(
            "SELECT header, unread, pinned, archived FROM threads",
            [],
            |row| {
                Ok((
                    projection::value(row, 0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, bool>(3)?,
                ))
            },
        )
        .unwrap();
    assert_eq!((unread, pinned, archived), (2, true, true));
    assert_eq!(
        header,
        json!({
            "runtime":"codex",
            "cachedIndex":{"title":"Cached conversation","updatedAt":4,"messageCount":2}
        })
    );
}

#[test]
fn fresh_snapshot_and_tail_match_an_in_place_refresh() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    projection::apply(&mut db, batch(tail()), false).unwrap();
    let expected = raw_timeline(&db, "thread", None, 50).unwrap();
    assert_eq!(expected[0]["item"], "new secret");
    let expected_search = vec![json!({
        "threadId": "thread", "itemId": "item", "epoch": 1, "seq": 1, "item": "new secret",
    })];
    assert_eq!(
        db.query_row("SELECT value FROM meta", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        "Title"
    );
    assert!(
        projection::search(&db, "old secret", None, 50, false)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        projection::search(&db, "new secret", None, 50, false).unwrap(),
        expected_search
    );

    let (_fresh, mut fresh) = fixture();
    projection::apply(&mut fresh, batch(snapshot()), false).unwrap();
    projection::apply(&mut fresh, batch(tail()), false).unwrap();
    assert_eq!(raw_timeline(&fresh, "thread", None, 50).unwrap(), expected);

    write_setting(&db, "local", "", "draft", json!("unsynced")).unwrap();
    write_setting(&db, "account", "account1", "model", json!("default")).unwrap();
    enqueue(&db, "first", json!({"text":"pending"})).unwrap();

    let mut stale_thread = snapshot()["threads"][0].clone();
    stale_thread["id"] = json!("stale-thread");
    projection::apply(&mut db, batch(json!({"threads":[stale_thread]})), false).unwrap();

    let mut replacement = snapshot();
    for collection in ["records", "cursors", "meta"] {
        replacement[collection]
            .as_array_mut()
            .unwrap()
            .extend(tail()[collection].as_array().unwrap().iter().cloned());
    }
    projection::apply(&mut db, batch(replacement.clone()), true).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM threads", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(raw_timeline(&db, "thread", None, 50).unwrap(), expected);
    assert_eq!(
        db.query_row("SELECT count(*) FROM cursors", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM settings", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(pending_commands(&db, 10).unwrap()[0]["id"], "first");

    replacement["records"][1]["seq"] = json!(-1);
    assert!(projection::apply(&mut db, batch(replacement), true).is_err());
    assert_eq!(raw_timeline(&db, "thread", None, 50).unwrap(), expected);
    assert_eq!(
        projection::search(&db, "new secret", None, 50, false).unwrap(),
        expected_search
    );
}

#[test]
fn outbox_is_fifo_and_deduplicates_acknowledged_ids() {
    let (_directory, db) = fixture();
    enqueue(&db, "b", json!("one")).unwrap();
    enqueue(&db, "a", json!("two")).unwrap();
    enqueue(&db, "b", json!("replacement")).unwrap();
    assert_eq!(
        pending_commands(&db, 10).unwrap(),
        vec![
            json!({"id":"b","command":"one"}),
            json!({"id":"a","command":"two"}),
        ]
    );
    acknowledge(&db, "b").unwrap();
    acknowledge(&db, "b").unwrap();
    enqueue(&db, "b", json!("replayed")).unwrap();
    assert_eq!(
        pending_commands(&db, 10).unwrap(),
        vec![json!({"id":"a","command":"two"})]
    );
}

#[test]
fn loads_first_screen_of_5000_messages() {
    let (directory, mut db) = fixture();
    let mut input = snapshot();
    input["records"] =
        json!((1..=5000).map(|seq| json!({
        "threadId":"thread", "epoch":0, "seq":seq, "itemId":format!("item-{seq}"),
        "item":{"text":"Synthetic message ".repeat(25)}, "searchable":"synthetic message",
    })).collect::<Vec<_>>());
    input["cursors"][0]["seq"] = json!(5000);
    projection::apply(&mut db, batch(input), false).unwrap();
    drop(db);
    // Measure the first page on a freshly opened, unlocked connection.
    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    let start = Instant::now();
    let page = raw_timeline(&db, "thread", None, 50).unwrap();
    let elapsed = start.elapsed();
    eprintln!("50 of 5,000: {elapsed:?}");
    assert_eq!(page.len(), 50);
    assert_eq!(page[0]["seq"], 5000);
    assert_eq!(page[49]["seq"], 4951);
    #[cfg(target_os = "macos")]
    assert!(elapsed.as_millis() < 100);
    let next = raw_timeline(
        &db,
        "thread",
        Some(projection::TimelineCursor {
            epoch: 0,
            seq: 4951,
            first_epoch: None,
            first_seq: None,
            item_id: None,
            seed_order: None,
        }),
        50,
    )
    .unwrap();
    assert_eq!(next[0]["seq"], 4950);
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires an unlocked macOS Keychain"]
fn opens_and_recovers_with_host_credential() {
    use bosun_credentials::{Credential, Zeroizing, delete, get_bytes, set_bytes};
    use connection::OpenError;
    let directory = tempfile::tempdir().unwrap();
    let name = format!(
        "sqlcipher-test-{}",
        directory.path().file_name().unwrap().to_string_lossy()
    );
    let key = Credential::Host(&name);
    struct Cleanup<'a>(Credential<'a>);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            let _ = delete(self.0);
        }
    }
    let _cleanup = Cleanup(key);
    let session = connection::open_secured(directory.path(), key, false).unwrap();
    assert_eq!(get_bytes(key).unwrap().unwrap().len(), 32);
    enqueue(&session.db, "command", json!(42)).unwrap();
    // A second host cannot open or reset while this one owns the file.
    for reset in [false, true] {
        assert!(matches!(
            connection::open_secured(directory.path(), key, reset),
            Err(OpenError::Busy)
        ));
    }
    drop(session);
    let session = connection::open_secured(directory.path(), key, false).unwrap();
    assert_eq!(pending_commands(&session.db, 10).unwrap()[0]["command"], 42);
    drop(session);
    assert!(
        matches!(connection::open_secured(directory.path(), key, true),
        Err(OpenError::Other(message)) if message == "STORE_RESET_NOT_ALLOWED")
    );

    delete(key).unwrap();
    assert!(matches!(
        connection::open_secured(directory.path(), key, false),
        Err(OpenError::CredentialMissing)
    ));
    let path = directory.path().join("client.sqlite");
    let bytes = std::fs::read(&path).unwrap();
    set_bytes(key, &Zeroizing::new(vec![9; 32])).unwrap();
    assert!(matches!(
        connection::open_secured(directory.path(), key, false),
        Err(OpenError::Unreadable)
    ));
    assert_eq!(std::fs::read(&path).unwrap(), bytes);

    let mut session = connection::open_secured(directory.path(), key, true).unwrap();
    assert!(pending_commands(&session.db, 10).unwrap().is_empty());
    assert_ne!(&get_bytes(key).unwrap().unwrap()[..], &[9; 32]);
    projection::apply(&mut session.db, batch(snapshot()), true).unwrap();
    assert_eq!(
        raw_timeline(&session.db, "thread", None, 50).unwrap().len(),
        1
    );
    drop(session);

    // A missing key can be recovered directly as well.
    delete(key).unwrap();
    let session = connection::open_secured(directory.path(), key, true).unwrap();
    assert!(
        raw_timeline(&session.db, "thread", None, 50)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn locked_credential_has_its_own_error_code() {
    let expected = if cfg!(target_os = "linux") {
        "LINUX_CREDENTIAL_LOCKED"
    } else {
        "STORE_CREDENTIAL_LOCKED"
    };
    for error in [
        bosun_credentials::Error::Locked,
        bosun_credentials::Error::UnlockCancelled,
    ] {
        assert_eq!(connection::OpenError::from(error).code(), expected);
    }
}

#[test]
fn searches_cjk_substrings_with_short_index() {
    let (_directory, mut db) = fixture();
    let mut input = snapshot();
    input["records"][0]["searchable"] = json!("欢迎来到你好世界");
    projection::apply(&mut db, batch(input), false).unwrap();
    for query in ["界", "世界", "你好世", "到你好世界"] {
        assert_eq!(
            projection::search(&db, query, None, 50, false)
                .unwrap()
                .len(),
            1
        );
    }
    assert!(
        projection::search(&db, "披萨", None, 50, false)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn busy_store_has_its_own_code_and_releases_on_close() {
    let dir = tempfile::tempdir().unwrap();
    let lock = connection::lock_store(dir.path()).unwrap();
    let error = connection::lock_store(dir.path()).unwrap_err();
    assert_eq!(error.code(), "STORE_BUSY");
    drop(lock);
    assert!(connection::lock_store(dir.path()).is_ok());
}

#[test]
fn migrates_existing_index_and_keeps_short_postings_in_sync() {
    let (directory, mut db) = fixture();
    db.execute_batch(
        "DROP TRIGGER search_short_insert; DROP TRIGGER search_short_delete;
         DROP TRIGGER search_short_update; DROP TABLE search_short;",
    )
    .unwrap();
    let mut input = snapshot();
    input["records"][0]["searchable"] = json!("Aa你好𠮷，我在");
    projection::apply(&mut db, batch(input), false).unwrap();
    write_setting(&db, "local", "", "migration", json!(true)).unwrap();
    drop_frame_replay_schema(&db);
    drop_timeline_order_schema(&db);
    db.pragma_update(None, "user_version", 1).unwrap();
    drop(db);

    let mut db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    for query in ["A", "a你", "你好", "好𠮷", "𠮷，", "你好𠮷"] {
        assert_eq!(
            projection::search(&db, query, Some("thread"), 50, false)
                .unwrap()
                .len(),
            1
        );
        assert!(
            projection::search(&db, query, Some("other"), 50, false)
                .unwrap()
                .is_empty()
        );
    }
    assert!(
        projection::search(&db, "你𠮷", None, 50, false)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        db.query_row(
            "SELECT value FROM settings WHERE key='migration'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "true"
    );

    let mut changed = tail();
    changed["records"][0]["searchable"] = json!("海边");
    projection::apply(&mut db, batch(changed), false).unwrap();
    assert!(
        projection::search(&db, "好𠮷", None, 50, false)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        projection::search(&db, "海边", None, 50, false)
            .unwrap()
            .len(),
        1
    );
    projection::apply(&mut db, batch(json!({})), true).unwrap();
    assert!(
        projection::search(&db, "海边", None, 50, false)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn centered_page_and_forward_cursor_cross_epochs() {
    let (_directory, mut db) = fixture();
    let mut input = snapshot();
    input["records"] = json!([
        {"threadId":"thread","epoch":0,"seq":90,"itemId":"first","item":"one"},
        {"threadId":"thread","epoch":1,"seq":1,"itemId":"center","item":"two"},
        {"threadId":"thread","epoch":1,"seq":2,"itemId":"third","item":"three"},
        {"threadId":"thread","epoch":2,"seq":1,"itemId":"fourth","item":"four"},
    ]);
    projection::apply(&mut db, batch(input), false).unwrap();

    let found = projection::timeline_around(&db, "thread", "center", 1, false).unwrap();
    assert_eq!(found["item"]["itemId"], "center");
    assert_eq!(found["older"][0]["itemId"], "first");
    assert_eq!(found["newer"][0]["itemId"], "third");
    let next = projection::timeline_after(
        &db,
        "thread",
        projection::TimelineCursor {
            epoch: 1,
            seq: 2,
            first_epoch: None,
            first_seq: None,
            item_id: None,
            seed_order: None,
        },
        10,
        false,
    )
    .unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["itemId"], "fourth");
    assert!(
        projection::timeline_around(&db, "thread", "missing", 1, false)
            .unwrap()
            .is_null()
    );
}

#[test]
fn first_appearance_survives_reopen_and_later_record_batches() {
    let (directory, mut db) = fixture();
    let mut input = snapshot();
    input["records"] = json!([
        {"threadId":"thread","epoch":0,"seq":1,"itemId":"earlier","item":"earlier"},
        {"threadId":"thread","epoch":0,"seq":4,"itemId":"revised","item":"original"},
        {"threadId":"thread","epoch":0,"seq":5,"itemId":"later","item":"later"},
        {"threadId":"thread","epoch":1,"seq":3,"firstEpoch":1,"firstSeq":1,
         "seedOrder":1,"itemId":"seed-a","item":"updated in snapshot batch"},
        {"threadId":"thread","epoch":1,"seq":1,"seed":true,"seedOrder":2,"itemId":"seed-b","item":"seed"},
    ]);
    projection::apply(&mut db, batch(input), false).unwrap();
    projection::apply(&mut db, batch(json!({"records":[
        {"threadId":"thread","epoch":2,"seq":1,"itemId":"revised","item":"updated across epochs"},
        {"threadId":"thread","epoch":3,"seq":1,"firstEpoch":1,"firstSeq":1,
         "seedOrder":1,"itemId":"seed-a","item":"updated again"},
    ]})), false).unwrap();
    drop(db);

    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    let page = raw_timeline(&db, "thread", None, 5).unwrap();
    assert_eq!(
        page.iter()
            .map(|row| row["itemId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["seed-b", "seed-a", "later", "revised", "earlier"]
    );
    assert_eq!(page[1]["epoch"], 3);
    assert_eq!(page[1]["firstEpoch"], 1);
    assert_eq!(page[1]["seedOrder"], 1);

    let around = projection::timeline_around(&db, "thread", "revised", 1, false).unwrap();
    assert_eq!(around["item"]["epoch"], 2);
    assert_eq!(around["item"]["seq"], 1);
    assert_eq!(around["item"]["firstEpoch"], 0);
    assert_eq!(around["item"]["firstSeq"], 4);
    assert_eq!(around["older"][0]["itemId"], "earlier");
    assert_eq!(around["newer"][0]["itemId"], "later");

    let cursor = || projection::TimelineCursor {
        epoch: 2,
        seq: 1,
        first_epoch: Some(0),
        first_seq: Some(4),
        item_id: Some("revised".into()),
        seed_order: None,
    };
    let before = raw_timeline(&db, "thread", Some(cursor()), 1).unwrap();
    assert_eq!(before[0]["itemId"], "earlier");
    let after = projection::timeline_after(&db, "thread", cursor(), 1, false).unwrap();
    assert_eq!(after[0]["itemId"], "later");
    let legacy = projection::TimelineCursor {
        first_epoch: None,
        first_seq: None,
        ..cursor()
    };
    assert_eq!(
        raw_timeline(&db, "thread", Some(legacy), 1).unwrap(),
        before
    );
}

#[test]
#[ignore = "synthetic search performance benchmark"]
fn searches_10000_threads() {
    let (directory, mut db) = fixture();
    let mut input = snapshot();
    input["threads"] = json!(
        (0..10_000)
            .map(|id| json!({
                "id": format!("thread-{id}"), "machineId":"machine", "header":{},
                "unread":0, "pinned":false, "archived":false
            }))
            .collect::<Vec<_>>()
    );
    input["cursors"] = json!([]);
    input["meta"] = json!([]);
    input["records"] = json!(
        (0..10_000)
            .flat_map(|id| {
                (1..=5).map(move |seq| {
        let searchable = if id == 9999 && seq == 5 {
            "Review completed. 索引测试找到边界值。"
        } else {
            "Reviewed project changes and streamed a reply. 更新项目记录。"
        };
        json!({
            "threadId":format!("thread-{id}"), "epoch":0, "seq":seq, "itemId":format!("item-{seq}"),
            "item":{"text":searchable}, "searchable":searchable
        })
    })
            })
            .collect::<Vec<_>>()
    );
    projection::apply(&mut db, batch(input), false).unwrap();
    drop(db);
    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    for (query, count) in [
        ("界", 1),
        ("边界", 1),
        ("边界值", 1),
        ("披萨", 0),
        ("项目", 50),
        ("project", 50),
    ] {
        let start = Instant::now();
        let rows = projection::search(&db, query, None, 50, false).unwrap();
        let duration = start.elapsed();
        eprintln!(
            "10,000 threads × 5 records, {query:?}: {duration:?} ({} hits)",
            rows.len()
        );
        assert_eq!(rows.len(), count);
        #[cfg(target_os = "macos")]
        assert!(duration.as_millis() < 200);
    }
}

#[test]
fn global_search_orders_by_recency_and_defaults_to_active_threads() {
    let (_directory, mut db) = fixture();
    let mut input = snapshot();
    input["threads"].as_array_mut().unwrap().push(json!({
        "id":"archive", "machineId":"machine", "header":{},
        "unread":0, "pinned":false, "archived":true
    }));
    input["records"] = json!([
        {"threadId":"thread","epoch":0,"seq":1,"itemId":"old","item":"old","searchable":"项目日志"},
        {"threadId":"thread","epoch":0,"seq":2,"itemId":"new","item":"new","searchable":"项目日志"},
        {"threadId":"archive","epoch":0,"seq":1,"itemId":"archived","item":"archived","searchable":"项目日志"},
    ]);
    projection::apply(&mut db, batch(input), false).unwrap();
    for query in ["项", "项目", "项目日志"] {
        let ids = |scope, include_archived| {
            projection::search(&db, query, scope, 50, include_archived)
                .unwrap()
                .iter()
                .map(|hit| hit["itemId"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(None, false), ["new", "old"]);
        assert_eq!(ids(None, true), ["archived", "new", "old"]);
        assert_eq!(ids(Some("archive"), false), ["archived"]);
        assert_eq!(ids(Some("thread"), false), ["new", "old"]);
    }
}

#[test]
fn global_search_filters_verified_archives_before_limiting_results() {
    let (_directory, mut db) = fixture();
    let mut input = snapshot();
    input["threads"].as_array_mut().unwrap().push(json!({
        "id":"recent", "machineId":"machine", "header":{},
        "unread":0, "pinned":false, "archived":false
    }));
    input["records"] = json!([
        {"threadId":"thread","epoch":0,"seq":1,"itemId":"older","item":"older","searchable":"fixture text"},
        {"threadId":"recent","epoch":0,"seq":1,"itemId":"newer","item":"newer","searchable":"fixture text"},
    ]);
    projection::apply(&mut db, batch(input.clone()), false).unwrap();
    projection::apply(
        &mut db,
        batch(json!({"searchArchives":[{"thread":"recent","archived":true}]})),
        false,
    )
    .unwrap();
    let top = |db: &Connection, include_archived| {
        projection::search(db, "fixture", None, 1, include_archived).unwrap()[0]["itemId"].clone()
    };
    assert_eq!(top(&db, false), "older");
    assert_eq!(top(&db, true), "newer");

    // A full projection refresh retains verified archive flags for threads that remain.
    projection::apply(&mut db, batch(input), true).unwrap();
    assert_eq!(top(&db, false), "older");
    projection::apply(
        &mut db,
        batch(json!({"searchArchives":[{"thread":"recent","archived":false}]})),
        false,
    )
    .unwrap();
    assert_eq!(top(&db, false), "newer");
}

#[test]
fn migrates_v2_and_indexes_snapshot_seeds_without_overwriting_live_items() {
    let (directory, mut db) = fixture();
    db.execute_batch(
        "CREATE UNIQUE INDEX legacy_record_position ON records(thread_id, epoch, seq);",
    )
    .unwrap();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    enqueue(&db, "first", json!({"text":"pending"})).unwrap();
    write_setting(&db, "local", "", "draft", json!("unsynced")).unwrap();
    drop_frame_replay_schema(&db);
    drop_timeline_order_schema(&db);
    db.pragma_update(None, "user_version", 2).unwrap();
    drop(db);

    let mut db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    assert_eq!(
        projection::search(&db, "old secret", None, 10, false)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(pending_commands(&db, 10).unwrap().len(), 1);
    assert_eq!(
        db.query_row("SELECT value FROM settings", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        json!("unsynced")
    );

    let rows = ["item", "seed-a", "seed-b"].map(|id| {
        json!({
            "threadId":"thread", "epoch":1, "seq":1, "itemId":id, "item":"snapshot text",
            "searchable":"snapshot text", "seed":true,
        })
    });
    projection::apply(&mut db, batch(json!({"records": rows})), false).unwrap();
    assert_eq!(
        projection::search(&db, "snapshot text", None, 10, false)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        projection::search(&db, "old secret", None, 10, false)
            .unwrap()
            .len(),
        1
    );
    let first = raw_timeline(&db, "thread", None, 1).unwrap();
    assert_eq!(first[0]["itemId"], "seed-b");
    let next = raw_timeline(
        &db,
        "thread",
        Some(projection::TimelineCursor {
            epoch: 1,
            seq: 1,
            first_epoch: None,
            first_seq: None,
            item_id: Some("seed-b".into()),
            seed_order: None,
        }),
        10,
    )
    .unwrap();
    assert_eq!(next[0]["itemId"], "seed-a");
    assert_eq!(next[1]["itemId"], "item");
}

#[test]
fn record_header_patch_preserves_local_thread_flags() {
    let (_directory, mut db) = fixture();
    let mut input = snapshot();
    input["threads"][0]["unread"] = json!(4);
    input["threads"][0]["pinned"] = json!(true);
    input["threads"][0]["archived"] = json!(true);
    projection::apply(&mut db, batch(input), false).unwrap();

    let mut patch = snapshot()["threads"][0].clone();
    patch["header"] = json!({"title": "Updated"});
    patch["preserveLocalFlags"] = json!(true);
    projection::apply(&mut db, batch(json!({"threads": [patch]})), false).unwrap();
    db.query_row(
        "SELECT header, unread, pinned, archived FROM threads",
        [],
        |row| {
            assert_eq!(projection::value(row, 0)?, json!({"title": "Updated"}));
            assert_eq!(row.get::<_, i64>(1)?, 4);
            assert!(row.get::<_, bool>(2)?);
            assert!(row.get::<_, bool>(3)?);
            Ok(())
        },
    )
    .unwrap();
}

fn raw_timeline(
    db: &Connection,
    thread: &str,
    cursor: Option<projection::TimelineCursor>,
    limit: i64,
) -> rusqlite::Result<Vec<JsonValue>> {
    projection::timeline(db, thread, cursor, limit, false)
}

#[test]
fn visible_windows_page_across_snapshot_ties_without_counting_control_records() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    let mut records = [
        ("seed-a", 1, "assistant_message", "completed"),
        ("seed-b", 1, "user_message", "completed"),
        ("seed-c", 1, "assistant_message", "completed"),
        ("queued", 2, "user_message", "pending"),
        ("run", 3, "run", "running"),
        ("itm_pr_snapshot", 4, "notice", "completed"),
        ("progress", 5, "run_progress", "running"),
    ]
    .map(|(id, seq, kind, status)| {
        json!({
            "threadId":"thread", "epoch":1, "seq":seq, "itemId":id,
            "item":{"item":id, "kind":kind, "status":status, "data":{}, "ts":1},
        })
    })
    .to_vec();
    records.push(json!({
        "threadId":"thread", "epoch":1, "seq":6, "itemId":"codex:wait",
        "item":{"item":"codex:wait", "kind":"subagent", "status":"completed", "ts":1,
            "native":{"provider":"codex","thread":"native-parent"},
            "data":{"origin":"native","tool":"wait","nativeChild":null,"nativeChildren":[]}},
    }));
    projection::apply(&mut db, batch(json!({"records": records})), false).unwrap();
    let latest = projection::timeline(&db, "thread", None, 2, true).unwrap();
    assert_eq!(
        latest
            .iter()
            .map(|row| row["itemId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["seed-c", "seed-b"]
    );
    let found = projection::timeline_around(&db, "thread", "seed-b", 1, true).unwrap();
    assert_eq!(found["older"][0]["itemId"], "seed-a");
    assert_eq!(found["newer"][0]["itemId"], "seed-c");
    assert!(
        projection::timeline_around(&db, "thread", "run", 1, true)
            .unwrap()
            .is_null()
    );
    assert!(
        projection::timeline_around(&db, "thread", "codex:wait", 1, true)
            .unwrap()
            .is_null()
    );
    let snapshot = projection::timeline_around(&db, "thread", "itm_pr_snapshot", 1, false).unwrap();
    assert_eq!(snapshot["item"]["itemId"], "itm_pr_snapshot");
    let wait = projection::timeline_around(&db, "thread", "codex:wait", 1, false).unwrap();
    assert_eq!(wait["item"]["itemId"], "codex:wait");
}

#[test]
fn metadata_cursor_and_proofs_share_the_projection_transaction() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    let sync = json!({"account":"account","thread":"thread","revision":0,"value":{"revision":1,"cursor":{"seq":1,"hash":"one"}}});
    projection::apply(
        &mut db,
        batch(json!({
            "metaSync":[sync.clone()],
            "metaEnvelopes":[{"thread":"thread","sig":"first-proof"}]
        })),
        false,
    )
    .unwrap();
    assert!(
        projection::apply(
            &mut db,
            batch(json!({
                "metaSync":[sync],
                "metaEnvelopes":[{"thread":"thread","sig":"stale-proof"}]
            })),
            false
        )
        .is_err()
    );
    let (seq, count) = db
        .query_row(
            "SELECT json_extract(value, '$.cursor.seq'), (SELECT count(*) FROM meta_envelopes)
        FROM settings WHERE owner='account' AND key='meta.resume.v0:thread'",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .unwrap();
    assert_eq!((seq, count), (1, 1));

    let replace = |revision| json!({
        "metaSync":[{"account":"account","thread":"thread","revision":revision,
            "replaceProofs":true,"value":{"revision":revision+1,"cursor":{"seq":5,"hash":"base"}}}],
        "metaEnvelopes":[{"thread":"thread","sig":"base-proof"}]
    });
    assert!(projection::apply(&mut db, batch(replace(0)), false).is_err());
    let signature = |db: &Connection| db.query_row(
        "SELECT signature FROM meta_envelopes WHERE thread_id='thread'", [],
        |row| row.get::<_, String>(0),
    ).unwrap();
    assert_eq!(signature(&db), "first-proof");
    projection::apply(&mut db, batch(replace(1)), false).unwrap();
    assert_eq!(signature(&db), "base-proof");
}

#[test]
fn metadata_clock_admission_requires_a_retained_proof() {
    let (directory, mut db) = fixture();
    let path = directory.path().join("test.sqlite");
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    projection::apply(
        &mut db,
        batch(json!({
            "metaEnvelopes":[{"thread":"thread","sig":"present"}],
            "metaReadAdmissions":[{"account":"account","thread":"thread","signatures":["present","unknown"]}]
        })),
        false,
    ).unwrap();
    drop(db);
    let reopened = connection::open(&path, &[42; 32]).unwrap();
    let rows = projection::rows(
        &reopened,
        "SELECT key FROM settings WHERE owner='account' ORDER BY key",
        [],
        |row| row.get::<_, String>(0).map(JsonValue::String),
    )
    .unwrap();
    assert_eq!(rows, [json!("meta.read.v0:thread:present")]);
}

#[test]
fn main_v4_migrates_and_deduplicates_signed_metadata_sources() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.sqlite");
    let key = [42_u8; 32];
    drop(main_v4_fixture(&path, &key));

    let mut db = connection::open(&path, &key).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        7,
    );
    let envelope = json!({
        "v": 0, "t": "meta", "thread": "thread", "author": "device",
        "key": "k1", "nonce": "nonce", "ct": "ciphertext", "sig": "signature"
    });
    // The bridge stores the source; the protocol endpoint verifies these fields before projecting.
    projection::apply(
        &mut db,
        batch(json!({ "metaEnvelopes": [envelope.clone(), envelope.clone()] })),
        false,
    )
    .unwrap();
    assert_eq!(
        projection::rows(
            &db,
            "SELECT envelope FROM meta_envelopes WHERE thread_id=?1",
            ["thread"],
            |row| projection::value(row, 0)
        )
        .unwrap(),
        vec![envelope]
    );
    assert_eq!(
        db.query_row("SELECT value FROM meta", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        json!("Saved title")
    );
}

#[test]
fn metadata_draft_v4_keeps_proofs_and_backfills_the_verified_thread_index() {
    let (directory, mut db) = fixture();
    projection::apply(&mut db, batch(json!({
        "threads": [{
            "id": "thread", "machineId": "machine", "header": {"data": {"title": "Offline title"}},
            "unread": 2, "pinned": true, "archived": false
        }],
        "cursors": [{"threadId": "thread", "epoch": 0, "seq": 1, "headHash": "verified-head"}],
        "records": [{
            "threadId": "thread", "epoch": 0, "seq": 1, "itemId": "first", "searchable": "",
            "item": {"kind": "user_message", "status": "completed", "ts": 21, "data": {"text": "Message"}}
        }],
        "metaEnvelopes": [{"thread": "thread", "sig": "stored-proof"}]
    })), false).unwrap();
    drop_frame_replay_schema(&db);
    drop_timeline_order_schema(&db);
    db.pragma_update(None, "user_version", 4).unwrap();
    drop(db);

    let db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    let header = db
        .query_row("SELECT header FROM threads", [], |row| {
            projection::value(row, 0)
        })
        .unwrap();
    assert_eq!(
        header["cachedIndex"],
        json!({"title": "Offline title", "updatedAt": 21, "messageCount": 1})
    );
    let envelope = db
        .query_row("SELECT envelope FROM meta_envelopes", [], |row| {
            projection::value(row, 0)
        })
        .unwrap();
    assert_eq!(envelope, json!({"thread": "thread", "sig": "stored-proof"}));
    let head: String = db
        .query_row("SELECT head_hash FROM cursors", [], |row| row.get(0))
        .unwrap();
    assert_eq!(head, "verified-head");
}

#[test]
fn multipart_snapshot_transaction_preserves_seed_order_and_rolls_back_on_final_proof() {
    const ITEM_COUNT: i64 = 10_000;
    const PART_SIZE: i64 = 2_000;
    let seed_id = |ordinal: i64| format!("seed-{:05}", ITEM_COUNT - ordinal);
    let (directory, mut db) = fixture();
    let path = directory.path().join("test.sqlite");
    let proof = |signature: &str| {
        json!({ "v":0, "t":"meta", "thread":"thread", "author":"client",
            "key":"k1", "nonce":"nonce", "ct":"ciphertext", "sig":signature })
    };
    let old_proof = proof("old-proof");
    let first_proof = proof("first-part-proof");
    let last_proof = proof("last-part-proof");
    let mut initial = snapshot();
    initial["cursors"][0]["headHash"] = json!("verified-old-head");
    initial["metaEnvelopes"] = json!([old_proof]);
    projection::apply(&mut db, batch(initial), false).unwrap();

    // §7 supplies these ordered rows as five independently decoded parts.
    // The native bridge receives the combined batch only after all five verify.
    let records = (0..ITEM_COUNT / PART_SIZE)
        .flat_map(|part| (part * PART_SIZE + 1)..=((part + 1) * PART_SIZE))
        .map(|order| {
            let id = seed_id(order);
            json!({
                "threadId":"thread", "epoch":1, "seq":1, "itemId":id,
                "item":{"item":id, "kind":"assistant_message", "status":"completed", "ts":1,
                    "data":{"text":"multipart fixture"}},
                "searchable":"multipart fixture", "seed":true, "seedOrder":order,
            })
        })
        .collect::<Vec<_>>();
    let staged = json!({
        "threads":[{"id":"thread","machineId":"machine","header":{"snapshot":true},
            "unread":0,"pinned":false,"archived":false,"preserveLocalFlags":true}],
        "records":records,
        "cursors":[{"threadId":"thread","epoch":1,"seq":1,"headHash":"verified-new-head"}],
        "metaEnvelopes":[first_proof,last_proof],
    });
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_last_snapshot_proof BEFORE INSERT ON meta_envelopes
         WHEN new.signature='last-part-proof'
           AND (SELECT count(*) FROM record_timeline_order WHERE thread_id='thread' AND seed_order>0)=10000
           AND EXISTS(SELECT 1 FROM cursors WHERE thread_id='thread' AND head_hash='verified-new-head')
           AND EXISTS(SELECT 1 FROM meta_envelopes WHERE thread_id='thread' AND signature='first-part-proof')
         BEGIN SELECT RAISE(ABORT, 'injected snapshot failure'); END;",
    ).unwrap();

    let stored_proofs = |db: &Connection| {
        projection::rows(
            db,
            "SELECT envelope FROM meta_envelopes WHERE thread_id=?1 ORDER BY signature",
            ["thread"],
            |row| projection::value(row, 0),
        )
        .unwrap()
    };
    let stored_heads = |db: &Connection| {
        projection::rows(
            db,
            "SELECT head_hash FROM cursors WHERE thread_id=?1 ORDER BY epoch",
            ["thread"],
            |row| Ok(json!(row.get::<_, String>(0)?)),
        )
        .unwrap()
    };
    assert!(projection::apply(&mut db, batch(staged.clone()), false).is_err());
    assert_eq!(stored_heads(&db), ["verified-old-head"]);
    assert_eq!(stored_proofs(&db), [old_proof.clone()]);
    assert_eq!(
        raw_timeline(&db, "thread", None, 200).unwrap()[0]["itemId"],
        "item"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM records", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1,
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM record_timeline_order WHERE seed_order>0",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0,
    );
    assert!(
        projection::search(&db, "multipart fixture", None, 200, false)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        db.query_row("SELECT header FROM threads", [], |row| projection::value(
            row, 0
        ))
        .unwrap(),
        json!({}),
    );

    db.execute_batch("DROP TRIGGER fail_last_snapshot_proof;")
        .unwrap();
    projection::apply(&mut db, batch(staged), false).unwrap();
    drop(db);
    let mut db = connection::open(&path, &[42; 32]).unwrap();
    let cipher: String = db
        .query_row("PRAGMA cipher_version", [], |row| row.get(0))
        .unwrap();
    eprintln!(
        "SQLCipher {cipher}: {ITEM_COUNT} rows across {} snapshot parts",
        ITEM_COUNT / PART_SIZE
    );
    assert_eq!(
        stored_heads(&db),
        ["verified-old-head", "verified-new-head"]
    );
    assert_eq!(stored_proofs(&db), [first_proof, last_proof, old_proof]);

    let mut cursor = None;
    let mut ordinal = ITEM_COUNT;
    while ordinal > 0 {
        let page = raw_timeline(&db, "thread", cursor.take(), 200).unwrap();
        assert_eq!(page.len(), 200);
        for row in page {
            assert_eq!(row["itemId"], seed_id(ordinal));
            assert_eq!(row["seedOrder"], ordinal);
            ordinal -= 1;
            cursor = Some(projection::TimelineCursor {
                epoch: 1,
                seq: 1,
                first_epoch: row["firstEpoch"].as_i64(),
                first_seq: row["firstSeq"].as_i64(),
                item_id: row["itemId"].as_str().map(str::to_owned),
                seed_order: row["seedOrder"].as_i64(),
            });
        }
    }
    assert_eq!(
        raw_timeline(&db, "thread", cursor, 200).unwrap()[0]["itemId"],
        "item"
    );
    let window = projection::timeline_around(&db, "thread", &seed_id(PART_SIZE), 1, true).unwrap();
    assert_eq!(window["older"][0]["itemId"], seed_id(PART_SIZE - 1));
    assert_eq!(window["newer"][0]["itemId"], seed_id(PART_SIZE + 1));

    let revised = seed_id(PART_SIZE);
    projection::apply(
        &mut db,
        batch(json!({
            "records":[{"threadId":"thread","epoch":1,"seq":2,"itemId":revised,"item":"updated"}]
        })),
        false,
    )
    .unwrap();
    let newest = &raw_timeline(&db, "thread", None, 1).unwrap()[0];
    assert_eq!(newest["itemId"], seed_id(ITEM_COUNT));
    let window = projection::timeline_around(&db, "thread", &revised, 1, true).unwrap();
    assert_eq!(window["item"]["item"], "updated");
    assert_eq!(window["item"]["seq"], 2);
    assert_eq!(window["item"]["firstSeq"], 1);
    assert_eq!(window["item"]["seedOrder"], PART_SIZE);
    assert_eq!(window["older"][0]["itemId"], seed_id(PART_SIZE - 1));
    assert_eq!(window["newer"][0]["itemId"], seed_id(PART_SIZE + 1));
}

#[test]
fn staged_revoked_history_install_is_atomic_and_scoped_to_one_thread() {
    let (_directory, mut db) = fixture();
    let mut initial = snapshot();
    initial["threads"][0]["pinned"] = json!(true);
    initial["metaEnvelopes"] = json!([{"thread":"thread","sig":"retained-proof"}]);
    projection::apply(&mut db, batch(initial), false).unwrap();
    projection::apply(&mut db, batch(json!({
        "threads":[{"id":"other","machineId":"machine","header":{},"unread":0,"pinned":false,"archived":false}],
        "records":[{"threadId":"other","epoch":0,"seq":1,"itemId":"other","item":"other thread","searchable":"other thread"}]
    })), false).unwrap();
    db.execute(
        "INSERT INTO outbox(id, command) VALUES ('queued', '{}')",
        [],
    )
    .unwrap();

    db.execute(
        "INSERT INTO frame_counters VALUES ('thread', 'writer', 'boot', 11, 100)",
        [],
    )
    .unwrap();
    db.execute("INSERT INTO frame_clock VALUES (1, 100)", [])
        .unwrap();

    projection::apply(&mut db, batch(json!({
        "historyStage":{"id":"repair","thread":"thread","operation":{"kind":"append"}},
        "records":[
            {"threadId":"thread","epoch":1,"seq":1,"itemId":"kept","item":"kept history","seed":true,"seedOrder":1},
            {"threadId":"thread","epoch":1,"seq":1,"itemId":"sibling","item":"sibling","seed":true,"seedOrder":2}
        ],
        "cursors":[{"threadId":"thread","epoch":1,"seq":1,"headHash":"signed-seed","frameKey":"k2"}]
    })), false).unwrap();
    projection::apply(&mut db, batch(json!({
        "historyStage":{"id":"repair","thread":"thread","operation":{"kind":"append"}},
        "records":[{"threadId":"thread","epoch":1,"seq":2,"itemId":"kept","item":"updated history"}],
        "cursors":[{"threadId":"thread","epoch":1,"seq":2,"headHash":"signed-cutoff","frameKey":"k2"}]
    })), false).unwrap();
    let restored = json!({
        "historyStage":{"id":"repair","thread":"thread",
            "operation":{"kind":"install","epoch":1,"seq":2,"hash":"signed-cutoff"}},
        "threads":[{"id":"thread","machineId":"machine","header":{},"unread":0,
            "pinned":false,"archived":false,"preserveLocalFlags":true}]
    });
    let count =
        |db: &Connection, sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    let mut wrong_anchor = restored.clone();
    wrong_anchor["historyStage"]["operation"]["hash"] = json!("wrong-cutoff");
    assert!(projection::apply(&mut db, batch(wrong_anchor), false).is_err());
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_cutoff_install BEFORE INSERT ON records
        WHEN new.item_id='kept' BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    )
    .unwrap();
    assert!(projection::apply(&mut db, batch(restored.clone()), false).is_err());
    db.execute_batch("DROP TRIGGER fail_cutoff_install;")
        .unwrap();
    assert_eq!(
        count(&db, "SELECT count(*) FROM records WHERE item_id='item'"),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM cursors WHERE thread_id='thread' AND seq=10"
        ),
        1
    );

    projection::apply(&mut db, batch(restored), false).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM cursors WHERE head_hash='signed-cutoff' AND seq=2 AND frame_key='k2'"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM records WHERE item_id IN ('kept','other')"
        ),
        2
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM records WHERE item_id='item'"),
        0
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM record_timeline_order WHERE item_id='item'"
        ),
        0
    );
    let timeline = raw_timeline(&db, "thread", None, 5).unwrap();
    assert_eq!(timeline[0]["itemId"], "sibling");
    assert_eq!(timeline[1]["itemId"], "kept");
    assert_eq!(timeline[1]["item"], "updated history");
    assert_eq!(timeline[1]["seq"], 2);
    assert_eq!(timeline[1]["firstSeq"], 1);
    assert_eq!(timeline[1]["seedOrder"], 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM threads WHERE id='thread' AND pinned=1 AND unread=1"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM meta_envelopes WHERE signature='retained-proof'"
        ),
        1
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM outbox WHERE id='queued'"),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT counter FROM frame_counters WHERE thread='thread'"
        ),
        11
    );
    assert_eq!(count(&db, "SELECT wall FROM frame_clock WHERE id=1"), 100);
    assert!(
        projection::search(&db, "old secret", None, 20, false)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn account_binding_preserves_its_data_and_replacement_purges_it() {
    let (directory, mut db) = fixture();
    assert!(bind_account(&mut db, "old", None).unwrap());
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    enqueue(&db, "pending", json!({"fixture": true})).unwrap();
    write_setting(&db, "account", "old", "composer.draft.v1:thread", json!("draft")).unwrap();
    write_setting(&db, "account", "old", "usage", json!({"cost": 5})).unwrap();

    assert!(bind_account(&mut db, "old", None).unwrap());
    assert!(!bind_account(&mut db, "new", None).unwrap());
    assert!(purge_account(&mut db, "new", true, None).is_err());
    assert_eq!(raw_timeline(&db, "thread", None, 50).unwrap().len(), 1);
    assert_eq!(projection::search(&db, "old secret", None, 5, true).unwrap().len(), 1);

    write_setting(&db, "local", "", "device-identity-v0", json!("old snapshot")).unwrap();
    purge_account(&mut db, "old", true, Some("new")).unwrap();
    drop(db);
    let mut db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    assert!(!bind_account(&mut db, "old", None).unwrap());
    assert_eq!(count(&db, "SELECT count(*) FROM settings WHERE key='device-identity-v0'"), 0);
    assert!(bind_account(&mut db, "new", None).unwrap());
    assert!(raw_timeline(&db, "thread", None, 50).unwrap().is_empty());
    assert!(projection::search(&db, "old secret", None, 5, true).unwrap().is_empty());
    for table in ["threads", "attachments", "attachment_cache", "outbox"] {
        let count: i64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let old_settings: i64 = db.query_row("SELECT count(*) FROM settings WHERE owner='old'", [], |row| row.get(0)).unwrap();
    assert_eq!(old_settings, 0);
}

#[test]
fn first_binding_quarantines_unattributed_commands_and_preserves_replay_state() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    enqueue(&db, "legacy-pending", json!({"text": "keep my unsent draft"})).unwrap();
    assert_eq!(accept_frame(&mut db, "thread", "machine", "boot", 3, 10, 10).unwrap(), "accepted");
    write_setting(&db, "account", "mine", "composer.draft.v1:thread", json!("draft")).unwrap();
    assert!(bind_account(&mut db, "mine", None).unwrap());
    assert!(raw_timeline(&db, "thread", None, 50).unwrap().is_empty());
    let retained: i64 = db.query_row("SELECT count(*) FROM settings WHERE owner='mine'", [], |row| row.get(0)).unwrap();
    assert_eq!(retained, 1);
    let pending: i64 = db.query_row("SELECT count(*) FROM outbox", [], |row| row.get(0)).unwrap();
    assert_eq!(pending, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM legacy_outbox_recovery WHERE id='legacy-pending'
        AND account='' AND json_extract(draft, '$.text')='keep my unsent draft'"), 1);
    assert_eq!(accept_frame(&mut db, "thread", "machine", "boot", 3, 10, 10).unwrap(), "replay");
    assert_eq!(count(&db, "SELECT wall FROM frame_clock WHERE id=1"), 10);
}

#[test]
fn v13_store_keeps_owned_history_and_pending_commands_on_first_binding() {
    // v13 (8295257a) and rc3 (6b7a81e4) use this pre-ownership v7 schema.
    let (directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    db.execute_batch(
        "UPDATE threads SET archived=1, pinned=1, unread=7 WHERE id='thread';
         INSERT INTO attachments VALUES ('attachment', 'thread', '{}', 'file-key');
         INSERT INTO attachment_cache VALUES ('attachment', 'file-key', '/cached-only');
         INSERT INTO thread_deletion_cursor VALUES ('mine', 10);
         INSERT INTO thread_tombstones VALUES ('mine', 'deleted-offline', 'digest', '{}', 10);"
    ).unwrap();
    write_setting(&db, "local", "", "device-identity-v0",
        json!(json!({"account": "mine", "device": "client"}).to_string())).unwrap();
    let pending = json!({"account":"mine", "thread":"thread", "from":"client", "text":"unsent"});
    enqueue(&db, "pending", pending.clone()).unwrap();
    write_setting(&db, "account", "another", "composer.draft.v1:thread", json!("other account draft")).unwrap();
    assert_eq!(accept_frame(&mut db, "thread", "machine", "boot", 4, 10, 10).unwrap(), "accepted");
    assert_eq!(projection_account(&db).unwrap(), None);
    drop(db);

    let mut db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    let legacy = json!({"device":"client", "writers":["machine"]});
    assert!(bind_account(&mut db, "mine", Some(&legacy)).unwrap());
    assert_eq!(projection::search(&db, "old secret", None, 5, true).unwrap().len(), 1);
    assert!(projection::search(&db, "old secret", None, 5, false).unwrap().is_empty());
    assert_eq!(count(&db, "SELECT unread FROM threads WHERE pinned=1 AND archived=1"), 7);
    assert_eq!(count(&db, "SELECT count(*) FROM attachment_cache WHERE path='/cached-only'"), 1);
    assert_eq!(count(&db, "SELECT position FROM thread_deletion_cursor WHERE account='mine'"), 10);
    assert_eq!(count(&db, "SELECT count(*) FROM thread_tombstones WHERE account='mine' AND thread='deleted-offline'"), 1);
    assert_eq!(pending_commands(&db, 5).unwrap(), vec![json!({"id":"pending", "command":pending})]);
    assert_eq!(accept_frame(&mut db, "thread", "machine", "boot", 4, 10, 10).unwrap(), "replay");
}

#[test]
fn mixed_legacy_store_keeps_only_account_attributed_threads_even_for_a_shared_writer() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    db.execute_batch(
        "INSERT INTO threads VALUES ('foreign', 'machine', NULL, '{}', 1, 0, 0);
         INSERT INTO threads VALUES ('other-writer', 'unrecognized', NULL, '{}', 1, 0, 0);
         INSERT INTO meta_envelopes VALUES ('thread', 'local-signature', '{}');"
    ).unwrap();
    write_setting(&db, "local", "", "device-identity-v0",
        json!(json!({"account":"mine", "device":"client"}).to_string())).unwrap();
    write_setting(&db, "account", "mine", "meta.read.v0:thread:local-signature", json!(true)).unwrap();
    write_setting(&db, "account", "mine", "composer.draft.v1:thread", json!("current draft")).unwrap();
    enqueue(&db, "keep", json!({"from":"client", "thread":"thread", "text":"kept"})).unwrap();
    enqueue(&db, "foreign", json!({"thread":"foreign", "text":"foreign draft"})).unwrap();
    enqueue(&db, "repair", json!({"account":"mine", "thread":"thread", "t":"cmd", "from":"old-device",
        "op":"send", "text":"recoverable unsent text"})).unwrap();
    let legacy = json!({"device":"client", "writers":["machine"]});
    assert!(bind_account(&mut db, "mine", Some(&legacy)).unwrap());
    assert_eq!(count(&db, "SELECT count(*) FROM threads WHERE id='thread'"), 1);
    assert_eq!(count(&db, "SELECT count(*) FROM threads WHERE id='foreign'"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM outbox WHERE id='keep'"), 1);
    assert_eq!(count(&db, "SELECT count(*) FROM outbox WHERE id='foreign'"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM legacy_outbox_recovery WHERE account='' AND id='foreign'"), 1);
    assert_eq!(count(&db, "SELECT count(*) FROM outbox WHERE id='repair'"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM settings WHERE scope='account' AND owner='mine'
        AND key='composer.draft.v1:thread' AND json_extract(value, '$.text')='current draft'
        AND json_extract(value, '$.recoveries[0].text')='recoverable unsent text'"), 1);
}

#[test]
fn purge_account_clears_projection_and_preserves_unrelated_settings() {
    let (directory, mut db) = fixture();
    db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get::<_, String>(0))
        .unwrap();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    enqueue(&db, "command", json!({"payload": "example"})).unwrap();
    enqueue(&db, "receipt", json!({"payload": "example"})).unwrap();
    acknowledge(&db, "receipt").unwrap();
    write_setting(&db, "local", "", "open-in-editor", json!("editor")).unwrap();
    write_setting(&db, "local", "", "draft", json!("draft")).unwrap();
    write_setting(&db, "account", "other", "profile", json!("other")).unwrap();
    write_setting(&db, "account", "mine", "profile", json!("mine")).unwrap();
    let draft = json!({"text":"pending fixture", "receipt":"res_fixture"});
    let receipt = json!({
        "draftThread":"thread",
        "command":{"thread":"thread", "replay":{"fixture":true}}
    });
    write_setting(&db, "account", "mine", "composer.draft.v1:thread", draft.clone()).unwrap();
    write_setting(
        &db, "account", "mine", "composer.draft.receipt.v1:res_fixture", receipt,
    ).unwrap();
    write_setting(
        &db,
        "local",
        "",
        "acct/v0/mine/device/field",
        json!("pending"),
    )
    .unwrap();

    purge_account(&mut db, "mine", false, None).unwrap();
    purge_account(&mut db, "mine", false, None).unwrap();

    for table in [
        "threads",
        "records",
        "record_timeline_order",
        "cursors",
        "meta",
        "outbox",
    ] {
        let count: i64 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let settings = projection::rows(&db, "SELECT key FROM settings ORDER BY key", [], |row| {
        row.get::<_, String>(0).map(JsonValue::String)
    })
    .unwrap();
    assert_eq!(settings, vec![
        json!("composer.draft.receipt.v1:res_fixture"), json!("composer.draft.v1:thread"),
        json!("open-in-editor"), json!("profile"),
    ]);
    let retained = projection::rows(
        &db, "SELECT value FROM settings WHERE owner='mine' ORDER BY key", [],
        |row| projection::value(row, 0),
    ).unwrap();
    assert_eq!(retained, vec![json!({"draftThread":"thread","command":{"thread":"thread"}}), draft]);
    assert!(!directory.path().join("test.sqlite-wal").exists());
    assert!(!directory.path().join("test.sqlite-shm").exists());
}

#[test]
fn thread_deletion_retires_only_its_cache_and_survives_restart() {
    let (directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    let keep = json!({
        "threads": [{"id":"keep","machineId":"machine","header":{},"unread":0,"pinned":false,"archived":false}],
        "records": [{"threadId":"keep","epoch":0,"seq":1,"itemId":"item","item":"keep secret","searchable":"keep secret"}]
    });
    projection::apply(&mut db, batch(keep), false).unwrap();
    db.execute_batch(
        "INSERT INTO attachments VALUES ('a','thread','{}','key');
         INSERT INTO attachment_cache VALUES ('a','key','synthetic-cache');
         INSERT INTO history_stage VALUES ('staged','thread');",
    ).unwrap();
    assert_eq!(accept_frame(&mut db, "thread", "author", "boot", 1, 1, 1).unwrap(), "accepted");
    enqueue(&db, "drop-cmd", json!({"thread":"thread"})).unwrap();
    enqueue(&db, "keep-cmd", json!({"thread":"keep"})).unwrap();
    enqueue(&db, "cleanup", json!({"op":"scratch_remove","thread":"thread"})).unwrap();
    for (key, value) in [
        ("composer.draft.v1:thread", json!("synthetic draft")),
        ("composer.draft.v1:keep", json!("keep draft")),
        ("composer.draft.receipt.v1:cmd", json!({"draftThread":"keep","command":{"thread":"thread"}})),
        ("meta.resume.v0:thread", json!({"revision":1,"pending":["edit"]})),
        ("meta.read.v0:thread:proof", json!(true)),
        ("meta.checkpoint.provenance.v0:thread", json!({"checkpoint":{}})),
        ("commands.import-continuation.v1.device.thread.native", json!({"sourceThread":"thread","thread":"keep"})),
        ("commands.first-message.v1.device", json!({"entries":[{"thread":"thread","text":"discard"},{"thread":"keep","text":"keep"}]})),
        ("github.preview.v1", json!([{"thread":"thread"},{"thread":"keep"}])),
    ] {
        write_setting(&db, "account", "account", key, value).unwrap();
    }
    write_setting(&db, "account", "different", "composer.draft.v1:thread", json!("other namespace")).unwrap();

    let entry = |thread: &str, digest: &str| json!({
        "marker":{"v":0,"t":"thread_deleted","account":"account","thread":thread},"digest":digest
    });
    let commit = |db: &mut Connection, after, next, entries: Vec<JsonValue>| {
        thread_deletion::commit(db, "account", serde_json::from_value(json!({ "after":after,"next":next,"entries":entries })).unwrap())
    };
    // An invalid second marker rolls back both the first marker and all local effects.
    assert!(commit(&mut db, 0, 2, vec![entry("thread", "digest"), entry("thread", "conflict")]).is_err());
    assert_eq!(thread_deletion::state(&db, "account").unwrap(), json!({"after":0,"tombstones":[]}));
    assert_eq!(projection::search(&db, "old secret", None, 10, true).unwrap().len(), 1);

    // A direct subscription marker retires the thread without advancing replay.
    commit(&mut db, 0, 0, vec![entry("thread", "digest")]).unwrap();
    assert_eq!(thread_deletion::state(&db, "account").unwrap()["after"], 0);
    commit(&mut db, 0, 1, vec![entry("thread", "digest")]).unwrap();
    assert!(commit(&mut db, 1, 2, vec![entry("thread", "digest")]).is_err());
    drop(db);

    let mut db = connection::open(&directory.path().join("test.sqlite"), &[42; 32]).unwrap();
    assert_eq!(thread_deletion::state(&db, "account").unwrap(), json!({
        "after":1, "tombstones":[{"thread":"thread","digest":"digest"}]
    }));
    assert_eq!(thread_deletion::state(&db, "different").unwrap()["after"], 0);
    for table in ["attachments", "attachment_cache", "history_stage", "frame_counters", "cursors", "meta"] {
        let count: i64 = db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0, "{table}");
    }
    assert!(projection::search(&db, "old", None, 10, true).unwrap().is_empty());
    assert_eq!(projection::search(&db, "keep secret", None, 10, true).unwrap().len(), 1);
    assert_eq!(pending_commands(&db, 10).unwrap(), [
        json!({"id":"keep-cmd","command":{"thread":"keep"}}),
        json!({"id":"cleanup","command":{"op":"scratch_remove","thread":"thread"}}),
    ]);

    // A late write cannot restore the old draft, outbox, metadata or snapshot.
    write_setting(&db, "account", "account", "composer.draft.v1:thread", json!("late")).unwrap();
    assert!(enqueue(&db, "late-cmd", json!({"thread":"thread"})).is_err());
    assert!(projection::apply(&mut db, batch(snapshot()), true).is_err());
    assert!(projection::apply(&mut db, batch(json!({
        "metaSync":[{"account":"account","thread":"thread","revision":0,"value":{"revision":1}}]
    })), false).is_err());
    let saved = projection::rows(&db, "SELECT key,value FROM settings WHERE owner='account' ORDER BY key", [], |row|
        Ok(json!([row.get::<_, String>(0)?, projection::value(row, 1)?]))).unwrap();
    assert_eq!(saved, [
        json!(["commands.first-message.v1.device",{"entries":[{"thread":"keep","text":"keep"}]}]),
        json!(["composer.draft.v1:keep","keep draft"]),
        json!(["github.preview.v1",[{"thread":"keep"}]]),
    ]);
    assert_eq!(db.query_row("SELECT value FROM settings WHERE owner='different'", [], |row| projection::value(row, 0)).unwrap(),
        json!("other namespace"));
}

#[test]
fn wal_wrong_key_maps_to_unreadable_and_verifies_recovery_with_wal_sidecars() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("client.sqlite");
    let mut db = connection::open(&db_path, &[42; 32]).unwrap();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    // Leave live -wal / -shm sidecars on disk while verifying wrong-key open and recovery check.
    let wal_path = directory.path().join("client.sqlite-wal");
    assert!(wal_path.exists());
    let wrong = [99u8; 32];
    let err = connection::open(&db_path, &wrong).unwrap_err();
    assert!(matches!(err, connection::OpenError::Unreadable), "got: {err:?}");
    #[cfg(target_os = "macos")]
    {
        let res = connection::verify_recovery_failure(directory.path(), || {
            Ok(Some(bosun_credentials::Zeroizing::new(wrong.to_vec())))
        });
        assert!(res.is_ok(), "expected Ok, got: {res:?}");
        // Correct key must NOT be allowed to reset/recover the store!
        assert!(
            connection::verify_recovery_failure(directory.path(), || {
                Ok(Some(bosun_credentials::Zeroizing::new(vec![42u8; 32])))
            })
            .is_err()
        );
    }
    // Correct key still opens without error or corruption after recovery verification.
    drop(db);
    let reopened = connection::open(&db_path, &[42; 32]).unwrap();
    assert_eq!(projection::search(&reopened, "old secret", None, 10, true).unwrap().len(), 1);
}

#[test]
fn visible_probe_matches_sqlite_json_extract_for_escaped_and_non_object_shapes() {
    let (_directory, mut db) = fixture();
    projection::apply(&mut db, batch(snapshot()), false).unwrap();
    // Escaped strings (\u0072un -> "run"), non-string status (42 != "completed" -> hidden),
    // null status (COALESCE(null, 'completed') == 'completed' -> visible), non-object data ([]),
    // and codex empty-wait subagent with escaped key/value vs non-empty nativeChildren.
    let raw_rows = [
        ("esc-run", r#"{"kind":"\u0072un","status":"running","data":{}}"#, false),
        ("non-str-status", r#"{"kind":"user_message","status":42,"data":{}}"#, false),
        ("null-status", r#"{"kind":"user_message","status":null,"data":{}}"#, true),
        ("non-obj-data", r#"{"kind":"user_message","status":"completed","data":["x"]}"#, true),
        (
            "codex-empty-wait",
            r#"{"kind":"subagent","native":{"provider":"\u0063odex"},"data":{"origin":"native","tool":"wait","nativeChild":null,"nativeChildren":[]}}"#,
            false,
        ),
        (
            "codex-nonempty-wait",
            r#"{"kind":"subagent","native":{"provider":"codex"},"data":{"origin":"native","tool":"wait","nativeChild":null,"nativeChildren":["c1"]}}"#,
            true,
        ),
    ];
    for (idx, (id, raw_json, expected)) in raw_rows.iter().enumerate() {
        let seq = (idx as i64) + 20;
        let item_val: JsonValue = serde_json::from_str(raw_json).unwrap();
        projection::apply(
            &mut db,
            batch(json!({
                "records": [{
                    "threadId": "thread",
                    "epoch": 2,
                    "seq": seq,
                    "itemId": id,
                    "item": item_val,
                }]
            })),
            false,
        )
        .unwrap();
        let sql_vis: i64 = db
            .query_row(
                "SELECT CASE WHEN
                    COALESCE(json_extract(item, '$.kind'), '') NOT IN ('thread', 'run', 'snapshot', 'run_progress')
                    AND NOT (item_id = 'itm_pr_snapshot' AND COALESCE(json_extract(item, '$.kind'), '') = 'notice')
                    AND NOT (COALESCE(json_extract(item, '$.kind'), '') = 'user_message'
                        AND COALESCE(json_extract(item, '$.status'), 'completed') != 'completed')
                    AND NOT (COALESCE(json_extract(item, '$.kind'), '') = 'subagent'
                        AND COALESCE(json_extract(item, '$.native.provider'), '') = 'codex'
                        AND COALESCE(json_extract(item, '$.data.origin'), '') = 'native'
                        AND COALESCE(json_extract(item, '$.data.tool'), '') = 'wait'
                        AND json_type(item, '$.data.nativeChild') = 'null'
                        AND json_type(item, '$.data.nativeChildren') = 'array'
                        AND json_array_length(item, '$.data.nativeChildren') = 0)
                 THEN 1 ELSE 0 END FROM records WHERE item_id = ?",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(sql_vis == 1, *expected, "sql expectation for {id}");
        let fn_visible: i64 = db
            .query_row(
                "SELECT bosun_record_visible(item_id, item) FROM records WHERE thread_id = 'thread' AND item_id = ?",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(fn_visible == 1, *expected, "probe parity for {id}");
    }
    let visible_ids: Vec<String> = projection::timeline(&db, "thread", None, 50, true)
        .unwrap()
        .into_iter()
        .filter_map(|row| row["itemId"].as_str().map(str::to_owned))
        .collect();
    assert!(visible_ids.contains(&"null-status".to_owned()));
    assert!(visible_ids.contains(&"non-obj-data".to_owned()));
    assert!(visible_ids.contains(&"codex-nonempty-wait".to_owned()));
    assert!(!visible_ids.contains(&"esc-run".to_owned()));
    assert!(!visible_ids.contains(&"non-str-status".to_owned()));
    assert!(!visible_ids.contains(&"codex-empty-wait".to_owned()));
}
