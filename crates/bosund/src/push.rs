//! Tells the account's phones what this machine works on. The relay sees fixed kinds and sealed rows.
//!
//! Only confirmed records count: a phone that opens the app because of a notification finds them there.

use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::Notify;

use crate::crypto::{
    b64u, canonical_bytes, chacha20poly1305_seal, ed25519_sign, ed25519_verify, from_b64u_fixed,
    hkdf_sha256, random_bytes, sha256_parts, x25519_public_key, x25519_shared_secret, CryptoError,
    DeviceIdentity, DeviceRole,
};
use crate::engine::EngineShared;
use crate::identity_ext::DeviceList;
use crate::live_reply;
use crate::protocol::RecordBody;

use crate::upgrade::{DirectRouteTarget, RemoteRelayStatus};

const REFRESH: Duration = Duration::from_secs(120);
const QUIET: Duration = Duration::from_millis(300);
const CLOCK_SKEW_MS: i64 = 30_000;
const KEY_LEASE_MS: i64 = 86_400_000;
const ROW_LEASE_MS: i64 = 300_000;
const MAX_TARGETS: usize = 32;
const MAX_ROWS: usize = 8;
const MAX_ROW_BYTES: usize = 1050;
const HEADER_BYTES: usize = 32 + 12 + 16 + 64;
const MAX_TITLE_BYTES: usize = 80;

/// A phone that shows the work in progress, and its signed key for it.
#[derive(Debug, Clone, PartialEq)]
struct Target {
    device: String,
    key: String,
    issued: i64,
    expires: i64,
    sig: String,
}

/// `[status, thread, title]`, most important status first.
type Row = (Status, String, String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Status {
    Approval,
    Waiting,
    Running,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Approval => "approval",
            Status::Waiting => "waiting",
            Status::Running => "running",
        }
    }
}

struct Sent {
    key: String,
    at: i64,
    rows: Vec<Row>,
    session: u64,
}

#[derive(Default)]
struct State {
    ready: bool,
    session: u64,
    targets: Vec<Target>,
    sent: HashMap<String, Sent>,
    /// The last confirmed row of each thread that works.
    rows: BTreeMap<String, Row>,
}

#[derive(Default)]
pub(crate) struct Push {
    state: Mutex<State>,
    changed: Arc<Notify>,
}

/// Publishes changes shortly after they settle, and again before the published rows expire.
pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let changed = Arc::clone(&shared.push.changed);
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        let mut refresh = live_reply::every(REFRESH);
        loop {
            let refreshed = tokio::select! {
                _ = changed.notified() => false,
                _ = refresh.tick() => true,
            };
            if !refreshed {
                tokio::time::sleep(QUIET).await;
            }
            let Some(shared) = shared.upgrade() else {
                return;
            };
            if refreshed {
                shared.push_request_targets();
            }
            shared.push_publish(Utc::now().timestamp_millis());
        }
    });
}

impl EngineShared {
    pub(crate) fn push_connect(&self) {
        let supported = self.remote_relay.lock().unwrap().as_ref().is_some_and(|relay| {
            matches!(&*relay.status_rx().borrow(),
                RemoteRelayStatus::Connected { welcome, .. } if welcome.push)
        });
        if supported {
            let mut state = self.push.state.lock().unwrap();
            state.ready = true;
            state.session += 1;
            drop(state);
            self.push_request_targets();
        }
    }

    pub(crate) fn push_disconnect(&self) {
        let mut state = self.push.state.lock().unwrap();
        state.ready = false;
        state.targets.clear();
    }

    fn push_request_targets(&self) {
        if self.push.state.lock().unwrap().ready {
            self.push_send(&json!({ "v": 0, "t": "push_targets" }));
        }
    }

    fn push_send(&self, message: &Value) {
        self.send_raw_envelope_on(DirectRouteTarget::Remote, message.to_string());
    }

