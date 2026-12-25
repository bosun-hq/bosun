//! Settings of the web UI that must outlive the app. Each launch serves the UI from another port, so
//! the web view cannot reach what its last run stored in the browser.

use super::*;

/// Notes on diff lines that no message has taken yet. The TypeScript client names the key.
const DIFF_NOTES: &str = "diff_notes.v0";
/// What was typed and not sent yet.
const DRAFTS: &str = "drafts.v0";
/// Which artifacts keep something on this device. What each page keeps is under the same key with its id behind a colon.
const ARTIFACT_STORAGE: &str = "artifact_storage.v0";
/// Pages may keep 5 MiB of text each. JSON needs a little more.
const MAX_ARTIFACT_STORAGE_BYTES: usize = 6 * 1024 * 1024;
const MAX_VALUE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 2_000;
const MAX_ID_BYTES: usize = 256;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredNote {
    thread_id: String,
    note: Note,
}

// The fields are only here to be checked.
#[derive(Deserialize)]
#[allow(dead_code)]
struct Note {
    id: String,
    path: String,
    at: u32,
    lines: Vec<NoteLine>,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct NoteLine {
    #[serde(rename = "type")]
    kind: NoteLineKind,
    old_line: Option<u32>,
    new_line: Option<u32>,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum NoteLineKind {
    Context,
    Add,
    Del,
    Hunk,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct StoredDraft {
    id: String,
    thread_id: Option<String>,
    text: String,
    #[serde(default)]
    quotes: Vec<Quote>,
    #[serde(default)]
    files: Vec<String>,
    at: u64,
    #[serde(default)]
    sent: bool,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct KeptArtifact {
    id: String,
    at: u64,
    bytes: u64,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct Quote {
    id: String,
    label: String,
    text: String,
}

fn invalid(reason: &str) -> EngineError {
    EngineError::InvalidInput(reason.to_owned())
}

fn is_page_storage(key: &str) -> bool {
    key.strip_prefix(ARTIFACT_STORAGE)
        .and_then(|rest| rest.strip_prefix(':'))
        .is_some_and(crate::live_records::is_artifact_id)
}

/// The store also holds keys, cursors and proofs of the account, and the page must not reach those.
fn check_key(key: &str) -> Result<(), EngineError> {
    if matches!(key, DIFF_NOTES | DRAFTS | ARTIFACT_STORAGE) || is_page_storage(key) { Ok(()) } else { Err(invalid("unsupported account setting")) }
}

/// The errors never repeat the value, because it holds private code and messages.
fn check_value(key: &str, value: &Value) -> Result<(), EngineError> {
    if value.is_null() {
        return Ok(());
    }
    if is_page_storage(key) {
        let is_text = value.as_object().is_some_and(|values| values.values().all(Value::is_string));
        return if is_text && value.to_string().len() <= MAX_ARTIFACT_STORAGE_BYTES {
            Ok(())
        } else {
            Err(invalid("malformed artifact storage"))
        };
    }
    let is_id = |id: &String| !id.is_empty() && id.len() <= MAX_ID_BYTES;
    let count = if key == DRAFTS {
        let drafts = Vec::<StoredDraft>::deserialize(value).map_err(|_| invalid("malformed drafts"))?;
        if !drafts.iter().all(|draft| is_id(&draft.id) && draft.thread_id.iter().all(is_id)) {
            return Err(invalid("malformed drafts"));
        }
        drafts.len()
    } else if key == ARTIFACT_STORAGE {
        let kept = Vec::<KeptArtifact>::deserialize(value).map_err(|_| invalid("malformed artifact storage"))?;
        if !kept.iter().all(|entry| is_id(&entry.id)) {
            return Err(invalid("malformed artifact storage"));
        }
        kept.len()
    } else {
        let notes = Vec::<StoredNote>::deserialize(value).map_err(|_| invalid("malformed diff notes"))?;
        if !notes.iter().all(|entry| is_id(&entry.thread_id) && is_id(&entry.note.id)) {
            return Err(invalid("malformed diff notes"));
        }
        notes.len()
    };
    if count > MAX_ENTRIES || value.to_string().len() > MAX_VALUE_BYTES {
        return Err(invalid("account setting is too large"));
    }
    Ok(())
}

impl ClientEngine {
    /// `Null` when nothing is stored.
    pub fn account_setting(&self, account: &str, key: &str) -> Result<Value, EngineError> {
        check_key(key)?;
        self.with_account_store(account, |store| Ok(store.get_setting(Some(account), key)?.unwrap_or(Value::Null)))
    }

    /// Writes `value`, or erases the setting with `Null`, but only while the store still holds
    /// `previous`. False means that another window wrote first, and nothing changed.
    pub fn replace_account_setting(
        &self,
        account: &str,
        key: &str,
        previous: &Value,
        value: Value,
    ) -> Result<bool, EngineError> {
        check_key(key)?;
        check_value(key, &value)?;
        self.with_account_store(account, |store| store.replace_account_setting(account, key, previous, value))
    }

    fn with_account_store<T>(
        &self,
        account: &str,
        action: impl FnOnce(&mut LocalStore) -> Result<T, LocalStoreError>,
    ) -> Result<T, EngineError> {
        // Held until the store is done: signing out first changes this state and then erases the
        // store, so a late write can never land behind the erasure.
        let data = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(&data.state.auth_state, AuthState::SignedIn { account_id, .. } if account_id == account) {
            return Err(invalid("not signed in to this account"));
        }
        let mut store = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        let store = store.as_mut().ok_or_else(|| invalid("no local store"))?;
        Ok(action(store)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: &str = "acc_notes";

    fn entry(thread: &str, id: &str, text: &str) -> Value {
        json!({
            "threadId": thread,
            "note": {
                "id": id, "path": "src/a.ts", "at": 1, "text": text,
                "lines": [{ "type": "add", "newLine": 11, "text": "let secret = 1;" }],
            },
        })
    }

    fn open(directory: &std::path::Path, credentials: &Arc<MemoryCredentialStore>) -> ClientEngine {
        ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(directory.to_owned()),
            credentials: credentials.clone(),
            account_id: Some(ACCOUNT.into()),
            email: Some("notes@example.test".into()),
            ..Default::default()
        })
        .unwrap()
    }

    #[test]
    fn notes_outlive_the_app_encrypted_and_signing_out_erases_them() {
        let directory = tempfile::tempdir().unwrap();
        let credentials = Arc::new(MemoryCredentialStore::new());
        let notes = json!([entry("thr_a", "note_1", "rename this")]);

        let engine = open(directory.path(), &credentials);
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), Value::Null);
        assert!(engine.replace_account_setting(ACCOUNT, DIFF_NOTES, &Value::Null, notes.clone()).unwrap());
        for file in std::fs::read_dir(directory.path()).unwrap() {
            let bytes = std::fs::read(file.unwrap().path()).unwrap();
            assert!(!bytes.windows(11).any(|part| part == b"rename this" || part == b"let secret "));
        }
        drop(engine);

        let engine = open(directory.path(), &credentials);
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), notes);
        assert!(engine.account_setting("acc_other", DIFF_NOTES).is_err());
        assert!(engine.replace_account_setting("acc_other", DIFF_NOTES, &Value::Null, notes.clone()).is_err());

        engine.sign_out_live().unwrap();
        // Another window may still be writing.
        assert!(engine.replace_account_setting(ACCOUNT, DIFF_NOTES, &Value::Null, notes).is_err());
        drop(engine);
        let engine = open(directory.path(), &credentials);
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), Value::Null);
    }

    #[test]
    fn a_write_based_on_an_old_read_changes_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let engine = open(directory.path(), &Arc::new(MemoryCredentialStore::new()));
        let replace = |previous: &Value, value: &Value| {
            engine.replace_account_setting(ACCOUNT, DIFF_NOTES, previous, value.clone()).unwrap()
        };
        let one = json!([entry("thr_a", "note_1", "one")]);
        let two = json!([entry("thr_a", "note_2", "two")]);
        assert!(replace(&Value::Null, &one));
        assert!(!replace(&Value::Null, &two));
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), one);
        assert!(replace(&one, &two));
        assert!(!replace(&one, &Value::Null));
        assert!(replace(&two, &Value::Null));
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), Value::Null);
    }

    #[test]
    fn only_well_formed_notes_of_a_bounded_size_are_taken() {
        let directory = tempfile::tempdir().unwrap();
        let engine = open(directory.path(), &Arc::new(MemoryCredentialStore::new()));
        let refused = |key: &str, value: Value| {
            engine.replace_account_setting(ACCOUNT, key, &Value::Null, value).unwrap_err().to_string()
        };
        assert!(engine.account_setting(ACCOUNT, SETTING_SYNC_GRANTS).is_err());
        refused(SETTING_SYNC_GRANTS, json!([]));

        refused(DIFF_NOTES, json!({ "thr_a": [] }));
        refused(DIFF_NOTES, json!([entry("", "note_1", "x")]));
        refused(DIFF_NOTES, json!([entry("thr_a", &"n".repeat(MAX_ID_BYTES + 1), "x")]));
        let mut wrong_line = entry("thr_a", "note_1", "x");
        wrong_line["note"]["lines"][0]["type"] = json!("private words");
        assert!(!refused(DIFF_NOTES, json!([wrong_line])).contains("private words"));

        refused(DIFF_NOTES, json!([entry("thr_a", "note_1", &"x".repeat(MAX_VALUE_BYTES))]));
        refused(DIFF_NOTES, Value::Array(vec![entry("thr_a", "note_1", "x"); MAX_ENTRIES + 1]));
        assert_eq!(engine.account_setting(ACCOUNT, DIFF_NOTES).unwrap(), Value::Null);
    }

    #[test]
    fn what_an_artifact_page_keeps_is_text_under_its_own_id() {
        let directory = tempfile::tempdir().unwrap();
        let engine = open(directory.path(), &Arc::new(MemoryCredentialStore::new()));
        let write = |key: &str, value: Value| engine.replace_account_setting(ACCOUNT, key, &Value::Null, value);
        assert!(write("artifact_storage.v0:art_vote", json!({ "choice": "a" })).unwrap());
        assert_eq!(engine.account_setting(ACCOUNT, "artifact_storage.v0:art_vote").unwrap(), json!({ "choice": "a" }));
        assert!(write(ARTIFACT_STORAGE, json!([{ "id": "art_vote", "at": 1, "bytes": 14 }])).unwrap());
        assert!(write("artifact_storage.v0:../keys", json!({})).is_err());
        assert!(write("artifact_storage.v0:art_other", json!({ "choice": 1 })).is_err());
        assert!(write("artifact_storage.v0:art_other", json!({ "x": "y".repeat(MAX_ARTIFACT_STORAGE_BYTES) })).is_err());
    }

    #[test]
    fn drafts_are_kept_in_their_own_shape() {
        let directory = tempfile::tempdir().unwrap();
        let engine = open(directory.path(), &Arc::new(MemoryCredentialStore::new()));
        let drafts = json!([
            { "id": "new", "text": "half a thought", "at": 1 },
            { "id": "pane_1::thr_a", "threadId": "thr_a", "text": "", "at": 2, "files": ["a.png"], "sent": true,
              "quotes": [{ "id": "msg:1", "label": "a", "text": "a" }] },
        ]);
        let write = |value: Value| engine.replace_account_setting(ACCOUNT, DRAFTS, &Value::Null, value);
        assert!(write(json!([{ "id": "", "text": "x", "at": 1 }])).is_err());
        assert!(!write(json!([{ "id": "new", "text": ["private words"], "at": 1 }])).unwrap_err().to_string().contains("private"));
        assert!(write(drafts.clone()).unwrap());
        assert_eq!(engine.account_setting(ACCOUNT, DRAFTS).unwrap(), drafts);
    }
}
