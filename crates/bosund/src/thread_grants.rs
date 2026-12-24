//! Keys of the threads this machine writes: who gets them (§11.3, §11.5), and a new key once somebody
//! who had one is removed from the account (§11.9).

use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use tracing::{error, info, warn};

use crate::account_store::GrantedKeys;
use crate::crypto::{b64u, random_bytes};
use crate::engine::{EngineSession, EngineShared, ThreadRuntimeState};
use crate::identity_ext::{build_thread_grant, commit_thread_key, key_number, CommittedKey, DeviceList};
use crate::protocol::RecordBody;
use crate::upgrade::DirectRouteTarget;

#[derive(Clone)]
pub(crate) struct ThreadKey {
    pub(crate) id: String,
    pub(crate) secret: [u8; 32],
}

/// All keys of each thread by the epoch they start in. The state of a thread has the current one.
#[derive(Default)]
pub(crate) struct ThreadKeys {
    keys: Mutex<HashMap<String, BTreeMap<u64, ThreadKey>>>,
    loading: Mutex<Loading>,
}

/// While the keys of the account's threads arrive, a thread may already have a newer key than the one
/// that is known, or need a new one. Nothing is written to it before that is clear.
#[derive(Default)]
struct Loading {
    active: bool,
    /// The keys arrived once since the daemon joined the account.
    complete: bool,
    /// Threads opened meanwhile.
    opened: Vec<String>,
}

impl ThreadKeys {
    pub(crate) fn add(&self, thread: &str, from_epoch: u64, id: String, secret: [u8; 32]) {
        self.keys.lock().unwrap().entry(thread.to_owned()).or_default().insert(from_epoch, ThreadKey { id, secret });
    }

    /// The key that records of `epoch` use.
    pub(crate) fn at(&self, thread: &str, epoch: u64) -> Option<ThreadKey> {
        self.keys.lock().unwrap().get(thread)?.range(..=epoch).next_back().map(|(_, key)| key.clone())
    }

    /// A key made for exactly `epoch`: a rotation that was interrupted before its first record.
    fn starting(&self, thread: &str, epoch: u64) -> Option<ThreadKey> {
        self.keys.lock().unwrap().get(thread)?.get(&epoch).cloned()
    }

    pub(crate) fn start_loading(&self) {
        self.loading.lock().unwrap().active = true;
    }

    /// Whether the thread has to wait. `finish_loading` returns it.
    pub(crate) fn defer(&self, thread: &str) -> bool {
        let mut loading = self.loading.lock().unwrap();
        if loading.active {
            loading.opened.push(thread.to_owned());
        }
        loading.active
    }

    pub(crate) fn finish_loading(&self) -> Vec<String> {
        let mut loading = self.loading.lock().unwrap();
        (loading.active, loading.complete) = (false, true);
        std::mem::take(&mut loading.opened)
    }

    pub(crate) fn has_loaded(&self) -> bool {
        self.loading.lock().unwrap().complete
    }

    pub(crate) fn forget_loading(&self) {
        *self.loading.lock().unwrap() = Loading::default();
    }

    pub(crate) fn by_id(&self, thread: &str, state: &ThreadRuntimeState, id: &str) -> Option<[u8; 32]> {
        self.all(thread, state).into_values().find(|key| key.id == id).map(|key| key.secret)
    }

    pub(crate) fn all(&self, thread: &str, state: &ThreadRuntimeState) -> BTreeMap<u64, ThreadKey> {
        let mut keys = self.keys.lock().unwrap().get(thread).cloned().unwrap_or_default();
        if !keys.values().any(|key| key.id == state.key_id) {
            keys.insert(state.epoch, ThreadKey { id: state.key_id.clone(), secret: state.thread_key });
        }
        keys
    }
}

pub(crate) fn next_key_id(id: &str) -> String {
    format!("k{}", key_number(id).unwrap_or(0) + 1)
}

/// The record that opens an epoch for a new key. The history stays where it is.
pub(crate) fn rotation_record(epoch: u64, seq: u64, head: &[u8; 32], items: u64) -> RecordBody {
    opening_record(epoch, seq, head, items, json!({ "carry": true }), json!({ "inline": [] }))
}

/// The record that opens the epoch after `epoch`.
pub(crate) fn opening_record(epoch: u64, seq: u64, head: &[u8; 32], items: u64, state: Value, meta: Value) -> RecordBody {
    RecordBody {
        item: format!("snapshot:{}", epoch + 1),
        kind: "snapshot".to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: json!({
            "fromEpoch": epoch, "upToSeq": seq, "headHash": b64u(head), "items": items,
            "state": state, "meta": meta,
        }),
        native: None,
    }
}

/// Whether a removed device has this key. Older versions did not note who got a key; if a client was
/// ever removed, it may be one of them.
pub(crate) fn is_exposed(granted: &GrantedKeys, scope: &str, key: &str, list: &DeviceList) -> bool {
    let removed = |device: &str| list.get(device).is_some_and(|device| device.revoked_seq.is_some());
    match granted.get(&(scope.to_owned(), key.to_owned())) {
        Some(recipients) => recipients.iter().any(|device| removed(device)),
        None => list.has_removed_client(),
    }
}

