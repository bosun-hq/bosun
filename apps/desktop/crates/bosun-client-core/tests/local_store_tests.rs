use bosun_client_core::{
    LocalStore, LocalStoreError, LogPosition, MemoryCredentialStore, ProjectionBatch, StoredRecord,
    StoredThread,
};
use serde_json::json;

#[test]
fn sqlcipher_open_write_fts_outbox_reopen_and_wrong_key_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("encrypted.sqlite");
    let key = bosun_crypto::random_bytes::<32>();
    let wrong_key = bosun_crypto::random_bytes::<32>();

    // 1. Open encrypted store, write threads + records (English, CJK, archived) + outbox
    {
        let mut store = LocalStore::open_with_key(&db_path, &key).unwrap();
        assert!(store.bind_account("acc_test_00000000000000000000").unwrap());

        let batch = ProjectionBatch {
            threads: vec![
                StoredThread {
                    id: "thr_active".into(),
                    machine_id: "dev_m1".into(),
                    project_id: Some("prj_1".into()),
                    header: json!({ "title": "SQLCipher Storage" }),
                    unread: 1,
                    pinned: true,
                    archived: false,
                    preserve_local_flags: false,
                },
                StoredThread {
                    id: "thr_archived".into(),
                    machine_id: "dev_m1".into(),
                    project_id: Some("prj_1".into()),
                    header: json!({ "title": "Old Archived Thread" }),
                    unread: 0,
                    pinned: false,
                    archived: true,
                    preserve_local_flags: false,
                },
            ],
            records: vec![
                StoredRecord {
                    thread_id: "thr_active".into(),
                    position: LogPosition { epoch: 1, seq: 1 },
                    first_epoch: None,
                    first_seq: None,
                    item_id: "itm_1".into(),
                    item: json!({
                        "kind": "user_message",
                        "status": "completed",
                        "ts": 1000,
                        "data": { "text": "Verify SQLCipher trigram index and 中文搜索 support" }
                    }),
                    searchable: "Verify SQLCipher trigram index and 中文搜索 support".into(),
                    seed: false,
                    seed_order: None,
                },
                StoredRecord {
                    thread_id: "thr_active".into(),
                    position: LogPosition { epoch: 1, seq: 2 },
                    first_epoch: None,
                    first_seq: None,
                    item_id: "itm_hidden".into(),
                    item: json!({
                        "kind": "run_progress",
                        "ts": 1001,
                        "data": {}
                    }),
                    searchable: String::new(),
                    seed: false,
                    seed_order: None,
                },
                StoredRecord {
                    thread_id: "thr_archived".into(),
                    position: LogPosition { epoch: 1, seq: 1 },
                    first_epoch: None,
                    first_seq: None,
                    item_id: "itm_arc".into(),
                    item: json!({
                        "kind": "assistant_message",
                        "ts": 900,
                        "data": { "text": "Legacy archived_only_token payload" }
                    }),
                    searchable: "Legacy archived_only_token payload".into(),
                    seed: false,
                    seed_order: None,
                },
            ],
            ..Default::default()
        };
        store.apply_projection(batch).unwrap();

        // Trigram FTS5 search (>= 3 chars)
        let tri = store.search("SQLCipher", 20, false).unwrap();
        assert_eq!(tri.len(), 1);
        assert_eq!(tri[0].item_id, "itm_1");

        // Short-gram FTS5 search (2 CJK chars!)
        let short_cjk = store.search("中文", 20, false).unwrap();
        assert_eq!(short_cjk.len(), 1);
        assert_eq!(short_cjk[0].item_id, "itm_1");

        // Archived thread hidden by default, revealed when include_archived = true
        assert!(store.search("archived_only_token", 20, false).unwrap().is_empty());
        let with_archived = store.search("archived_only_token", 20, true).unwrap();
        assert_eq!(with_archived.len(), 1);
        assert_eq!(with_archived[0].thread_id, "thr_archived");

        // Visible-only timeline filters out `run_progress`
        let visible = store.timeline("thr_active", None, 20, true).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].item_id, "itm_1");

        // Durable command outbox (idempotent enqueue + ack)
        store
            .enqueue_command("cmd_01", &json!({"op": "send", "thread": "thr_active", "text": "hi"}))
            .unwrap();
        store
            .enqueue_command("cmd_01", &json!({"op": "send", "thread": "thr_active", "text": "dup"}))
            .unwrap();
        store
            .enqueue_command("cmd_02", &json!({"op": "interrupt", "thread": "thr_active"}))
            .unwrap();
        let pending = store.pending_commands(10).unwrap();
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].id, "cmd_01");
        assert_eq!(pending[1].id, "cmd_02");

        store.acknowledge_command("cmd_01").unwrap();
        let pending_after_ack = store.pending_commands(10).unwrap();
        assert_eq!(pending_after_ack.len(), 1);
        assert_eq!(pending_after_ack[0].id, "cmd_02");
    }

    // 2. Verify raw file on disk is SQLCipher-encrypted (NOT plaintext SQLite header!)
    let raw_bytes = std::fs::read(&db_path).unwrap();
    assert!(!raw_bytes.starts_with(b"SQLite format 3\0"));

    // 3. Reopening with wrong key MUST fail with LocalStoreError::Unreadable
    let err = LocalStore::open_with_key(&db_path, &wrong_key).err().unwrap();
    assert!(
        matches!(err, LocalStoreError::Unreadable),
        "Expected Unreadable, got {err:?}"
    );

    // 4. Reopening with correct key preserves threads, FTS search, and unacknowledged outbox
    {
        let store = LocalStore::open_with_key(&db_path, &key).unwrap();
        assert_eq!(store.list_threads().unwrap().len(), 2);
        let hits = store.search("trigram", 10, false).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item_id, "itm_1");

        let pending = store.pending_commands(10).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "cmd_02");
    }

    // 5. Opening via CredentialStore manages key creation & reload automatically
    let cred_dir = tempfile::tempdir().unwrap();
    let creds = MemoryCredentialStore::new();
    {
        let store = LocalStore::open(cred_dir.path(), &creds).unwrap();
        store
            .set_setting(None, "theme", json!("dark"))
            .unwrap();
    }
    {
        let store = LocalStore::open(cred_dir.path(), &creds).unwrap();
        assert_eq!(
            store.get_setting(None, "theme").unwrap(),
            Some(json!("dark"))
        );
    }
}
