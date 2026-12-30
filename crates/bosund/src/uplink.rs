//! Durable uplink of thread records to the account relay.
//!
//! The local log is written first and never waits for the network. Each record of an account-synced
//! thread is stored together with its sealed envelope (`EventStore`'s outbox), and stays there until
//! the relay confirms it. A new relay session continues from the last confirmed record, so anything
//! written while the machine was offline, or right before the daemon stopped, still reaches the
//! account. The relay only accepts a gapless chain; one lost record would block its thread for good.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tracing::{error, info, warn};

use crate::crypto::{b64u, build_record, from_b64u_fixed, genesis_hash, random_bytes};
use crate::engine::EngineShared;
use crate::protocol::{RecordBody, MAX_ENVELOPE_BYTES};
use crate::store::{OutboxRecord, StoreError};
use crate::thread_grants::ThreadKey;
use crate::upgrade::DirectRouteTarget;

/// Unconfirmed records in flight per thread. It keeps a long backlog within the relay's rate limit.
const WINDOW: usize = 16;

/// `(epoch, seq)` of a record; `(0, 0)` is the position before genesis.
type Position = (u64, u64);

struct Sending {
    /// Last record handed to the socket in this session.
    last: Position,
    in_flight: usize,
    /// Relay head the last resend started from. Rejections of records that were already in flight
    /// name the same head and must not start another resend.
    resent_from: Option<Position>,
    /// The relay refused this thread; the next session tries again.
    stopped: bool,
}

impl Sending {
    fn after(position: Position) -> Self {
        Self { last: position, in_flight: 0, resent_from: None, stopped: false }
    }
}

#[derive(Default)]
struct Session {
    /// The relay has this machine's keys and grants, so it can accept records.
    ready: bool,
    threads: HashMap<String, Sending>,
}

#[derive(Default)]
pub(crate) struct Uplink {
    session: Mutex<Session>,
}

fn follows(last: Position, next: Position) -> bool {
    next == (last.0, last.1 + 1) || next == (last.0 + 1, 1)
}

/// Lock order: `threads`, then the uplink session, then the event store.
impl EngineShared {
    /// Keeps thread key grants for the account route until the relay confirms them: without its grant
    /// a thread's records are refused, and its key would be lost on a restart.
    pub(crate) fn keep_thread_grants(&self, route: DirectRouteTarget, grants: &[Value]) {
        for grant in grants {
            let text = |key: &str| grant[key].as_str().unwrap_or_default();
            if let Err(err) = self.events.put_granted_key(text("scope"), text("key"), text("to")) {
                error!(thread = text("scope"), error = %err, "failed to save who has a thread key");
            }
            if route != DirectRouteTarget::Remote {
                continue;
            }
            if let Err(err) =
                self.events.put_pending_grant(text("scope"), text("key"), text("to"), &grant.to_string())
            {
                error!(thread = text("scope"), error = %err, "failed to persist thread grant");
            }
        }
    }

    /// The previous relay session ended or a new one is still loading keys.
    pub(crate) fn uplink_pause(&self) {
        self.push_disconnect();
        *self.uplink.session.lock().unwrap() = Session::default();
    }