impl EngineShared {
    /// Lets exactly the clients of the device list read what this machine writes. `session.list` must
    /// be complete: a grant names the list it was made under.
    pub(crate) fn sync_thread_keys(&self, session: &EngineSession) {
        if session.list.require_active(&self.identity.device, None).is_err() {
            return;
        }
        let granted = match self.events.granted_keys() {
            Ok(granted) => granted,
            Err(err) => return error!(error = %err, "failed to read which devices have thread keys"),
        };
        self.rotate_thread_keys(session, &granted);
        let mut keys: Vec<CommittedKey> = {
            let threads = self.threads.lock().unwrap();
            let own = threads.iter().filter(|(_, state)| state.route == session.route);
            own.flat_map(|(thread, state)| {
                let nonce = state.nonce.clone().unwrap_or_default();
                self.thread_keys.all(thread, state).into_iter().filter_map(move |(from_epoch, key)| {
                    // Fails for threads of an account this machine has left.
                    commit_thread_key(
                        &session.account, thread, &nonce, &key.id, key.secret, from_epoch, &self.identity,
                    )
                    .ok()
                })
            })
            .collect()
        };
        if session.route == DirectRouteTarget::Remote {
            *self.account_list.lock().unwrap() = Some(session.list.clone());
            self.rotate_account_copies(&session.list, &granted);
            keys.extend(self.account_copy_keys());
        }
        self.grant_missing_clients(session.route, &session.list, &keys);
    }

    pub(crate) fn grant_missing_clients(&self, route: DirectRouteTarget, list: &DeviceList, keys: &[CommittedKey]) {
        let granted = match self.events.granted_keys() {
            Ok(granted) => granted,
            Err(err) => return error!(error = %err, "failed to read which devices have thread keys"),
        };
        for key in keys {
            let grants = match build_thread_grant(key, list, &self.identity) {
                Ok(grants) => grants,
                Err(err) => return warn!(error = %err, "thread keys wait for the device list"),
            };
            let has = granted.get(&(key.scope.clone(), key.key.clone()));
            let missing: Vec<_> = grants
                .into_iter()
                .filter(|grant| !has.is_some_and(|has| has.contains(grant["to"].as_str().unwrap_or_default())))
                .collect();
            self.keep_thread_grants(route, &missing);
            for grant in missing {
                self.send_raw_envelope_on(route, grant.to_string());
            }
        }
    }

    fn rotate_thread_keys(&self, session: &EngineSession, granted: &GrantedKeys) {
        // The machine that asked for a subtask made the first key of its thread (§11.4).
        let from_removed_machine: HashSet<(String, String)> = {
            let tasks = self.incoming_target_tasks.lock().unwrap();
            let removed = tasks.values().filter(|task| {
                session.list.get(&task.source).is_some_and(|device| device.revoked_seq.is_some())
            });
            removed.map(|task| (task.child_key.thread.clone(), task.child_key.key_id.clone())).collect()
        };
        let mut threads = self.threads.lock().unwrap();
        for (thread, state) in threads.iter_mut() {
            let next_epoch = state.epoch + 1;
            let started = self.thread_keys.starting(thread, next_epoch);
            let exposed = is_exposed(granted, thread, &state.key_id, &session.list)
                || from_removed_machine.contains(&(thread.clone(), state.key_id.clone()));
            if state.route != session.route
                || state.seq == 0
                || (started.is_none() && !exposed)
            {
                continue;
            }
            let Some(nonce) = state.nonce.clone() else {
                continue;
            };
            let key = started
                .unwrap_or_else(|| ThreadKey { id: next_key_id(&state.key_id), secret: random_bytes::<32>() });
            let Ok(committed) = commit_thread_key(
                &session.account, thread, &nonce, &key.id, key.secret, next_epoch, &self.identity,
            ) else {
                continue;
            };
            // The key is saved before anything is written with it.
            self.grant_missing_clients(session.route, &session.list, &[committed]);
            match self.start_epoch(thread, state, key) {
                Ok(()) => info!(%thread, epoch = next_epoch, "rotated the key of a thread after a device was removed"),
                Err(err) => error!(%thread, error = %err, "failed to rotate the key of a thread"),
            }
        }
    }

    pub(crate) fn start_epoch(&self, thread: &str, state: &mut ThreadRuntimeState, key: ThreadKey) -> Result<(), String> {
        let items = self.events.item_count(thread).unwrap_or(0);
        let opener = rotation_record(state.epoch, state.seq, &state.last_hash, items);
        let before = state.clone();
        for (from_epoch, key) in self.thread_keys.all(thread, state) {
            self.thread_keys.add(thread, from_epoch, key.id, key.secret);
        }
        (state.epoch, state.seq) = (state.epoch + 1, 0);
        self.thread_keys.add(thread, state.epoch, key.id.clone(), key.secret);
        (state.key_id, state.thread_key) = (key.id, key.secret);
        self.emit_thread_record_locked(thread, state, &opener).map(|_| ()).inspect_err(|_| *state = before)
    }
}
