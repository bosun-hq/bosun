//! Threads that this computer had before the sign-in. The account has a copy of each, under an id that only the daemon
//! can derive (`docs/protocol.md` §11.15.3). It writes down which copy belongs to which thread, and what was typed or
//! open for such a thread goes on with the copy.

use std::path::Path;

use super::*;

/// The settings that name a thread for each entry.
const UNSENT: &[&str] = &["drafts.v0", "diff_notes.v0"];

/// Every copy and its original, for all accounts that this computer was in. `None` when the daemon wrote none down.
fn written_down(home: Option<&Path>) -> Option<Vec<(String, String)>> {
    let home = home.map(Path::to_path_buf).or_else(editor::daemon_state_home)?;
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = rusqlite::Connection::open_with_flags(home.join("eventlog.sqlite"), flags).ok()?;
    db.busy_timeout(Duration::from_millis(250)).ok()?;
    let mut stmt = db.prepare("SELECT copy_id, original FROM account_copies").ok()?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).ok()?;
    rows.collect::<Result<_, _>>().ok()
}

/// The copy that the account in use has, by the id of the original.
pub(super) fn copies(d: &EngineData) -> HashMap<String, String> {
    // The store can have a thread whose key did not get there. Its restored rows are all of this account.
    let is_known = |thread: &str| {
        d.keyring.as_ref().is_some_and(|keyring| keyring.thread_writer(thread).is_some()) || d.thread_details.contains_key(thread)
    };
    let written = written_down(d.local_daemon_home.as_deref()).unwrap_or_default();
    written.into_iter().filter(|(copy, original)| is_known(copy) && !is_known(original)).map(|(copy, original)| (original, copy)).collect()
}

/// Gives drafts and notes to the copies. What has none in this account stays as it is.
pub(super) fn move_unsent(store: &LocalStore, account: &str, copies: &HashMap<String, String>) -> Result<(), EngineError> {
    for key in UNSENT {
        let Some(Value::Array(mut entries)) = store.get_setting(Some(account), key)? else { continue };
        let mut ids: HashSet<String> = entries.iter().filter_map(|entry| entry["id"].as_str().map(str::to_owned)).collect();
        let mut moved = false;
        for entry in &mut entries {
            let Some(thread) = entry["threadId"].as_str().map(str::to_owned) else { continue };
            let Some(copy) = copies.get(&thread) else { continue };
            // An input box is named after its pane and its thread. The page joins a draft whose pane is gone with the
            // one in the open pane, so neither is lost.
            if let Some(pane) = entry["id"].as_str().and_then(|id| id.strip_suffix(&format!("::{thread}"))) {
                let mut id = format!("{pane}::{copy}");
                if ids.contains(&id) {
                    id = format!("{thread}::{copy}");
                }
                ids.insert(id.clone());
                entry["id"] = json!(id);
            }
            entry["threadId"] = json!(copy);
            moved = true;
        }
        if moved {
            store.set_setting(Some(account), key, Value::Array(entries))?;
        }
    }
    Ok(())
}

impl ClientEngine {
    /// The account in use, and the copies it has of threads from before the sign-in, as they were known at the start.
    pub fn copies_of_earlier_threads(&self) -> Option<(String, HashMap<String, String>)> {
        let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        match &d.state.auth_state {
            AuthState::SignedIn { account_id, .. } => Some((account_id.clone(), d.copies_of_earlier_threads.clone())),
            _ => None,
        }
    }
}
