//! Threads of this machine's local account, as the attached account sees them.
//!
//! A machine can be used before it is added to an account. A thread id commits to the account it was
//! made in, so such a thread cannot move. The account gets a copy of it: a thread with an id and key
//! of its own that holds the same records. The original stays the only one the machine works on.
//! Whatever is written to it is written to the copy as well, and a command for the copy is a command
//! for the original.
//!
//! Id and key of a copy follow from the machine's own key, so the same thread always has the same copy.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tracing::{error, warn};

use crate::crypto::{
    b64u, build_frame, build_record, from_b64u_fixed, genesis_hash, hkdf_sha256, thread_id_of,
};
use crate::engine_dispatch;
use crate::engine::{EngineSession, EngineShared, ThreadRuntimeState};
use crate::identity_ext::{commit_thread_key, CommittedKey};
use crate::protocol::{FrameBody, FrameCounter, RecordBody};
use crate::thread_ops::BlobReference;
use crate::upgrade::DirectRouteTarget;

/// Records copied before other threads get a turn to write.
const PAGE: usize = 64;

struct Copy {
    id: String,
    nonce: String,
    key: [u8; 32],
    seq: u64,
    last_hash: [u8; 32],
    frames: u64,
}

#[derive(Default)]
struct Attached {
    account: String,
    /// By the id of the original.
    copies: HashMap<String, Copy>,
    originals: HashMap<String, String>,
}

#[derive(Default)]
pub(crate) struct AccountCopies {
    /// Locked after `EngineShared::threads`.
    attached: Mutex<Option<Attached>>,
}

/// Replaces every string that is a thread id `other` knows. Text that only mentions an id, such as the
/// path of a worktree, stays as it is.
fn replace_ids<'a>(value: &mut Value, other: &impl Fn(&str) -> Option<&'a String>) {
    match value {
        Value::String(text) => {
            if let Some(id) = other(text) {
                *text = id.clone();
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| replace_ids(item, other)),
        Value::Object(fields) => fields.values_mut().for_each(|field| replace_ids(field, other)),
        _ => {}
    }
}

/// Encrypted files a record refers to that are not in the user's own storage.
fn blobs_of(value: &Value, found: &mut Vec<String>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| blobs_of(item, found)),
        Value::Object(fields) => {
            if fields.contains_key("blob") && fields.contains_key("fileKey") && !fields.contains_key("storageId") {
                found.push(value.to_string());
            }
            fields.values().for_each(|field| blobs_of(field, found));
        }
        _ => {}
    }
}

fn is_copied(state: &ThreadRuntimeState) -> bool {
    state.route == DirectRouteTarget::Local
        && state.last_header.as_ref().is_none_or(|header| header.data["purpose"] != "incoming_tasks")
}

