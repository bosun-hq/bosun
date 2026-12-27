//! Threads that this computer had before the sign-in stay in the store of the app up to 0.1.6. The account has copies
//! of them under other ids (`docs/protocol.md` §11.15.3), so only those are shown after a restart.

use std::path::Path;
use std::sync::Arc;

use bosun_client_core::bosun_crypto::{b64u, thread_id_of};
use bosun_client_core::bosun_protocol::{
    DeviceIdentity, DeviceList, DeviceRole, LocalIdentityBundle, build_thread_grant, commit_thread_key, create_device, create_local_identity_bundle,
};
use bosun_client_core::{
    ClientEngine, LiveEngineConfig, LocalStore, LogPosition, MemoryCredentialStore, ProjectionBatch, StoredRecord, StoredThread,
};
use serde_json::{Value, json};

const GRANTS: &str = "sync.grants.v0";
const NOW: u64 = 1_765_000_000_000;

struct Account {
    bundle: LocalIdentityBundle,
    list: DeviceList,
}

impl Account {
    fn new(machine: &DeviceIdentity) -> Self {
        let bundle = create_local_identity_bundle(machine, None, NOW).unwrap();
        let list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
        Self { bundle, list }
    }

    fn id(&self) -> &str {
        &self.bundle.account
    }

    /// A thread that this account's machine made, and the grants that go with it.
    fn thread(&self, seed: u8) -> (String, Vec<Value>) {
        let nonce = b64u(&[seed; 16]);
        let id = thread_id_of(self.id(), &self.bundle.daemon.device, &nonce).unwrap();
        let key = commit_thread_key(self.id(), &id, &nonce, "k1", [seed; 32], 0, &self.bundle.daemon).unwrap();
        (id, build_thread_grant(&key, &self.list, &self.bundle.daemon).unwrap())
    }
}

/// Every thread here has the same title and the same words.
fn store_thread(store: &mut LocalStore, id: &str, archived: bool) {
    let position = LogPosition { epoch: 0, seq: 1 };
    let thread = StoredThread {
        id: id.into(),
        machine_id: "dev_m1".into(),
        project_id: None,
        header: json!({ "title": "Hello" }),
        unread: 1,
        pinned: false,
        archived,
        preserve_local_flags: false,
    };
    let record = StoredRecord {
        thread_id: id.into(),
        position,
        first_epoch: None,
        first_seq: None,
        item_id: "msg_1".into(),
        item: json!({ "kind": "user_message", "item": "msg_1", "status": "completed", "ts": 1_000, "data": { "text": "Hello" } }),
        searchable: "Hello".into(),
        seed: false,
        seed_order: None,
    };
    store.apply_projection(ProjectionBatch { threads: vec![thread], records: vec![record], ..Default::default() }).unwrap();
}

fn grants_of(threads: &[&(String, Vec<Value>)]) -> Value {
    threads.iter().flat_map(|(_, grants)| grants.clone()).collect()
}

