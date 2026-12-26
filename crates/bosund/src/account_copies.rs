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
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use tracing::{error, warn};

use crate::crypto::{
    b64u, build_frame, build_record, from_b64u_fixed, genesis_hash, hkdf_sha256, thread_id_of,
};
use crate::engine_dispatch;
use crate::engine::{EngineSession, EngineShared, ThreadRuntimeState};
use crate::account_store::GrantedKeys;
use crate::identity_ext::{commit_thread_key, CommittedKey, DeviceList};
use crate::thread_grants::{is_exposed, rotation_record, ThreadKey};
use crate::snapshots::Position;
use crate::protocol::{FrameBody, FrameCounter, RecordBody};
use crate::thread_ops::BlobReference;
use crate::upgrade::DirectRouteTarget;

/// Records copied before other threads get a turn to write.
const PAGE: usize = 64;

struct Copy {
    id: String,
    nonce: String,
    epoch: u64,
    /// Epochs that a snapshot opened.
    snapshots: BTreeSet<u64>,
    seq: u64,
    last_hash: [u8; 32],
    /// Last record of the original that the copy has.
    copied: (u64, u64),
    /// Whether the copy has caught up with what was there when it was attached.
    live: bool,
    frames: u64,
}

impl Copy {
    /// A copy gets a new key for every new epoch, unless a snapshot opened it.
    fn key(&self, shared: &EngineShared, account: &str, original: &str, mut epoch: u64) -> ThreadKey {
        while self.snapshots.contains(&epoch) {
            epoch -= 1;
        }
        let id = format!("k{}", epoch + 1);
        let secret = derived(shared, b"bosun/account-copy-key/v0", &format!("{account}:{original}:{id}"));
        ThreadKey { id, secret }
    }
}

