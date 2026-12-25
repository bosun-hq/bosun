//! Conversations of an account that this machine has left.
//!
//! A thread id commits to the account it was made in, so the local account cannot take such a thread
//! over. It gets a copy: a thread of its own with the same records, which can be read and gone on with
//! here. The thread of the account stays as it was. When the machine is back in that account, each of
//! the two gets what was written to the other in the meantime. No other account ever gets either of
//! them: while the machine is in an account, the copies are not loaded, and `account_copies` never sees
//! them.
//!
//! Id and key of a copy follow from the machine's own key, so an interrupted run goes on where it was.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tracing::{error, info, warn};

use crate::account_copies::{derived, replace_ids};
use crate::crypto::{b64u, genesis_hash, from_b64u_fixed, thread_id_of};
use crate::engine::{self, EngineShared};
use crate::identity_ext::{build_thread_grant, commit_thread_key, DeviceList};
use crate::local_relay::LocalRelayBroker;
use crate::protocol::RecordBody;
use crate::store::{StoredRecord, ThreadRow};
use crate::thread_grants::ThreadKey;
use crate::upgrade::DirectRouteTarget;

const KEY: &str = "k1";
const PAGE: usize = 64;
/// How long a turn has to end after it was stopped.
const STOP_LIMIT: Duration = Duration::from_secs(5);
/// How often a copy that still works is looked at again.
const BUSY_WAIT: Duration = Duration::from_secs(1);

/// A copy and its original, each with the last record that the other one has too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Kept {
    pub(crate) thread: String,
    pub(crate) origin: String,
    pub(crate) thread_at: (u64, u64),
    pub(crate) origin_at: (u64, u64),
}

#[derive(Default)]
pub(crate) struct KeptThreads {
    /// Originals by copy.
    origins: Mutex<HashMap<String, String>>,
    working: tokio::sync::Mutex<()>,
    /// How often each thread was loaded since the start.
    loads: Mutex<HashMap<String, u64>>,
}

/// What tells two records of one conversation apart, whatever the threads are called.
fn mark(body: &RecordBody) -> (String, String, String, i64) {
    (body.item.clone(), body.kind.clone(), body.status.clone(), body.ts)
}

fn parsed(record: &StoredRecord) -> Result<RecordBody, String> {
    serde_json::from_str(&record.payload_json).map_err(|err| err.to_string())
}

impl EngineShared {
    pub(crate) fn load_kept_threads(&self) {
        match self.events.kept_threads() {
            Ok(kept) => {
                let origins = kept.into_iter().map(|kept| (kept.thread, kept.origin)).collect();
                *self.kept.origins.lock().unwrap() = origins;
            }
            Err(err) => error!(error = %err, "failed to read the conversations of earlier accounts"),
        }
    }

    /// The first frame number of a thread that is loaded now. Readers drop a number they have seen since
    /// the daemon started, and a thread can be put away and loaded again.
    pub(crate) fn first_frame(&self, thread: &str) -> u64 {
        let mut loads = self.kept.loads.lock().unwrap();
        let load = loads.entry(thread.to_owned()).or_default();
        *load += 1;
        *load << 32
    }

    pub(crate) fn is_kept_thread(&self, thread: &str) -> bool {
        self.kept.origins.lock().unwrap().contains_key(thread)
    }

    /// Id, account and nonce of the local copy of a thread.
    pub(crate) fn kept_copy_of(&self, origin: &str) -> Option<(String, String, String)> {
        let account = self.local_list()?.account().to_owned();
        let (nonce, _) = self.kept_secrets(&account, origin);
        let id = thread_id_of(&account, &self.identity.device, &nonce).ok()?;
        self.is_kept_thread(&id).then_some((id, account, nonce))
    }

    /// The thread whose folder this one works in: a copy goes on where its original was.
    pub(crate) fn folder_owner(&self, thread: &str) -> String {
        let origins = self.kept.origins.lock().unwrap();
        let mut owner = thread;
        while let Some(origin) = origins.get(owner) {
            owner = origin;
        }
        owner.to_owned()
    }

