//! Direct work with an app on this computer while the machine is in an account (docs/protocol.md
//! §11.15.2). What this machine writes to the account also goes to the local broker, and the broker
//! hands over what the app asks. The account relay carries the same, so nothing depends on this way.

use serde::Deserialize;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tracing::{error, warn};

use crate::engine::EngineShared;
use crate::local_relay::{InProcessRelayClient, LocalRelayBroker};
use crate::upgrade::RemoteRelayStatus;

/// How much of what the relay has already is kept for an app that opens without a network.
const MAX_SENT_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct AccountDoor {
    open: Mutex<Option<OpenDoor>>,
}

struct OpenDoor {
    tx: mpsc::UnboundedSender<Out>,
    broker: Arc<LocalRelayBroker>,
}

enum Out {
    Envelope(String),
    Grew(String),
}

#[derive(Deserialize)]
struct Kind<'a> {
    #[serde(borrow)]
    t: std::borrow::Cow<'a, str>,
}

fn kind(raw: &str) -> String {
    serde_json::from_str::<Kind>(raw).map(|kind| kind.t.into_owned()).unwrap_or_default()
}

impl AccountDoor {
    pub(crate) fn close(&self) {
        *self.open.lock().unwrap() = None;
    }

    /// `thread` has a new record.
    pub(crate) fn grew(&self, thread: &str) {
        self.send(|| Out::Grew(thread.to_owned()));
    }

    fn send(&self, out: impl FnOnce() -> Out) {
        if let Some(door) = &*self.open.lock().unwrap() {
            let _ = door.tx.send(out());
        }
    }

    /// Whether the app `device` is connected here.
    pub(crate) fn has(&self, device: &str) -> bool {
        self.open.lock().unwrap().as_ref().is_some_and(|door| door.broker.has_app_at_door(device))
    }

    /// Hands a live message to the app `device`, if it is connected here.
    pub(crate) fn send_direct(&self, device: &str, raw: &str) -> bool {
        let open = self.open.lock().unwrap();
        open.as_ref().is_some_and(|door| {
            door.broker.has_app_at_door(device) && door.tx.send(Out::Envelope(raw.to_owned())).is_ok()
        })
    }
}

impl EngineShared {
    /// Lets apps on this computer work with the threads of `account`. `client` is this machine, signed
    /// in to the broker with that account.
    pub(crate) fn open_account_door(&self, broker: &Arc<LocalRelayBroker>, client: mpsc::UnboundedSender<String>) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        *self.account_door.open.lock().unwrap() = Some(OpenDoor { tx, broker: Arc::clone(broker) });
        let broker = Arc::clone(broker);
        tokio::spawn(async move {
            while let Some(out) = rx.recv().await {
                match out {
                    Out::Envelope(raw) => {
                        if client.send(raw).is_err() {
                            return;
                        }
                    }
                    Out::Grew(thread) => broker.thread_grew(&thread),
                }
            }
        });
    }

    pub(crate) fn sealed_records(&self) -> crate::local_relay::ReadRecords {
        let events = Arc::clone(&self.events);
        Arc::new(move |thread, after, limit| {
            events.sealed_after(thread, after, limit).unwrap_or_else(|err| {
                error!(%thread, error = %err, "failed to read sealed records");
                Vec::new()
            })
        })
    }

    pub(crate) fn trim_sealed_records(&self) {
        if let Err(err) = self.events.trim_sent(MAX_SENT_BYTES) {
            warn!(error = %err, "failed to drop old sealed records");
        }
    }

    /// Everything for the account relay passes here, so an app on this computer gets it as well.
    pub(crate) fn share_with_door(
        &self,
        relay: mpsc::UnboundedSender<String>,
        status: tokio::sync::watch::Receiver<RemoteRelayStatus>,
    ) -> mpsc::UnboundedSender<String> {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let door = Arc::clone(&self.account_door);
        tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                let kind = kind(&raw);
                // Records go over when they are written, see `grew`.
                if matches!(kind.as_str(), "frm" | "cmd" | "grant" | "disc" | "ack") {
                    door.send(|| Out::Envelope(raw.clone()));
                }
                // Live text is of no use later.
                let is_connected = matches!(*status.borrow(), RemoteRelayStatus::Connected { .. });
                if !is_connected && matches!(kind.as_str(), "frm" | "disc" | "ack") {
                    continue;
                }
                if relay.send(raw).is_err() {
                    return;
                }
            }
        });
        tx
    }
}

/// The next command or live message of an app on this computer, or news about its connection. Never returns while the
/// door is closed.
pub(crate) async fn next_message(client: &mut Option<InProcessRelayClient>) -> Value {
    while let Some(open) = client {
        match open.recv_json().await {
            Some(Ok(message)) if matches!(message["t"].as_str(), Some("cmd" | "device_direct" | "presence" | "error")) => {
                return message;
            }
            Some(_) => {}
            None => *client = None,
        }
    }
    std::future::pending().await
}
