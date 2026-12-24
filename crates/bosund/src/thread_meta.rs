//! Reads whether a thread is archived. Clients say so in signed metadata at the relay (protocol §6), not in the
//! thread's records, so the daemon asks for it when an agent wants to publish.

use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::mpsc;

use crate::crypto::{
    b64u, canonical_bytes, ed25519_verify, from_b64u, from_b64u_fixed, random_bytes, signing_digest_jcs,
    xchacha20poly1305_open, DeviceRole,
};
use crate::engine::EngineShared;
use crate::identity_ext::{empty_meta_cursor, parse_meta_envelope, parse_meta_stream_cursor, MetaEnvelope};
use crate::protocol::FrameHeader;
use crate::upgrade::DirectRouteTarget;

const LIMIT: Duration = Duration::from_secs(3);
const MAX_CLOCK_AHEAD_MS: i64 = 5 * 60_000;

/// The one read that is under way, by thread.
#[derive(Default)]
pub(crate) struct MetaReads {
    turn: tokio::sync::Mutex<()>,
    reader: Mutex<Option<(String, mpsc::UnboundedSender<Value>)>>,
}

#[derive(Deserialize)]
struct Update {
    field: String,
    value: Value,
    hlc: Clock,
}

#[derive(Deserialize, PartialEq, Eq, PartialOrd, Ord)]
struct Clock {
    wall: i64,
    n: u64,
    dev: String,
}

impl MetaReads {
    pub(crate) fn receive(&self, message: &Value) {
        let reader = self.reader.lock().unwrap();
        if let Some((_, reader)) = reader.as_ref().filter(|(thread, _)| message["thread"] == **thread) {
            let _ = reader.send(message.clone());
        }
    }
}

impl EngineShared {
    /// False when the relay cannot be asked in time: an agent's work does not wait for it.
    pub(crate) async fn thread_is_archived(&self, thread: &str) -> bool {
        let (route, header) = {
            let threads = self.threads.lock().unwrap();
            let Some(state) = threads.get(thread) else { return false };
            (state.route, state.last_header.as_ref().is_some_and(|header| header.data["archived"] == true))
        };
        if header {
            return true;
        }
        let _turn = self.meta_reads.turn.lock().await;
        let (sender, messages) = mpsc::unbounded_channel();
        *self.meta_reads.reader.lock().unwrap() = Some((thread.to_owned(), sender));
        let metas = tokio::time::timeout(LIMIT, self.read_metas(thread, route, messages)).await.ok().flatten();
        *self.meta_reads.reader.lock().unwrap() = None;
        let latest = metas
            .unwrap_or_default()
            .iter()
            .filter_map(|envelope| self.open_meta(thread, envelope))
            .filter(|update| update.field == "archived" && update.value.is_boolean())
            .max_by(|a, b| a.hlc.cmp(&b.hlc));
        latest.is_some_and(|update| update.value == true)
    }

    async fn read_metas(
        &self,
        thread: &str,
        route: DirectRouteTarget,
        mut messages: mpsc::UnboundedReceiver<Value>,
    ) -> Option<Vec<MetaEnvelope>> {
        let (epoch, after) = if route == DirectRouteTarget::Remote {
            self.events.uplink_cursor(thread).ok()??
        } else {
            let head = self.events.head(thread).ok()??;
            (head.epoch, head.seq)
        };
        let id = b64u(&random_bytes::<16>());
        let start = empty_meta_cursor();
        let send = |message: Value| self.send_raw_envelope_on(route, message.to_string());
        send(json!({
            "v": 0, "t": "sub", "thread": thread, "epoch": epoch, "after": after,
            "metaResume": { "id": id, "after": start },
        }));
        let mut metas = Vec::new();
        loop {
            let message = messages.recv().await?;
            match message["t"].as_str() {
                Some("meta") => metas.extend(parse_meta_envelope(&message)),
                Some("meta_page_end") if message["id"] == id => {
                    let next = parse_meta_stream_cursor(&message["next"]).ok()?;
                    if next.seq >= parse_meta_stream_cursor(&message["head"]).ok()?.seq {
                        // Without the last acknowledgment the relay does not start to send the thread itself.
                        return Some(metas);
                    }
                    send(json!({ "v": 0, "t": "meta_page_ack", "thread": thread, "id": id, "next": next }));
                }
                Some("meta_reset_required" | "error") => return None,
                _ => {}
            }
        }
    }

    /// The update, when a client that is still in the account wrote it with a key of the thread.
    fn open_meta(&self, thread: &str, meta: &MetaEnvelope) -> Option<Update> {
        if meta.thread != thread {
            return None;
        }
        let author = |list: &crate::identity_ext::DeviceList| {
            list.require_active(&meta.author, Some(DeviceRole::Client)).ok().map(|device| device.sign)
        };
        let account = self.account_list.lock().unwrap().as_ref().and_then(author);
        let sign = account.or_else(|| author(&self.terminal_device_list.lock().unwrap()))?;
        let header = FrameHeader {
            v: meta.v,
            t: meta.t.clone(),
            thread: meta.thread.clone(),
            author: meta.author.clone(),
            key: meta.key.clone(),
            nonce: meta.nonce.clone(),
        };
        let header = canonical_bytes(&header).ok()?;
        let ct = from_b64u(&meta.ct).ok()?;
        let digest = signing_digest_jcs(&header, Some(&ct));
        if !ed25519_verify(&sign, &digest, &from_b64u_fixed::<64>(&meta.sig).ok()?) {
            return None;
        }
        let threads = self.threads.lock().unwrap();
        let key = self.thread_keys.by_id(thread, threads.get(thread)?, &meta.key)?;
        let plain = xchacha20poly1305_open(&key, &from_b64u_fixed::<24>(&meta.nonce).ok()?, &ct, &header).ok()?;
        let update: Update = serde_json::from_slice(&plain).ok()?;
        let in_time = update.hlc.wall <= Utc::now().timestamp_millis() + MAX_CLOCK_AHEAD_MS;
        (update.hlc.dev == meta.author && in_time).then_some(update)
    }
}