    pub(crate) fn push_on_message(&self, message: &Value) {
        match message["t"].as_str() {
            Some("push_targets_changed") => self.push_request_targets(),
            Some("push_targets_result") => {
                let Some(targets) = message["targets"].as_array().filter(|all| all.len() <= MAX_TARGETS) else {
                    return;
                };
                let mut state = self.push.state.lock().unwrap();
                if !state.ready {
                    return;
                }
                state.targets = targets.iter().filter_map(target).collect();
                let State { targets, sent, .. } = &mut *state;
                sent.retain(|device, _| targets.iter().any(|target| target.device == *device));
                drop(state);
                self.push.changed.notify_one();
            }
            _ => {}
        }
    }

    /// The account now has this record of `thread`, which goes by its id there.
    pub(crate) fn push_confirmed(&self, thread: &str, (epoch, seq): (u64, u64)) {
        if !self.push.state.lock().unwrap().ready {
            return;
        }
        let original = self.original_thread(thread);
        let stored = self.events.read_records(&original, epoch, seq.saturating_sub(1), 1).unwrap_or_default();
        let Some(body) = stored
            .first()
            .filter(|record| (record.epoch, record.seq) == (epoch, seq))
            .and_then(|record| serde_json::from_str::<RecordBody>(&record.payload_json).ok())
        else {
            return;
        };
        match body.kind.as_str() {
            "run_progress" if body.status == "waiting" && !self.push_is_off(&original) => {
                let reason = &body.data["waitingFor"];
                let kind = if reason == "approval" { "approval" } else { "task" };
                self.push_notify(kind, &json!([thread, body.item, body.status, reason, epoch, seq]));
            }
            "run_progress" | "run" | "limit" => {}
            "notice" | "error" if !self.push_is_off(&original) => {
                let kind = match body.data["code"].as_str() {
                    Some("usage_limited") => "usage_limited",
                    Some("limit_resumed") => "usage_resumed",
                    Some("limit_resume_stopped") => "usage_stopped",
                    _ => return,
                };
                // One notification for all threads that a limit stopped or released.
                let group = &body.data["pushGroup"];
                let event = if group.is_string() { group.clone() } else { json!([thread, body.item]) };
                return self.push_notify(kind, &event);
            }
            _ => return,
        }
        self.push.changed.notify_one();
    }

    pub(crate) fn push_changed(&self) {
        self.push.changed.notify_one();
    }

    fn push_notify(&self, kind: &str, event: &Value) {
        let Some(account) = self.account_list.lock().unwrap().as_ref().map(|list| list.account().to_owned()) else {
            return;
        };
        let event = json!(["bosun.push.notify.v0", account, self.identity.device, kind, event]);
        if let Ok(bytes) = canonical_bytes(&event) {
            let id = b64u(&sha256_parts(&[&bytes]));
            self.push_send(&json!({ "v": 0, "t": "push_notify", "kind": kind, "id": id }));
        }
    }

    /// Threads of a runtime that is turned off do not show up.
    fn push_is_off(&self, thread: &str) -> bool {
        let runtime = self.threads.lock().unwrap().get(thread).map(|state| state.runtime);
        let config = self.config.lock().unwrap();
        runtime.is_none_or(|runtime| config.disabled_runtimes.iter().any(|off| off == runtime.as_str()))
    }

    /// The row of a thread whose turn is in progress, under its id in the account.
    fn push_row(&self, thread: &str, waiting_for: Option<&str>) -> Option<Row> {
        let (route, title) = {
            let threads = self.threads.lock().unwrap();
            let state = threads.get(thread)?;
            let header = state.last_header.as_ref().map(|header| &header.data);
            if state.parent_thread.is_some() || header.is_some_and(|data| !data["parent"].is_null()) {
                return None;
            }
            let title = header.and_then(|data| data["title"].as_str()).unwrap_or_default();
            (state.route, clean_title(title))
        };
        let id = match route {
            DirectRouteTarget::Remote => thread.to_owned(),
            DirectRouteTarget::Local => self.account_copy_of(thread)?,
        };
        let status = match waiting_for {
            None => Status::Running,
            Some("approval") => Status::Approval,
            Some(_) => Status::Waiting,
        };
        (!self.push_is_off(thread)).then_some((status, id, title))
    }