    /// A relay session finished loading grants: continue every thread where the relay left off.
    pub(crate) fn uplink_resume(&self) {
        *self.uplink.session.lock().unwrap() = Session { ready: true, ..Session::default() };
        let mut threads: HashSet<String> = self
            .threads
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, st)| st.route == DirectRouteTarget::Remote)
            .map(|(tid, _)| tid.clone())
            .collect();
        match self.events.outbox_threads() {
            Ok(pending) => threads.extend(pending),
            Err(err) => error!(error = %err, "failed to list unsent threads"),
        }
        for thread in threads {
            self.uplink_start_thread(&thread);
        }
        self.push_connect();
        self.blobs_connected();
        self.send_blobs(true);
        self.snapshots_connected();
    }

    pub(crate) fn uplink_is_stopped(&self, thread: &str) -> bool {
        self.uplink.session.lock().unwrap().threads.get(thread).is_some_and(|sending| sending.stopped)
    }

    /// Grants the relay has not confirmed yet, in the order they were made.
    pub(crate) fn pending_grants(&self) -> Vec<String> {
        self.events.pending_grants().unwrap_or_else(|err| {
            error!(error = %err, "failed to read unsent grants");
            Vec::new()
        })
    }

    /// Starts sending a thread in the current session, if there is one.
    pub(crate) fn uplink_start_thread(&self, thread: &str) {
        if !self.uplink.session.lock().unwrap().ready {
            return;
        }
        match self.events.uplink_cursor(thread) {
            Ok(Some(cursor)) => self.uplink_continue_from(thread, cursor),
            Ok(None) => self.uplink_probe(thread),
            Err(err) => error!(%thread, error = %err, "failed to read uplink position"),
        }
    }

    /// Records from before the outbox existed have no known relay position. A record that skips one
    /// position can never be appended, and its rejection names the relay's head.
    fn uplink_probe(&self, thread: &str) {
        let threads = self.threads.lock().unwrap();
        let Some(state) = threads.get(thread).filter(|state| state.seq > 0) else {
            return;
        };
        let body = RecordBody {
            item: "itm_probe".into(),
            kind: "probe".into(),
            run: None,
            ts: 0,
            status: "completed".into(),
            data: json!({}),
            native: None,
        };
        match build_record(
            thread,
            state.epoch,
            state.seq + 2,
            &random_bytes::<32>(),
            &body,
            &state.key_id,
            &state.thread_key,
            &self.identity,
            None,
        ) {
            Ok((probe, _)) => {
                if let Ok(raw) = serde_json::to_string(&probe) {
                    self.send_raw_envelope_on(DirectRouteTarget::Remote, raw);
                }
            }
            Err(err) => error!(%thread, error = %err, "failed to ask for the relay's position"),
        }
    }

    /// Sends the next unconfirmed records of `thread`, up to the window.
    pub(crate) fn uplink_pump(&self, thread: &str) {
        self.account_door.grew(thread);
        let mut session = self.uplink.session.lock().unwrap();
        if !session.ready {
            return;
        }
        if !session.threads.contains_key(thread) {
            // Records without a confirmed position wait for the probe's answer.
            let Ok(Some(cursor)) = self.events.uplink_cursor(thread) else {
                return;
            };
            session.threads.insert(thread.to_owned(), Sending::after(cursor));
        }
        let sending = session.threads.get_mut(thread).unwrap();
        if sending.stopped || sending.in_flight >= WINDOW {
            return;
        }
        let rows = match self.events.outbox_after(thread, sending.last, WINDOW - sending.in_flight) {
            Ok(rows) => rows,
            Err(err) => {
                error!(%thread, error = %err, "failed to read unsent records");
                return;
            }
        };
        for row in rows {
            let next = (row.epoch, row.seq);
            if !follows(sending.last, next) {
                return;
            }
            if row.envelope.len() > MAX_ENVELOPE_BYTES {
                warn!(%thread, seq = row.seq, "record is too large for the relay; thread stays local");
                sending.stopped = true;
                return;
            }
            self.send_raw_envelope_on(DirectRouteTarget::Remote, row.envelope);
            sending.last = next;
            sending.in_flight += 1;
        }
    }

    /// Handles relay answers to records and grants.
    pub(crate) fn uplink_on_message(&self, msg: &Value) {
        let text = |key: &str| msg.get(key).and_then(Value::as_str);
        let position = |v: &Value| Some((v.get("epoch")?.as_u64()?, v.get("seq")?.as_u64()?));
        match (text("t"), text("thread")) {
            (Some("appended"), Some(thread)) => {
                let Some(at) = position(msg) else {
                    return;
                };
                self.uplink_settle_one(thread);
                self.uplink_confirm(thread, at);
                self.push_confirmed(thread, at);
                self.uplink_pump(thread);
                self.continue_deletion(thread);
            }
            (Some("rejected"), Some(thread)) => {
                let Some(at) = position(msg) else {
                    return;
                };
                self.uplink_settle_one(thread);
                self.uplink_on_rejected(thread, at, text("code").unwrap_or("unknown"), msg.get("head"));
            }
            (Some(kind @ ("granted" | "rejected")), None) => {
                if let (Some(scope), Some(key), Some(to)) = (text("scope"), text("key"), text("to")) {
                    if kind == "rejected" {
                        warn!(thread = scope, code = ?text("code"), "relay refused a thread grant");
                        let _ = self.events.remove_granted_key(scope, key, to);
                    }
                    if let Err(err) = self.events.remove_pending_grant(scope, key, to) {
                        error!(thread = scope, error = %err, "failed to forget thread grant");
                    }
                }
            }
            _ => self.push_on_message(msg),
        }
    }

    fn uplink_settle_one(&self, thread: &str) {
        if let Some(sending) = self.uplink.session.lock().unwrap().threads.get_mut(thread) {
            sending.in_flight = sending.in_flight.saturating_sub(1);
        }
    }

    fn uplink_confirm(&self, thread: &str, at: Position) {
        if let Err(err) = self.events.confirm_uplink(thread, at) {
            error!(%thread, error = %err, "failed to save uplink position");
        }
    }

    fn uplink_stop(&self, thread: &str) {
        self.uplink
            .session
            .lock()
            .unwrap()
            .threads
            .entry(thread.to_owned())
            .or_insert_with(|| Sending::after((0, 0)))
            .stopped = true;
    }

    fn uplink_on_rejected(&self, thread: &str, at: Position, code: &str, head: Option<&Value>) {
        match code {
            "seq_conflict" | "prev_mismatch" | "epoch_closed" | "epoch_mismatch" => {}
            "thread_deleted" => {
                self.uplink_stop(thread);
                if let Err(err) = self.events.clear_outbox(thread) {
                    error!(%thread, error = %err, "failed to clear records of a deleted thread");
                }
                return;
            }
            _ => {
                warn!(%thread, code, "relay refused a record; the thread waits for the next session");
                self.uplink_stop(thread);
                return;
            }
        }
        let Some(head) = self.uplink_verify_head(thread, head) else {
            return;
        };
        if at <= head {
            // The relay already had it: its confirmation was lost with the previous session.
            self.uplink_pump(thread);
            self.continue_deletion(thread);
            return;
        }
        let repeated = self
            .uplink
            .session
            .lock()
            .unwrap()
            .threads
            .get(thread)
            .is_some_and(|s| s.stopped || s.resent_from == Some(head));
        if !repeated {
            self.uplink_continue_from(thread, head);
        }
    }

    /// Accepts the relay's head only if it is a record of our own log. Otherwise the logs diverged,
    /// and sending more could only make it worse.
    fn uplink_verify_head(&self, thread: &str, head: Option<&Value>) -> Option<Position> {
        let known = self.events.uplink_cursor(thread).ok()?;
        let (at, matches) = match head {
            Some(h) if !h.is_null() => {
                let at = (h.get("epoch")?.as_u64()?, h.get("seq")?.as_u64()?);
                let ours = self.events.get_record_hash(thread, at.0, at.1).ok()?;
                (at, ours.is_some() && ours.as_deref() == h.get("hash").and_then(Value::as_str))
            }
            // Confirmed records no longer have envelopes, so an emptied relay cannot be refilled.
            _ => ((0, 0), known.is_none_or(|c| c == (0, 0))),
        };
        if !matches {
            warn!(%thread, epoch = at.0, seq = at.1, "relay and local log diverged; uplink stopped");
            self.uplink_stop(thread);
            return None;
        }
        self.uplink_confirm(thread, at);
        Some(at)
    }

    fn uplink_continue_from(&self, thread: &str, from: Position) {
        if let Err(err) = self.uplink_fill_outbox(thread, from) {
            error!(%thread, error = %err, "failed to prepare unsent records");
        }
        {
            let mut session = self.uplink.session.lock().unwrap();
            if !session.ready {
                return;
            }
            let sending = Sending { resent_from: Some(from), ..Sending::after(from) };
            session.threads.insert(thread.to_owned(), sending);
        }
        self.uplink_pump(thread);
    }

    /// Completes the outbox after `from`. Envelopes can be missing for records an older build wrote,
    /// or that were written while the thread was local. The local relay's copy is used if it has one;
    /// any other record was never published, so it and its successors can be sealed again.
    fn uplink_fill_outbox(&self, thread: &str, from: Position) -> Result<(), StoreError> {
        let mut threads = self.threads.lock().unwrap();
        let Some(state) = threads.get_mut(thread) else {
            return Ok(());
        };
        if (state.epoch, state.seq) <= from {
            return Ok(());
        }
        if state.epoch == from.0 && self.events.outbox_seqs(thread, from)?.len() as u64 == state.seq - from.1 {
            return Ok(());
        }
        let mut prev = match from {
            (0, 0) => genesis_hash(),
            (epoch, seq) => {
                let hash = self.events.get_record_hash(thread, epoch, seq)?.unwrap_or_default();
                let Ok(hash) = from_b64u_fixed::<32>(&hash) else {
                    return Ok(());
                };
                hash
            }
        };
        let broker = self.local_broker.lock().unwrap().clone();
        let mut added = Vec::new();
        let mut resealing = false;
        let mut last = from;
        for epoch in from.0..=state.epoch {
            let mut after = if epoch == from.0 { from.1 } else { 0 };
            let stored = self.events.outbox_seqs(thread, (epoch, after))?;
            let current = ThreadKey { id: state.key_id.clone(), secret: state.thread_key };
            let key = if epoch == state.epoch { current } else { self.thread_keys.at(thread, epoch).unwrap_or(current) };
            loop {
                let records = self.events.read_records(thread, epoch, after, 512)?;
                if records.is_empty() {
                    break;
                }
                for record in records {
                    if record.seq != after + 1 {
                        return Ok(());
                    }
                    after = record.seq;
                    last = (epoch, after);
                    if !resealing {
                        let envelope = match stored.contains(&record.seq) {
                            true => None,
                            false => match broker
                                .as_ref()
                                .and_then(|b| b.record_envelope(thread, epoch, record.seq, &record.record_hash))
                            {
                                Some(envelope) => Some(envelope),
                                None => {
                                    resealing = true;
                                    None
                                }
                            },
                        };
                        if !resealing {
                            let Ok(hash) = from_b64u_fixed::<32>(&record.record_hash) else {
                                return Ok(());
                            };
                            prev = hash;
                            if let Some(envelope) = envelope {
                                added.push((record.record_hash, OutboxRecord { epoch, seq: record.seq, envelope }));
                            }
                            continue;
                        }
                    }
                    let mut body: RecordBody = serde_json::from_str(&record.payload_json)?;
                    self.use_account_ids(DirectRouteTarget::Remote, &mut body.data);
                    if body.kind == "snapshot" && record.seq == 1 {
                        body.data["headHash"] = json!(b64u(&prev));
                    }
                    let Ok((envelope, hash)) =
                        build_record(thread, epoch, record.seq, &prev, &body, &key.id, &key.secret, &self.identity, None)
                    else {
                        warn!(%thread, epoch, seq = record.seq, "failed to seal an unsent record");
                        return Ok(());
                    };
                    prev = hash;
                    let envelope = serde_json::to_string(&envelope)?;
                    added.push((b64u(&hash), OutboxRecord { epoch, seq: record.seq, envelope }));
                }
            }
        }
        if added.is_empty() || last != (state.epoch, state.seq) {
            return Ok(());
        }
        self.events.put_outbox(thread, &added)?;
        state.last_hash = prev;
        info!(%thread, records = added.len(), ?from, "recovered records the relay never received");
        Ok(())
    }
}