    pub(crate) fn in_account(&self) -> bool {
        self.remote_relay_url.lock().unwrap().is_some()
            || self.local_broker.lock().unwrap().as_ref().is_some_and(|broker| broker.attached_account().is_some())
    }

    /// The local account is replaced by a new one, whose threads are made from the old ones.
    pub(crate) async fn leave_local_account(&self) {
        // Whoever works for the old account sees that it changed.
        let _working = self.kept.working.lock().await;
        self.stop_threads(DirectRouteTarget::Local).await;
        self.threads.lock().unwrap().retain(|_, state| state.route != DirectRouteTarget::Local);
    }

    /// Ends the turns of an account's threads. What waits in their queues is held, or it would start.
    async fn stop_threads(&self, route: DirectRouteTarget) {
        let threads: Vec<String> = {
            let threads = self.threads.lock().unwrap();
            threads.iter().filter(|(_, st)| st.route == route).map(|(id, _)| id.clone()).collect()
        };
        for thread in &threads {
            if let Ok((_, waiting)) = self.queue_store.list_pending(thread) {
                for item in waiting.into_iter().filter(|item| !item.held) {
                    let _ = self.queue_store.set_held(thread, &item.id, true);
                }
            }
            let _ = self.interactions.cancel_thread(thread, "signed_out");
            self.end_secret_session(thread, "signed_out");
            if let Some((adapter, _)) = self.supervisor.get_adapter(thread).await {
                let _ = adapter.interrupt().await;
                let _ = adapter.shutdown().await;
            }
        }
        let is_busy = || {
            let live = self.threads.lock().unwrap();
            threads.iter().any(|id| live.get(id).is_some_and(|state| state.active_run.is_some()))
        };
        let deadline = tokio::time::Instant::now() + STOP_LIMIT;
        while is_busy() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        for thread in &threads {
            self.reconcile_orphaned_thread_items(thread, "signed_out", true);
        }
    }

    fn kept_state(&self, account: &str, row: &ThreadRow, kept: &str) -> Option<engine::ThreadRuntimeState> {
        let (nonce, secret) = self.kept_secrets(account, &row.thread_id);
        let head = self.events.head(kept).ok()?.map_or((0, 0, genesis_hash()), |head| {
            (head.epoch, head.seq, from_b64u_fixed::<32>(&head.record_hash).unwrap_or_default())
        });
        let key = ThreadKey { id: KEY.to_owned(), secret };
        let runtime = self.events.get_thread(kept).ok()?.map_or(row.runtime, |kept| kept.runtime);
        Some(engine::read_thread_state(self, kept, runtime, Some(nonce), key, head, DirectRouteTarget::Local).0)
    }

    fn kept_secrets(&self, account: &str, origin: &str) -> (String, [u8; 32]) {
        let info = format!("{account}:{origin}");
        let nonce = b64u(&derived(self, b"bosun/kept-thread-id/v0", &info)[..16]);
        (nonce, derived(self, b"bosun/kept-thread-key/v0", &info))
    }

    /// Opens the local copy of a thread, with the key for this machine's clients.
    fn open_kept(&self, broker: &LocalRelayBroker, list: &DeviceList, row: &ThreadRow) -> Result<Option<String>, String> {
        let origin = row.thread_id.as_str();
        let (nonce, secret) = self.kept_secrets(list.account(), origin);
        let id = thread_id_of(list.account(), &self.identity.device, &nonce).map_err(|err| err.to_string())?;
        if self.events.is_retired(&id).map_err(|err| err.to_string())? {
            return Ok(None);
        }
        let committed = commit_thread_key(list.account(), &id, &nonce, KEY, secret, 0, &self.identity)
            .map_err(|err| err.to_string())?;
        let grants = build_thread_grant(&committed, list, &self.identity).map_err(|err| err.to_string())?;
        self.keep_thread_grants(DirectRouteTarget::Local, &grants);
        // The local relay has the key before there is a record, so a start always finds both.
        broker.commit_own_grants(&grants).map_err(|err| err.to_string())?;
        self.events.put_kept_thread(&id, origin).map_err(|err| err.to_string())?;
        self.kept.origins.lock().unwrap().insert(id.clone(), origin.to_owned());
        self.thread_keys.add(&id, 0, KEY.to_owned(), secret);
        if !self.threads.lock().unwrap().contains_key(&id) {
            let state = self.kept_state(list.account(), row, &id).ok_or("the event store is unavailable")?;
            self.threads.lock().unwrap().insert(id.clone(), state);
        }
        Ok(Some(id))
    }

