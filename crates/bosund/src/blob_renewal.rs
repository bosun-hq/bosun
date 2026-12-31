//! The account server drops files nobody asked for in 90 days. A machine that still shows an artifact
//! renews its file well before that.

use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tracing::error;

use crate::account_copies::file_reference;
use crate::engine::{gen_id, EngineShared};
use crate::upgrade::{DirectRouteTarget, RemoteRelayStatus};

const RENEW_AFTER: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// The most files the server takes in one message.
const BATCH: usize = 256;

#[derive(Default)]
pub(crate) struct BlobRenewal {
    connected: Notify,
    renewed: Mutex<HashMap<String, Instant>>,
    /// Threads by the message that asked for them.
    asked: Mutex<HashMap<String, String>>,
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        while let Some(strong) = shared.upgrade() {
            let renewal = Arc::clone(&strong.blob_renewal);
            let _ = tokio::task::spawn_blocking(move || strong.renew_blobs()).await;
            tokio::select! {
                _ = renewal.connected.notified() => {}
                _ = tokio::time::sleep(CHECK_EVERY) => {}
            }
        }
    });
}

impl EngineShared {
    pub(crate) fn blobs_connected(&self) {
        self.blob_renewal.asked.lock().unwrap().clear();
        self.blob_renewal.connected.notify_one();
    }

    pub(crate) fn on_blobs_renewed(&self, message: &str) {
        let asked = self.blob_renewal.asked.lock().unwrap().remove(message);
        if let Some(thread) = asked {
            self.blob_renewal.renewed.lock().unwrap().insert(thread, Instant::now());
        }
    }

    /// Earlier versions dropped the artifacts of a copy instead of sending them. The storage takes a file
    /// that it has without another upload.
    fn send_artifacts_again(&self, thread: &str) {
        match self.events.artifact_files(thread) {
            Ok(files) => {
                let files: Vec<String> = files.iter().map(|file| file_reference(file).to_string()).collect();
                self.queue_blobs(thread, &files);
            }
            Err(err) => error!(%thread, error = %err, "failed to read the files of artifacts"),
        }
    }

    fn renew_blobs(&self) {
        let scoped = match self.remote_relay.lock().unwrap().as_ref().map(|relay| relay.status_rx().borrow().clone()) {
            Some(RemoteRelayStatus::Connected { welcome, .. }) => welcome.thread_delete,
            _ => return,
        };
        let threads: Vec<String> = self.threads.lock().unwrap().iter()
            .filter(|(_, state)| state.route == DirectRouteTarget::Remote).map(|(id, _)| id.clone()).collect();
        let copies = self.account_copy_ids();
        for thread in threads.into_iter().chain(copies.iter().cloned()) {
            if self.blob_renewal.renewed.lock().unwrap().get(&thread).is_some_and(|at| at.elapsed() < RENEW_AFTER) {
                continue;
            }
            let blobs = match self.events.artifact_blobs(&thread) {
                Ok(blobs) => blobs,
                Err(err) => {
                    error!(%thread, error = %err, "failed to read the files of artifacts");
                    continue;
                }
            };
            if copies.contains(&thread) {
                self.send_artifacts_again(&thread);
            }
            for blobs in blobs.chunks(BATCH) {
                // Files from before the server knew threads are found without one.
                for scope in [None, Some(&thread)].into_iter().take(1 + usize::from(scoped)) {
                    let id = gen_id("touch");
                    let mut message = json!({ "v": 0, "t": "blob_touch", "id": id, "blobs": blobs });
                    if let Some(thread) = scope {
                        message["thread"] = json!(thread);
                    }
                    self.blob_renewal.asked.lock().unwrap().insert(id, thread.clone());
                    self.send_raw_envelope_on(DirectRouteTarget::Remote, message.to_string());
                }
            }
        }
    }
}