    fn push_publish(&self, now: i64) {
        let Some(list) = self.account_list.lock().unwrap().clone().filter(|list| !list.frozen()) else {
            return;
        };
        if !self.push.state.lock().unwrap().ready {
            return;
        }
        let working: Vec<Row> = self
            .run_progress
            .active()
            .into_iter()
            .filter_map(|(thread, waiting_for)| self.push_row(&thread, waiting_for))
            .collect();
        let mut state = self.push.state.lock().unwrap();
        let confirmed = |thread: &str| self.events.has_unsent_records(thread).is_ok_and(|unsent| !unsent);
        // A thread with unconfirmed records keeps its last row until the relay has them.
        state.rows.retain(|thread, _| !confirmed(thread) && !self.uplink_is_stopped(thread));
        for row in working {
            if confirmed(&row.1) {
                state.rows.insert(row.1.clone(), row);
            }
        }
        let mut rows: Vec<Row> = state.rows.values().cloned().collect();
        rows.sort();
        let State { targets, sent, session, .. } = &mut *state;
        for target in targets.iter().filter(|target| target.is_valid(&list, now)) {
            let old = sent.get(&target.device);
            let active = !rows.is_empty();
            let current = |old: &Sent| {
                now < old.at
                    || old.session == *session
                        && old.key == target.key
                        && old.rows == rows
                        && (!active || now - old.at < REFRESH.as_millis() as i64)
            };
            if old.map_or(!active, current) {
                continue;
            }
            let at = if old.is_some_and(|old| old.at == now) { now + 1 } else { now };
            let Ok(sealed) = seal_rows(&self.identity, list.account(), target, at, &rows) else {
                continue;
            };
            self.push_send(&json!({
                "v": 0, "t": "push_activity", "to": target.device, "key": target.key, "active": active,
                "alert": rows.iter().any(|row| row.0 != Status::Running), "at": at, "sealed": sealed,
            }));
            let sent_now = Sent { key: target.key.clone(), at, rows: rows.clone(), session: *session };
            sent.insert(target.device.clone(), sent_now);
        }
    }
}

fn target(value: &Value) -> Option<Target> {
    let text = |key: &str| value[key].as_str().map(str::to_owned);
    let time = |key: &str| value[key].as_i64().filter(|at| *at >= 0);
    Some(Target {
        device: text("device")?,
        key: text("key")?,
        issued: time("issued")?,
        expires: time("expires")?,
        sig: text("sig")?,
    })
}

impl Target {
    /// Whether the phone itself signed its key, and still wants it used.
    fn is_valid(&self, list: &DeviceList, now: i64) -> bool {
        let Self { device, key, issued, expires, sig } = self;
        let lease = expires - issued;
        if *issued > now + CLOCK_SKEW_MS || *expires <= now || lease <= 0 || lease > KEY_LEASE_MS {
            return false;
        }
        let (Ok(member), Ok(public), Ok(sig)) = (
            list.require_active(device, Some(DeviceRole::Client)),
            from_b64u_fixed::<32>(key),
            from_b64u_fixed::<64>(sig),
        ) else {
            return false;
        };
        let proof = json!(["bosun.activity.key.v0", list.account(), device, key, issued, expires]);
        // A key of low order would make the rows readable for everyone.
        x25519_shared_secret(&[1; 32], &public) != [0; 32]
            && canonical_bytes(&proof).is_ok_and(|proof| ed25519_verify(&member.sign, &proof, &sig))
    }
}