    /// Gives `to` the records of `from` that it lacks. Both have `at` in common. Returns whether there
    /// were any.
    fn carry(&self, from: &str, to: &str, at: ((u64, u64), (u64, u64)), names: &HashMap<String, String>) -> Result<bool, String> {
        let text = |err: crate::store::StoreError| err.to_string();
        let (mut from_at, to_at) = at;
        let mut news = self.events.records_after(from, from_at, PAGE).map_err(text)?;
        if news.is_empty() {
            return Ok(false);
        }
        let mut there = HashSet::new();
        let mut position = to_at;
        loop {
            let page = self.events.records_after(to, position, PAGE).map_err(text)?;
            let Some(last) = page.last() else { break };
            position = (last.epoch, last.seq);
            for record in &page {
                there.insert(mark(&parsed(record)?));
            }
        }
        // Only what `to` has on its own is left in the end.
        let mut own = there.clone();
        let mut carried = false;
        while let Some(last) = news.last() {
            from_at = (last.epoch, last.seq);
            // The lock is given back between pages, so other threads can write.
            let mut threads = self.threads.lock().unwrap();
            let state = threads.get_mut(to).ok_or("the thread is not loaded")?;
            for record in &news {
                let mut body = parsed(record)?;
                let mark = mark(&body);
                own.remove(&mark);
                if body.kind == "snapshot" || there.contains(&mark) {
                    continue;
                }
                match body.kind.as_str() {
                    // These name a folder of this machine after the thread it was made for.
                    "workspace" | "workspace_attachment" => {}
                    kind => {
                        replace_ids(&mut body.data, &|id| names.get(id));
                        // A machine that signed out for good comes back as another device.
                        if kind == "thread" && body.data["machine"].is_string() {
                            body.data["machine"] = Value::String(self.identity.device.clone());
                        }
                    }
                }
                self.append_thread_record(to, state, &body)?;
                carried = true;
            }
            drop(threads);
            news = self.events.records_after(from, from_at, PAGE).map_err(text)?;
        }
        own.retain(|(_, kind, _, _)| kind != "snapshot");
        if own.is_empty() {
            let head = self.events.head(to).map_err(text)?.map_or((0, 0), |head| (head.epoch, head.seq));
            self.events.move_kept_thread((from, from_at), (to, head)).map_err(text)?;
        }
        Ok(carried)
    }

    /// Reads the thread's settings again after records were carried into it.
    async fn refresh_carried(&self, from: &str, to: &str) {
        if let Err(err) = self.events.take_native_session(from, to) {
            error!(thread = to, error = %err, "failed to carry the session of a thread");
        }
        if let Some((adapter, _)) = self.supervisor.get_adapter(to).await {
            let _ = adapter.shutdown().await;
        }
        let mut threads = self.threads.lock().unwrap();
        if let Some(state) = threads.get_mut(to).filter(|state| state.active_run.is_none()) {
            let key = ThreadKey { id: state.key_id.clone(), secret: state.thread_key };
            let runtime = self.events.get_thread(to).ok().flatten().map_or(state.runtime, |row| row.runtime);
            let head = (state.epoch, state.seq, state.last_hash);
            let frames = state.frame_counter;
            *state = engine::read_thread_state(self, to, runtime, state.nonce.clone(), key, head, state.route).0;
            state.frame_counter = frames;
        }
    }