fn write_copies(home: &Path, copies: &[(&str, &str)]) {
    let db = rusqlite::Connection::open(home.join("eventlog.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE account_copies (copy_id TEXT PRIMARY KEY, original TEXT NOT NULL) WITHOUT ROWID").unwrap();
    for (copy, original) in copies {
        db.execute("INSERT INTO account_copies VALUES (?1, ?2)", [copy, original]).unwrap();
    }
}

#[test]
fn a_restart_shows_the_threads_of_the_account_and_not_the_ones_they_were_copied_from() {
    let (data, home) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let machine = create_device(DeviceRole::Machine);
    let (local, account, other) = (Account::new(&machine), Account::new(&machine), Account::new(&machine));
    let (original, copy) = (local.thread(1), account.thread(2));
    // Another one with the same title and words, one of a machine that was archived, and one of another account.
    let (twin, archived, foreign) = (account.thread(3), account.thread(4), other.thread(5));
    // Nothing tells whose this is.
    let unknown = "thr_unknown".to_owned();

    let credentials = Arc::new(MemoryCredentialStore::new());
    let draft = |id: &str, thread: &str, text: &str| json!({ "id": id, "threadId": thread, "text": text, "at": 1 });
    {
        let mut store = LocalStore::open(data.path(), credentials.as_ref()).unwrap();
        assert!(store.bind_account(account.id()).unwrap());
        for (id, _) in [&original, &copy, &twin, &foreign] {
            store_thread(&mut store, id, false);
        }
        store_thread(&mut store, &archived.0, true);
        store_thread(&mut store, &unknown, false);
        store.set_setting(Some(local.id()), GRANTS, grants_of(&[&original])).unwrap();
        store.set_setting(Some(other.id()), GRANTS, grants_of(&[&foreign])).unwrap();
        // A grant that says so of a thread that it cannot be about proves nothing.
        let mut forged = local.thread(6).1;
        forged.iter_mut().for_each(|grant| grant["scope"] = json!(twin.0));
        store.set_setting(Some("acc_forged"), GRANTS, json!(forged)).unwrap();
        store.set_setting(Some(account.id()), "sync.devs.v0", json!(account.bundle.entries)).unwrap();
        store.set_setting(Some(account.id()), GRANTS, grants_of(&[&copy, &twin, &archived])).unwrap();
        let drafts = json!([
            draft(&format!("pane_1::{}", original.0), &original.0, "for the original"),
            draft(&format!("pane_1::{}", copy.0), &copy.0, "for the copy"),
            draft(&format!("pane_1::{}", foreign.0), &foreign.0, "elsewhere"),
            { "id": "sent:1", "threadId": original.0, "text": "on its way", "at": 1, "sent": true },
        ]);
        store.set_setting(Some(account.id()), "drafts.v0", drafts).unwrap();
        store.set_setting(Some(account.id()), "diff_notes.v0", json!([{ "threadId": original.0, "note": { "id": "note_1" } }])).unwrap();
    }
    // The thread of the other account has a copy too, which this account does not have.
    write_copies(home.path(), &[(&copy.0, &original.0), ("thr_copy_elsewhere", &original.0), ("thr_copy_of_foreign", &foreign.0)]);

    let mut expected = vec![copy.0.clone(), twin.0.clone(), archived.0.clone(), unknown];
    expected.sort();
    // The first start after the update, and the ones after it. None of them has a connection.
    for _ in 0..2 {
        let engine = ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(data.path().to_owned()),
            credentials: credentials.clone(),
            account_id: Some(account.id().to_owned()),
            email: Some("once@example.test".into()),
            device_identity: Some(account.bundle.client.clone()),
            local_daemon_home: Some(home.path().to_owned()),
            ..Default::default()
        })
        .unwrap();
        let state = engine.state();
        let mut shown: Vec<String> = state.threads.iter().map(|thread| thread.id.clone()).collect();
        shown.sort();
        assert_eq!(shown, expected);
        assert!(state.threads.iter().all(|thread| thread.title == "Hello"));
        assert!(expected.contains(&state.selected_thread_id.unwrap()));
        assert_eq!(state.threads.iter().filter(|thread| thread.archived).count(), 1);

        let drafts = engine.account_setting(account.id(), "drafts.v0").unwrap();
        assert_eq!(drafts, json!([
            draft(&format!("{}::{}", original.0, copy.0), &copy.0, "for the original"),
            draft(&format!("pane_1::{}", copy.0), &copy.0, "for the copy"),
            draft(&format!("pane_1::{}", foreign.0), &foreign.0, "elsewhere"),
            { "id": "sent:1", "threadId": copy.0, "text": "on its way", "at": 1, "sent": true },
        ]));
        assert_eq!(engine.account_setting(account.id(), "diff_notes.v0").unwrap()[0]["threadId"], json!(copy.0));
    }

    let store = LocalStore::open(data.path(), credentials.as_ref()).unwrap();
    let mut found: Vec<String> = store.search("Hello", 50, true).unwrap().into_iter().map(|hit| hit.thread_id).collect();
    found.sort();
    assert_eq!(found, expected);
}