fn clean_title(title: &str) -> String {
    let mut title: String = title
        .chars()
        .filter(|c| !c.is_control())
        .filter(|c| !matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .collect();
    title.truncate(title.floor_char_boundary(MAX_TITLE_BYTES));
    if title.is_empty() { "Thread".to_owned() } else { title }
}

fn seal_rows(
    machine: &DeviceIdentity,
    account: &str,
    target: &Target,
    at: i64,
    rows: &[Row],
) -> Result<String, CryptoError> {
    let context = canonical_bytes(&json!(["bosun.activity.row.v0", account, target.device, target.key]))?;
    let count = |status| rows.iter().filter(|row| row.0 == status).count();
    let running = count(Status::Running);
    let mut shown = rows.len().min(MAX_ROWS);
    let plain = loop {
        let list: Vec<_> = rows[..shown].iter().map(|(status, id, title)| (status.as_str(), id, title)).collect();
        let plain = canonical_bytes(&json!([
            machine.device, at, at + ROW_LEASE_MS, running, rows.len() - running, count(Status::Approval), list,
        ]))?;
        if shown == 0 || plain.len() + HEADER_BYTES <= MAX_ROW_BYTES {
            break plain;
        }
        shown -= 1;
    };
    let ephemeral = random_bytes::<32>();
    let shared = x25519_shared_secret(&ephemeral, &from_b64u_fixed::<32>(&target.key)?);
    let key = hkdf_sha256(&shared, &[], &context, 32)?;
    let key: [u8; 32] = key.try_into().expect("asked for 32 bytes");
    let nonce = random_bytes::<12>();
    let mut sealed = x25519_public_key(&ephemeral).to_vec();
    sealed.extend(nonce);
    sealed.extend(chacha20poly1305_seal(&key, &nonce, &plain, &context)?);
    let mut signed = (context.len() as u32).to_be_bytes().to_vec();
    signed.extend(&context);
    signed.extend(&sealed);
    sealed.extend(ed25519_sign(&machine.sign_seed, &signed));
    Ok(b64u(&sealed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{chacha20poly1305_open, from_b64u, create_device};

    #[test]
    fn rows_fit_and_only_the_phone_reads_them() {
        let machine = create_device(DeviceRole::Machine);
        let phone = random_bytes::<32>();
        let target = Target {
            device: "dev_phone".into(),
            key: b64u(&x25519_public_key(&phone)),
            issued: 0,
            expires: 1,
            sig: String::new(),
        };
        let mut rows: Vec<Row> = (0..12).map(|n| (Status::Running, format!("thr_{n:026}"), "é".repeat(40))).collect();
        rows.insert(0, (Status::Approval, "thr_a".into(), "Deploy".into()));
        let sealed = from_b64u(&seal_rows(&machine, "acc_1", &target, 1_000, &rows).unwrap()).unwrap();
        assert!(sealed.len() <= MAX_ROW_BYTES);

        let context = canonical_bytes(&json!(["bosun.activity.row.v0", "acc_1", target.device, target.key])).unwrap();
        let (body, _sig) = sealed.split_at(sealed.len() - 64);
        let shared = x25519_shared_secret(&phone, body[..32].try_into().unwrap());
        let key: [u8; 32] = hkdf_sha256(&shared, &[], &context, 32).unwrap().try_into().unwrap();
        let plain = chacha20poly1305_open(&key, body[32..44].try_into().unwrap(), &body[44..], &context).unwrap();
        let plain: Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(plain[0], json!(machine.device));
        assert_eq!((&plain[1], &plain[2]), (&json!(1_000), &json!(301_000)));
        assert_eq!((&plain[3], &plain[4], &plain[5]), (&json!(12), &json!(1), &json!(1)));
        assert_eq!(plain[6][0], json!(["approval", "thr_a", "Deploy"]));
        assert!(plain[6].as_array().unwrap().len() < 9);
    }

    #[test]
    fn titles_cannot_reorder_or_break_the_line() {
        assert_eq!(clean_title("a\u{202e}b\nc"), "abc");
        assert_eq!(clean_title("\u{7}"), "Thread");
        assert!(clean_title(&"é".repeat(60)).len() <= MAX_TITLE_BYTES);
    }
}