    /// Threads this machine has records of and that belong to an account it is not in.
    fn threads_left(&self) -> Result<(Vec<ThreadRow>, Vec<Kept>), String> {
        let text = |err: crate::store::StoreError| err.to_string();
        let kept = self.events.kept_threads().map_err(text)?;
        let local: HashSet<String> = {
            let threads = self.threads.lock().unwrap();
            threads.iter().filter(|(_, st)| st.route == DirectRouteTarget::Local).map(|(id, _)| id.clone()).collect()
        };
        let has_news = |thread: &str, at| self.events.records_after(thread, at, 1).is_ok_and(|news| !news.is_empty());
        // Copies of an earlier local account. Their originals get a new copy, which also takes what was
        // only in the old one.
        let copies: HashSet<String> = kept.iter().map(|kept| kept.thread.clone()).collect();
        let old = kept.into_iter().filter(|kept| !local.contains(&kept.thread) && has_news(&kept.thread, kept.thread_at));
        let old: Vec<Kept> = old.collect();
        let mut left = Vec::new();
        for row in self.events.list_threads().map_err(text)? {
            let id = &row.thread_id;
            if local.contains(id)
                || copies.contains(id)
                || self.events.is_retired(id).map_err(text)?
                || !self.allows_thread_commands(id)
                || !has_news(id, (0, 0))
            {
                continue;
            }
            left.push(row);
        }
        Ok((left, old))
    }

    /// Makes the conversations of the account this machine left readable in local use.
    async fn keep_left_threads(self: &Arc<Self>, broker: &LocalRelayBroker) -> Result<(), String> {
        self.stop_threads(DirectRouteTarget::Remote).await;
        let Some(list) = self.local_list().filter(|list| list.head().is_some()) else {
            return Ok(());
        };
        // A new local account is worked for when this machine has signed in with it.
        if !self.works_locally_for(broker, list.account()) {
            return Ok(());
        }
        let (left, old) = self.threads_left()?;
        if left.is_empty() {
            return Ok(());
        }
        let mut opened = Vec::new();
        let mut names = HashMap::new();
        for row in left {
            match self.open_kept(broker, &list, &row) {
                Ok(Some(kept)) => {
                    names.insert(row.thread_id.clone(), kept.clone());
                    opened.push((row.thread_id, kept));
                }
                Ok(None) => {}
                Err(err) => error!(thread = %row.thread_id, error = %err, "failed to keep a conversation"),
            }
        }
        let names = Arc::new(names);
        let mut count = 0;
        for (origin, kept) in opened {
            if !self.works_locally_for(broker, list.account()) {
                return Ok(());
            }
            let Ok(Some(link)) = self.events.kept_thread(&kept) else {
                continue;
            };
            let (shared, names, from, to) = (Arc::clone(self), Arc::clone(&names), origin.clone(), kept.clone());
            let earlier: Vec<Kept> = old.iter().filter(|kept| kept.origin == origin).cloned().collect();
            let carried = tokio::task::spawn_blocking(move || {
                let mut carried = shared.carry(&from, &to, (link.origin_at, link.thread_at), &names)?;
                for copy in earlier {
                    carried |= shared.carry(&copy.thread, &to, ((0, 0), (0, 0)), &names)?;
                    shared.events.forget_kept_news(&copy.thread).map_err(|err| err.to_string())?;
                }
                Ok::<_, String>(carried)
            });
            match carried.await.map_err(|err| err.to_string())? {
                Ok(false) => {}
                Ok(true) => {
                    count += 1;
                    self.refresh_carried(&origin, &kept).await;
                    self.reconcile_orphaned_thread_items(&kept, "signed_out", true);
                    self.wait_for_local_relay(broker, list.account(), &kept).await;
                }
                Err(err) => {
                    error!(thread = %origin, error = %err, "failed to keep a conversation");
                    continue;
                }
            }
            // The account's thread is only in the store from here on, until the machine is back.
            let mut threads = self.threads.lock().unwrap();
            if threads.get(&origin).is_some_and(|state| state.active_run.is_none()) {
                threads.remove(&origin);
            }
        }
        if count > 0 {
            info!(count, "kept the conversations of an account on this machine");
        }
        self.discovery_notify.notify_one();
        Ok(())
    }