impl EngineShared {
    /// Gives the account of `session` its copies. Runs at the start of every session with the account
    /// relay, before the uplink: the keys of new copies wait among the unconfirmed grants.
    pub(crate) fn attach_account_copies(self: &Arc<Self>, session: &EngineSession, local_account: &str) {
        if session.account == local_account || session.list.head().is_none() {
            return;
        }
        let local: Vec<String> = {
            let threads = self.threads.lock().unwrap();
            threads.iter().filter(|(_, state)| is_copied(state)).map(|(id, _)| id.clone()).collect()
        };
        for thread in &local {
            engine_dispatch::name_from_history(self, thread);
        }
        let originals: Vec<String> = {
            let threads = self.threads.lock().unwrap();
            let mut attached = self.account_copies.attached.lock().unwrap();
            if attached.as_ref().is_none_or(|a| a.account != session.account) {
                *attached = Some(Attached { account: session.account.clone(), ..Attached::default() });
            }
            let attached = attached.as_mut().unwrap();
            for (id, _) in threads.iter().filter(|(_, state)| is_copied(state)) {
                self.add_account_copy(attached, id);
            }
            attached.copies.keys().cloned().collect()
        };
        let shared = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            for original in originals {
                while shared.copy_next_records(&original) {}
            }
            shared.upload_copied_blobs();
        });
    }

    /// The machine left the account. The copies stay as they are and continue if it returns.
    pub(crate) fn detach_account_copies(&self) {
        *self.account_copies.attached.lock().unwrap() = None;
    }

    fn add_account_copy(&self, attached: &mut Attached, original: &str) {
        if attached.copies.contains_key(original) {
            return;
        }
        let secret = |purpose: &[u8]| {
            let info = format!("{}:{original}", attached.account);
            hkdf_sha256(&self.identity.sign_seed, purpose, info.as_bytes(), 32)
        };
        let (Ok(nonce), Ok(key)) = (secret(b"bosun/account-copy-id/v0"), secret(b"bosun/account-copy-key/v0")) else {
            return;
        };
        let nonce = b64u(&nonce[..16]);
        let Ok(id) = thread_id_of(&attached.account, &self.identity.device, &nonce) else {
            return;
        };
        if let Err(err) = self.events.put_account_copy(&id, original) {
            return error!(thread = original, error = %err, "failed to save an account copy");
        }
        let (seq, last_hash) = match self.events.head(&id) {
            Ok(Some(head)) => (head.seq, from_b64u_fixed::<32>(&head.record_hash).unwrap_or_default()),
            Ok(None) => (0, genesis_hash()),
            Err(err) => return error!(thread = original, error = %err, "failed to read an account copy"),
        };
        attached.originals.insert(id.clone(), original.to_owned());
        let key = key.try_into().expect("32 bytes were asked for");
        attached.copies.insert(original.to_owned(), Copy { id, nonce, key, seq, last_hash, frames: 0 });
    }

    /// Copies a page of records the copy lacks. Returns whether there may be more.
    fn copy_next_records(&self, original: &str) -> bool {
        let threads = self.threads.lock().unwrap();
        let mut attached = self.account_copies.attached.lock().unwrap();
        let (Some(state), Some(attached)) = (threads.get(original), attached.as_mut()) else {
            return false;
        };
        let Some(from) = attached.copies.get(original).map(|copy| copy.seq) else {
            return false;
        };
        if from >= state.seq {
            return false;
        }
        let records = match self.events.read_records(original, state.epoch, from, PAGE) {
            Ok(records) => records,
            Err(err) => {
                error!(thread = original, error = %err, "failed to read records for the account");
                return false;
            }
        };
        for record in &records {
            let Ok(body) = serde_json::from_str::<RecordBody>(&record.payload_json) else {
                error!(thread = original, seq = record.seq, "a record of an account copy is unreadable");
                return false;
            };
            if !self.append_to_copy(attached, original, state, &body) {
                return false;
            }
        }
        !records.is_empty()
    }

    fn append_to_copy(
        &self,
        attached: &mut Attached,
        original: &str,
        state: &ThreadRuntimeState,
        body: &RecordBody,
    ) -> bool {
        let mut data = body.data.clone();
        replace_ids(&mut data, &|id| attached.copies.get(id).map(|copy| &copy.id));
        let mut blobs = Vec::new();
        blobs_of(&data, &mut blobs);
        let body = RecordBody { data, ..body.clone() };
        let copy = attached.copies.get_mut(original).expect("the caller looked it up");
        let sealed = build_record(
            &copy.id, 0, copy.seq + 1, &copy.last_hash, &body, "k1", &copy.key, &self.identity, None,
        );
        let appended = sealed.map_err(|err| err.to_string()).and_then(|(envelope, hash)| {
            let envelope = serde_json::to_string(&envelope).map_err(|err| err.to_string())?;
            let payload = serde_json::to_string(&body).map_err(|err| err.to_string())?;
            self.events.put_unsent_blobs(&copy.id, &blobs).map_err(|err| err.to_string())?;
            self.events
                .append_record_with_envelope(
                    &copy.id, state.runtime, 0, copy.seq + 1, &b64u(&hash), &payload, Some(&envelope),
                )
                .map_err(|err| err.to_string())?;
            Ok(hash)
        });
        match appended {
            Ok(hash) => {
                copy.seq += 1;
                copy.last_hash = hash;
                self.uplink_pump(&copy.id);
                true
            }
            Err(err) => {
                error!(thread = original, error = %err, "failed to write a record for the account");
                false
            }
        }
    }

    /// Writes a record that was just added to a local thread to its copy.
    pub(crate) fn copy_record(&self, original: &str, state: &ThreadRuntimeState, body: &RecordBody) {
        let mut attached = self.account_copies.attached.lock().unwrap();
        let Some(attached) = attached.as_mut().filter(|_| is_copied(state)) else {
            return;
        };
        if !attached.copies.contains_key(original) {
            self.add_account_copy(attached, original);
            let list = self.account_list.lock().unwrap().clone();
            if let (Some(copy), Some(list)) = (attached.copies.get(original), list) {
                if let Some(key) = committed_key(&attached.account, copy, self) {
                    self.grant_missing_clients(DirectRouteTarget::Remote, &list, &[key]);
                }
            }
        }
        // A copy that is further behind gets this record with the ones before it.
        if attached.copies.get(original).is_some_and(|copy| copy.seq + 1 == state.seq)
            && self.append_to_copy(attached, original, state, body)
        {
            self.upload_copied_blobs();
        }
    }

    pub(crate) fn copy_frame(&self, original: &str, frame: &FrameBody) {
        let mut attached = self.account_copies.attached.lock().unwrap();
        let Some(attached) = attached.as_mut() else {
            return;
        };
        let mut extra = Value::Object(frame.extra.clone());
        replace_ids(&mut extra, &|id| attached.copies.get(id).map(|copy| &copy.id));
        let (Some(copy), Value::Object(extra)) = (attached.copies.get_mut(original), extra) else {
            return;
        };
        let fctr = FrameCounter { n: copy.frames, ..frame.fctr.clone() };
        copy.frames += 1;
        let body = FrameBody { fctr, extra, ..frame.clone() };
        let Ok(envelope) = build_frame(&copy.id, "k1", &copy.key, &self.identity, &body, None) else {
            return;
        };
        if let Ok(raw) = serde_json::to_string(&envelope) {
            self.send_raw_envelope_on(DirectRouteTarget::Remote, raw);
        }
    }

    /// Names threads the way the reader of a message on `route` knows them.
    pub(crate) fn use_account_ids(&self, route: DirectRouteTarget, message: &mut Value) {
        if route == DirectRouteTarget::Remote {
            if let Some(attached) = &*self.account_copies.attached.lock().unwrap() {
                replace_ids(message, &|id| attached.copies.get(id).map(|copy| &copy.id));
            }
        }
    }

    /// Names threads the way this machine knows them, in a message that arrived on `route`.
    pub(crate) fn use_original_ids(&self, route: DirectRouteTarget, message: &mut Value) {
        if route == DirectRouteTarget::Remote {
            if let Some(attached) = &*self.account_copies.attached.lock().unwrap() {
                replace_ids(message, &|id| attached.originals.get(id));
            }
        }
    }

    pub(crate) fn original_thread(&self, thread: &str) -> String {
        let attached = self.account_copies.attached.lock().unwrap();
        attached.as_ref().and_then(|a| a.originals.get(thread)).map_or(thread, String::as_str).to_owned()
    }

    pub(crate) fn account_copy_of(&self, thread: &str) -> Option<String> {
        let attached = self.account_copies.attached.lock().unwrap();
        attached.as_ref()?.copies.get(thread).map(|copy| copy.id.clone())
    }

    /// Id, account and nonce of a thread's copy.
    pub(crate) fn account_copy_nonce(&self, thread: &str) -> Option<(String, String, String)> {
        let attached = self.account_copies.attached.lock().unwrap();
        let attached = attached.as_ref()?;
        let copy = attached.copies.get(thread)?;
        Some((copy.id.clone(), attached.account.clone(), copy.nonce.clone()))
    }

    pub(crate) fn remove_account_copy(&self, original: &str) {
        if let Some(attached) = self.account_copies.attached.lock().unwrap().as_mut() {
            if let Some(copy) = attached.copies.remove(original) {
                attached.originals.remove(&copy.id);
            }
        }
    }

    pub(crate) fn account_copy_keys(&self) -> Vec<CommittedKey> {
        let attached = self.account_copies.attached.lock().unwrap();
        let Some(attached) = &*attached else {
            return Vec::new();
        };
        attached.copies.values().filter_map(|copy| committed_key(&attached.account, copy, self)).collect()
    }

    /// Files of local threads are only on this machine. A file that cannot be sent waits for the next
    /// record with a file, or the next session.
    fn upload_copied_blobs(&self) {
        let pending = match self.events.unsent_blobs() {
            Ok(pending) if !pending.is_empty() => pending,
            Ok(_) => return,
            Err(err) => return error!(error = %err, "failed to read files for the account"),
        };
        let (Some(backend), Ok(runtime)) =
            (self.blob_backend.lock().unwrap().clone(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        let events = Arc::clone(&self.events);
        runtime.spawn(async move {
            for (thread, blob) in pending {
                let Ok(reference) = serde_json::from_str::<BlobReference>(&blob) else {
                    let _ = events.remove_unsent_blob(&thread, &blob);
                    continue;
                };
                match backend.publish_local_blob(&thread, &reference).await {
                    Ok(()) => {
                        let _ = events.remove_unsent_blob(&thread, &blob);
                    }
                    Err(err) => {
                        warn!(%thread, code = err.code(), "a file of a local thread did not reach the account");
                        if err.is_retryable() {
                            return;
                        }
                    }
                }
            }
        });
    }
}

fn committed_key(account: &str, copy: &Copy, shared: &EngineShared) -> Option<CommittedKey> {
    commit_thread_key(account, &copy.id, &copy.nonce, "k1", copy.key, 0, &shared.identity)
        .map_err(|err| error!(thread = %copy.id, error = %err, "failed to share the key of an account copy"))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_whole_values_are_replaced() {
        let (from, to) = ("thr_aaaaaaaaaaaaaaaaaaaaaaaaaa", "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned());
        let mut value = json!({ "thread": from, "path": format!("/w/{from}"), "list": [{ "id": from }, 1, null] });
        replace_ids(&mut value, &|id| (id == from).then_some(&to));
        assert_eq!(value, json!({ "thread": to, "path": format!("/w/{from}"), "list": [{ "id": to }, 1, null] }));
    }
}