pub(crate) fn derived(shared: &EngineShared, purpose: &[u8], info: &str) -> [u8; 32] {
    let bytes = hkdf_sha256(&shared.identity.sign_seed, purpose, info.as_bytes(), 32);
    bytes.expect("32 bytes is a valid length").try_into().expect("32 bytes were asked for")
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

const LINK: &str = "bosun://thread/";

/// Replaces every string that is a thread id `other` knows, or a link into that thread. Text that only mentions an id, such as the
/// path of a worktree, stays as it is.
pub(crate) fn replace_ids<'a>(value: &mut Value, other: &impl Fn(&str) -> Option<&'a String>) {
    match value {
        Value::String(text) => {
            if let Some(id) = other(text) {
                *text = id.clone();
            } else if let Some((id, rest)) = text.strip_prefix(LINK).and_then(|link| link.split_once('/')) {
                if let Some(id) = other(id) {
                    *text = format!("{LINK}{id}/{rest}");
                }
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
    pub(crate) fn attach_account_copies(&self, session: &EngineSession, local_account: &str) {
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
        let threads = self.threads.lock().unwrap();
        let mut attached = self.account_copies.attached.lock().unwrap();
        if attached.as_ref().is_none_or(|a| a.account != session.account) {
            *attached = Some(Attached { account: session.account.clone(), ..Attached::default() });
        }
        let attached = attached.as_mut().unwrap();
        for (id, _) in threads.iter().filter(|(_, state)| is_copied(state)) {
            self.add_account_copy(attached, id);
        }
    }

    /// Copies what was written since the last session. The copies have their current keys by now.
    pub(crate) fn continue_account_copies(self: &Arc<Self>) {
        let attached = self.account_copies.attached.lock().unwrap();
        let originals: Vec<String> = attached.iter().flat_map(|attached| attached.copies.keys().cloned()).collect();
        drop(attached);
        let shared = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            for original in originals {
                while shared.copy_next_records(&original) {}
            }
            shared.upload_copied_blobs();
        });
    }

    /// Id and nonce of the copy of a thread in `account`.
    fn copy_id(&self, account: &str, original: &str) -> Option<(String, String)> {
        let seed = derived(self, b"bosun/account-copy-id/v0", &format!("{account}:{original}"));
        let nonce = b64u(&seed[..16]);
        Some((thread_id_of(account, &self.identity.device, &nonce).ok()?, nonce))
    }

    /// The machine leaves `account`. What was written until now belongs to that account, and never
    /// goes to another one, also when the copy was still waiting for a connection.
    pub(crate) fn keep_from_other_accounts(&self, account: &str) {
        let threads = self.threads.lock().unwrap();
        for (thread, _) in threads.iter().filter(|(_, state)| is_copied(state)) {
            let Some((id, _)) = self.copy_id(account, thread) else {
                continue;
            };
            if let Err(err) = self.events.put_account_copy(&id, thread) {
                error!(thread, error = %err, "failed to keep a thread with its account");
            }
        }
    }

    /// The machine left the account. The copies stay as they are and continue if it returns.
    pub(crate) fn detach_account_copies(&self) {
        *self.account_copies.attached.lock().unwrap() = None;
    }

    fn add_account_copy(&self, attached: &mut Attached, original: &str) {
        if attached.copies.contains_key(original) || self.is_kept_thread(original) {
            return;
        }
        let Some((id, nonce)) = self.copy_id(&attached.account, original) else {
            return;
        };
        // What was written in one account is not shown to the next.
        match self.events.is_copied_elsewhere(original, &id) {
            Ok(false) => {}
            Ok(true) => return,
            Err(err) => return error!(thread = original, error = %err, "failed to open an account copy"),
        }
        let stored = self.events.put_account_copy(&id, original).and_then(|()| {
            let copied = self.events.content_position(original, self.events.content_count(&id)?)?;
            Ok((self.events.head(&id)?, copied.unwrap_or_default(), self.events.copy_snapshots(&id)?))
        });
        let (head, copied, snapshots) = match stored {
            Ok(stored) => stored,
            Err(err) => return error!(thread = original, error = %err, "failed to open an account copy"),
        };
        let (epoch, seq, last_hash) = head.map_or((0, 0, genesis_hash()), |head| {
            (head.epoch, head.seq, from_b64u_fixed::<32>(&head.record_hash).unwrap_or_default())
        });
        attached.originals.insert(id.clone(), original.to_owned());
        let frames = self.first_frame(&id);
        let copy = Copy { id, nonce, epoch, snapshots, seq, last_hash, copied, live: false, frames };
        attached.copies.insert(original.to_owned(), copy);
    }

    fn copy_next_records(&self, original: &str) -> bool {
        let threads = self.threads.lock().unwrap();
        let mut attached = self.account_copies.attached.lock().unwrap();
        match (threads.get(original), attached.as_mut()) {
            (Some(state), Some(attached)) => self.copy_page(attached, original, state),
            _ => false,
        }
    }

    /// Copies a page of records the copy lacks. Returns whether there may be more.
    fn copy_page(&self, attached: &mut Attached, original: &str, state: &ThreadRuntimeState) -> bool {
        let Some(copy) = attached.copies.get_mut(original) else {
            return false;
        };
        let records = match self.events.records_after(original, copy.copied, PAGE) {
            Ok(records) => records,
            Err(err) => {
                error!(thread = original, error = %err, "failed to read records for the account");
                return false;
            }
        };
        if records.is_empty() {
            copy.live = true;
            return false;
        }
        for record in &records {
            let Ok(body) = serde_json::from_str::<RecordBody>(&record.payload_json) else {
                error!(thread = original, seq = record.seq, "a record of an account copy is unreadable");
                return false;
            };
            // The copy opens its own epochs.
            if body.kind != "snapshot" && !self.append_to_copy(attached, original, state, &body) {
                return false;
            }
            attached.copies.get_mut(original).unwrap().copied = (record.epoch, record.seq);
        }
        true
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
        let key = copy.key(self, &attached.account, original, copy.epoch);
        let sealed = build_record(
            &copy.id, copy.epoch, copy.seq + 1, &copy.last_hash, &body, &key.id, &key.secret, &self.identity, None,
        );
        let appended = sealed.map_err(|err| err.to_string()).and_then(|(envelope, hash)| {
            let envelope = serde_json::to_string(&envelope).map_err(|err| err.to_string())?;
            let payload = serde_json::to_string(&body).map_err(|err| err.to_string())?;
            self.events.put_unsent_blobs(&copy.id, &blobs).map_err(|err| err.to_string())?;
            self.events
                .append_record_with_envelope(
                    &copy.id, state.runtime, copy.epoch, copy.seq + 1, &b64u(&hash), &payload, Some(&envelope),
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
            if let (Some(copy), Some(list)) = (attached.copies.get_mut(original), list) {
                copy.live = true;
                let keys = committed_keys(&attached.account, original, copy, self);
                self.grant_missing_clients(DirectRouteTarget::Remote, &list, &keys);
            }
        }
        // One that is still catching up gets this record with the ones before it.
        let Some(copy) = attached.copies.get(original).filter(|copy| copy.live) else {
            return;
        };
        if copy.copied == (state.epoch, state.seq - 1) && body.kind != "snapshot" {
            if self.append_to_copy(attached, original, state, body) {
                attached.copies.get_mut(original).unwrap().copied = (state.epoch, state.seq);
            }
        } else {
            while self.copy_page(attached, original, state) {}
        }
        self.upload_copied_blobs();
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
        let key = copy.key(self, &attached.account, original, copy.epoch);
        let Ok(envelope) = build_frame(&copy.id, &key.id, &key.secret, &self.identity, &body, None) else {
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

    /// Names threads and their records the way this machine knows them, in a command that arrived on
    /// `route`.
    pub(crate) fn use_original_ids(&self, route: DirectRouteTarget, command: &mut Value) {
        if route != DirectRouteTarget::Remote {
            return;
        }
        let threads = self.threads.lock().unwrap();
        let attached = self.account_copies.attached.lock().unwrap();
        let Some(attached) = &*attached else {
            return;
        };
        let original = command["thread"].as_str().and_then(|id| attached.originals.get(id)).cloned();
        replace_ids(command, &|id| attached.originals.get(id));
        let copy = original.as_ref().and_then(|original| attached.copies.get(original));
        let (Some(original), Some(copy)) = (original, copy) else {
            return;
        };
        if command["epoch"].as_u64() == Some(copy.epoch) {
            if let Some(state) = threads.get(&original) {
                command["epoch"] = state.epoch.into();
            }
        }
        if let (Some(epoch), Some(seq)) = (command["sourceEpoch"].as_u64(), command["sourceSeq"].as_u64()) {
            let position = self.events.content_index(&copy.id, (epoch, seq));
            if let Ok(Some((epoch, seq))) = position.and_then(|n| self.events.content_position(&original, n)) {
                command["sourceEpoch"] = epoch.into();
                command["sourceSeq"] = seq.into();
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

    pub(crate) fn account_copy_ids(&self) -> Vec<String> {
        let attached = self.account_copies.attached.lock().unwrap();
        attached.iter().flat_map(|attached| attached.originals.keys().cloned()).collect()
    }

    /// Whether a local thread is not for the account this machine is in.
    pub(crate) fn is_withheld(&self, thread: &str) -> bool {
        let attached = self.account_copies.attached.lock().unwrap();
        attached.is_some()
            && (self.is_kept_thread(thread)
                || self.events.is_copied_elsewhere(thread, "").unwrap_or(true)
                    && !attached.as_ref().is_some_and(|attached| attached.copies.contains_key(thread)))
    }

    pub(crate) fn is_account_copy(&self, thread: &str) -> bool {
        let attached = self.account_copies.attached.lock().unwrap();
        attached.as_ref().is_some_and(|attached| attached.originals.contains_key(thread))
    }

    pub(crate) fn account_copy_position(&self, copy: &str, hash: &str) -> Option<Position> {
        let attached = self.account_copies.attached.lock().unwrap();
        let attached = attached.as_ref()?;
        let original = attached.originals.get(copy)?;
        let copy = attached.copies.get(original)?;
        let keys = committed_keys(&attached.account, original, copy, self);
        Some(Position {
            epoch: copy.epoch,
            seq: copy.seq,
            hash: hash.to_owned(),
            key: copy.key(self, &attached.account, original, copy.epoch),
            keys: keys.into_iter().map(|key| (key.key, (key.from_epoch, key.secret))).collect(),
        })
    }

    pub(crate) fn append_snapshot_to_copy(&self, id: &str, at: &Position, opener: &RecordBody) -> Result<bool, String> {
        let threads = self.threads.lock().unwrap();
        let mut attached = self.account_copies.attached.lock().unwrap();
        let Some(Attached { account, copies, originals }) = attached.as_mut() else { return Ok(false) };
        let Some(original) = originals.get(id) else { return Ok(false) };
        let (Some(copy), Some(state)) = (copies.get_mut(original), threads.get(original)) else { return Ok(false) };
        let key = copy.key(self, account, original, copy.epoch);
        if !at.is_at(copy.epoch, copy.seq, &key) || b64u(&copy.last_hash) != at.hash {
            return Ok(false);
        }
        let epoch = copy.epoch + 1;
        let text = |err: crate::store::StoreError| err.to_string();
        // Known before the record is there: its key follows from this.
        self.events.put_copy_snapshot(&copy.id, epoch).map_err(text)?;
        let (envelope, hash) =
            build_record(&copy.id, epoch, 1, &copy.last_hash, opener, &key.id, &key.secret, &self.identity, None)
                .map_err(|err| err.to_string())?;
        let envelope = serde_json::to_string(&envelope).map_err(|err| err.to_string())?;
        let payload = serde_json::to_string(opener).map_err(|err| err.to_string())?;
        self.events
            .append_record_with_envelope(&copy.id, state.runtime, epoch, 1, &b64u(&hash), &payload, Some(&envelope))
            .map_err(text)?;
        copy.snapshots.insert(epoch);
        (copy.epoch, copy.seq, copy.last_hash) = (epoch, 1, hash);
        self.uplink_pump(&copy.id);
        Ok(true)
    }

    pub(crate) fn account_copy_keys(&self) -> Vec<CommittedKey> {
        let attached = self.account_copies.attached.lock().unwrap();
        let Some(attached) = &*attached else {
            return Vec::new();
        };
        let copies = attached.copies.iter();
        copies.flat_map(|(original, copy)| committed_keys(&attached.account, original, copy, self)).collect()
    }

    /// The same as for other threads (§11.9): a new key once a device that had the old one is removed.
    pub(crate) fn rotate_account_copies(&self, list: &DeviceList, granted: &GrantedKeys) {
        let threads = self.threads.lock().unwrap();
        let mut attached = self.account_copies.attached.lock().unwrap();
        let Some(Attached { account, copies, .. }) = attached.as_mut() else {
            return;
        };
        for (original, copy) in copies {
            let old = copy.key(self, account, original, copy.epoch);
            let Some(state) = threads.get(original).filter(|_| copy.seq > 0) else {
                continue;
            };
            if !is_exposed(granted, &copy.id, &old.id, list) {
                continue;
            }
            // A snapshot that was about to open this epoch did not get to it.
            if let Err(err) = self.events.remove_copy_snapshot(&copy.id, copy.epoch + 1) {
                error!(thread = %original, error = %err, "failed to rotate the key of an account copy");
                continue;
            }
            copy.snapshots.remove(&(copy.epoch + 1));
            let key = copy.key(self, account, original, copy.epoch + 1);
            let items = self.events.item_count(&copy.id).unwrap_or(0);
            let opener = rotation_record(copy.epoch, copy.seq, &copy.last_hash, items);
            copy.epoch += 1;
            if let Some(key) = committed_keys(account, original, copy, self).pop() {
                self.grant_missing_clients(DirectRouteTarget::Remote, list, &[key]);
            }
            let sealed = build_record(
                &copy.id, copy.epoch, 1, &copy.last_hash, &opener, &key.id, &key.secret, &self.identity, None,
            );
            let appended = sealed.map_err(|err| err.to_string()).and_then(|(envelope, hash)| {
                let envelope = serde_json::to_string(&envelope).map_err(|err| err.to_string())?;
                let payload = serde_json::to_string(&opener).map_err(|err| err.to_string())?;
                self.events
                    .append_record_with_envelope(
                        &copy.id, state.runtime, copy.epoch, 1, &b64u(&hash), &payload, Some(&envelope),
                    )
                    .map_err(|err| err.to_string())?;
                Ok(hash)
            });
            match appended {
                Ok(hash) => {
                    copy.seq = 1;
                    copy.last_hash = hash;
                    self.uplink_pump(&copy.id);
                }
                Err(err) => {
                    copy.epoch -= 1;
                    error!(thread = %original, error = %err, "failed to rotate the key of an account copy");
                }
            }
        }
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

/// All keys of a copy, the current one last.
fn committed_keys(account: &str, original: &str, copy: &Copy, shared: &EngineShared) -> Vec<CommittedKey> {
    let keys = (0..=copy.epoch).filter(|epoch| !copy.snapshots.contains(epoch)).map(|epoch| {
        let key = copy.key(shared, account, original, epoch);
        commit_thread_key(account, &copy.id, &copy.nonce, &key.id, key.secret, epoch, &shared.identity)
    });
    keys.filter_map(|key| {
        key.map_err(|err| error!(thread = %copy.id, error = %err, "failed to share the key of an account copy")).ok()
    })
    .collect()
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