    fn works_locally_for(&self, broker: &LocalRelayBroker, account: &str) -> bool {
        !self.in_account()
            && broker.active_account().as_deref() == Some(account)
            && self.session_account.lock().unwrap().as_deref() == Some(account)
    }

    /// Records go through memory to the local relay, and a long history must not pile up there.
    async fn wait_for_local_relay(&self, broker: &LocalRelayBroker, account: &str, thread: &str) {
        for _ in 0..2_000 {
            // The app may start the local account anew meanwhile. The old one takes nothing more.
            if !self.works_locally_for(broker, account) {
                return;
            }
            let there = broker.thread_head_info(account, thread).map(|(epoch, seq, ..)| (epoch, seq));
            let here = self.threads.lock().unwrap().get(thread).map(|state| (state.epoch, state.seq));
            if there >= here {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        warn!(thread, "the local relay is slow to take a conversation");
    }

    /// The machine is in an account: what was added to its conversations in local use goes to it, and
    /// the local copies are put away.
    async fn put_kept_threads_away(self: &Arc<Self>) -> Result<(), String> {
        let text = |err: crate::store::StoreError| err.to_string();
        let kept = self.events.kept_threads().map_err(text)?;
        let names: HashMap<String, String> =
            kept.iter().map(|kept| (kept.thread.clone(), kept.origin.clone())).collect();
        let names = Arc::new(names);
        let mut waiting: Vec<String> = kept.into_iter().map(|kept| kept.thread).collect();
        while !waiting.is_empty() && self.in_account() {
            let mut busy = Vec::new();
            for thread in waiting {
                let state = |id: &str| self.threads.lock().unwrap().get(id).map(|st| (st.route, st.active_run.is_some()));
                if state(&thread).is_some_and(|(_, runs)| runs) {
                    busy.push(thread);
                    continue;
                }
                let Some(link) = self.events.kept_thread(&thread).map_err(text)? else {
                    continue;
                };
                match state(&link.origin) {
                    Some((DirectRouteTarget::Remote, true)) => {
                        busy.push(thread);
                        continue;
                    }
                    Some((DirectRouteTarget::Remote, false)) => {
                        let (shared, names, link) = (Arc::clone(self), Arc::clone(&names), link.clone());
                        let carried = tokio::task::spawn_blocking(move || {
                            shared.carry(&link.thread, &link.origin, (link.thread_at, link.origin_at), &names)
                        });
                        match carried.await.map_err(|err| err.to_string())? {
                            Ok(true) => self.refresh_carried(&thread, &names_of(&self.kept, &thread)).await,
                            Ok(false) => {}
                            Err(err) => error!(%thread, error = %err, "failed to bring a conversation back"),
                        }
                    }
                    // It belongs to an account other than this one.
                    _ => {}
                }
                self.threads.lock().unwrap().remove(&thread);
            }
            waiting = busy;
            if !waiting.is_empty() {
                tokio::time::sleep(BUSY_WAIT).await;
            }
        }
        Ok(())
    }

    /// Brings the conversations in line with the account this machine is in, or with none.
    pub(crate) fn settle_kept_threads(self: &Arc<Self>) {
        let shared = Arc::clone(self);
        tokio::spawn(async move {
            let _working = shared.kept.working.lock().await;
            let Some(broker) = shared.local_broker.lock().unwrap().clone() else {
                return;
            };
            let settled = if shared.in_account() {
                shared.put_kept_threads_away().await
            } else {
                shared.keep_left_threads(&broker).await
            };
            if let Err(err) = settled {
                error!(error = %err, "failed to go through the conversations of an account");
            }
        });
    }
}

fn names_of(kept: &KeptThreads, thread: &str) -> String {
    kept.origins.lock().unwrap().get(thread).cloned().unwrap_or_default()
}
