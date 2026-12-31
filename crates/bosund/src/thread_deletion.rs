//! Deleting threads (§5.2.4). The deletion is saved before anything is removed, and the thread is
//! erased once its relay has confirmed. Until then the relay is told again in every session.

use serde_json::Value;
use tracing::{error, warn};

use crate::account_store::Deletion;
use crate::engine::EngineShared;
use crate::identity_ext::{sign_thread_deleted, DeviceList, ThreadDeletionHead};
use crate::upgrade::{DirectRouteTarget, RemoteRelayStatus};

impl EngineShared {
    /// `thread` and the threads of its subtasks on this machine, or `busy` while one of those has a turn.
    pub(crate) fn threads_to_delete(&self, thread: &str) -> Result<Vec<String>, &'static str> {
        let threads = self.threads.lock().unwrap();
        if threads.get(thread).is_some_and(|state| state.active_run.is_some()) {
            return Err("busy");
        }
        let mut plan = vec![thread.to_owned()];
        let mut next = 0;
        while next < plan.len() {
            let parent = plan[next].clone();
            next += 1;
            for (id, state) in threads.iter() {
                if state.parent_thread.as_deref() != Some(&parent) || plan.contains(id) {
                    continue;
                }
                if state.active_run.is_some() {
                    return Err("busy");
                }
                plan.push(id.clone());
            }
        }
        Ok(plan)
    }

    /// Whether the account relay can delete threads. One that cannot would keep showing it.
    pub(crate) fn account_deletes_threads(&self) -> bool {
        let relay = self.remote_relay.lock().unwrap();
        relay.as_ref().is_none_or(|relay| {
            !matches!(&*relay.status_rx().borrow(),
                RemoteRelayStatus::Connected { welcome, .. } if !welcome.thread_delete)
        })
    }

    /// Saves that threads and their copies in the account are gone and stops working on them. The caller
    /// has stopped their runtimes. Returns what `continue_deletion` still has to tell the relays.
    pub(crate) fn retire_threads(&self, threads: &[String]) -> Result<Vec<String>, &'static str> {
        let mut deletions = Vec::new();
        for thread in threads {
            let live = self.threads.lock().unwrap();
            let state = live.get(thread).ok_or("unknown_thread")?;
            let account = match state.route {
                DirectRouteTarget::Remote => self.session_account.lock().unwrap().clone(),
                DirectRouteTarget::Local => self.local_list().map(|list| list.account().to_owned()),
            };
            deletions.push(Deletion {
                thread: thread.clone(),
                account: account.unwrap_or_default(),
                route: state.route,
                nonce: state.nonce.clone().unwrap_or_default(),
                marker: None,
            });
            drop(live);
            if let Some((copy, account, nonce)) = self.account_copy_nonce(thread) {
                deletions.push(Deletion { thread: copy, account, route: DirectRouteTarget::Remote, nonce, marker: None });
            }
            if let Some((kept, account, nonce)) = self.kept_copy_of(thread) {
                deletions.push(Deletion { thread: kept, account, route: DirectRouteTarget::Local, nonce, marker: None });
            }
        }
        // All or none: after a restart the rest of the work follows from these entries.
        self.events.put_deletions(&deletions).map_err(|err| {
            error!(error = %err, "failed to save thread deletions");
            "unavailable"
        })?;
        for thread in threads {
            self.threads.lock().unwrap().remove(thread);
            self.remove_account_copy(thread);
        }
        Ok(deletions.into_iter().map(|deletion| deletion.thread).collect())
    }

    /// Tells the relays of `route` about deletions they have not confirmed.
    pub(crate) fn continue_deletions(&self, route: DirectRouteTarget) {
        match self.events.deletions() {
            Ok(deletions) => {
                for deletion in deletions.into_iter().filter(|deletion| deletion.route == route) {
                    self.continue_deletion(&deletion.thread);
                }
            }
            Err(err) => error!(error = %err, "failed to read thread deletions"),
        }
    }

    pub(crate) fn continue_deletion(&self, thread: &str) {
        let Ok(Some(deletion)) = self.events.deletion(thread) else {
            return;
        };
        if let Some(marker) = deletion.marker {
            return self.send_raw_envelope_on(deletion.route, marker);
        }
        let list = match deletion.route {
            DirectRouteTarget::Remote => self.account_list.lock().unwrap().clone(),
            DirectRouteTarget::Local => self.local_list(),
        };
        let Some(list) = list.filter(|list| list.account() == deletion.account) else {
            return;
        };
        // The marker names the last record the relay has. Records still on their way go first.
        if deletion.route == DirectRouteTarget::Remote && self.events.has_unsent_records(thread).unwrap_or(true) {
            return;
        }
        let head = match self.events.head(thread) {
            Ok(Some(head)) => ThreadDeletionHead { epoch: head.epoch, seq: head.seq, hash: head.record_hash },
            Ok(None) => return self.erase_deleted(thread),
            Err(err) => return error!(%thread, error = %err, "failed to read a deleted thread"),
        };
        match sign_thread_deleted(&list, &self.identity, thread, &deletion.nonce, head) {
            Ok(marker) => {
                let marker = marker.to_string();
                if let Err(err) = self.events.save_deletion_marker(thread, &marker) {
                    return error!(%thread, error = %err, "failed to save a deletion marker");
                }
                self.send_raw_envelope_on(deletion.route, marker);
            }
            Err(err) => warn!(%thread, error = %err, "failed to sign a thread deletion"),
        }
    }

    /// The relay's answer to a deletion marker.
    pub(crate) fn on_deletion_answer(&self, msg: &Value) {
        let Some(thread) = msg["thread"].as_str() else {
            return;
        };
        if msg["t"] == "thread_delete_state" || msg["code"] == "thread_deleted" {
            if let Ok(Some(_)) = self.events.deletion(thread) {
                self.erase_deleted(thread);
            }
        }
    }

    fn erase_deleted(&self, thread: &str) {
        if let Err(err) = self.events.erase_thread(thread) {
            error!(%thread, error = %err, "failed to erase a deleted thread");
        }
        self.run_progress.forget(thread);
        self.limits.forget(thread);
        self.artifacts.delete_thread(thread);
        self.websites_changed.notify_one();
        self.s3_deletes_changed.notify_one();
        self.push_changed();
    }

    pub(crate) fn local_list(&self) -> Option<DeviceList> {
        let broker = self.local_broker.lock().unwrap().clone()?;
        broker.device_list(&broker.active_account()?)
    }
}
