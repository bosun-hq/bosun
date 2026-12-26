//! Hands the account's keys to a device that signed in to it (protocol §11.8.1), while the desktop
//! app of this computer is closed.
//!
//! Only a client may add a device to the account's list (§11.2). The app therefore gives its own client
//! identity to the daemon of the same computer, over the verified local socket, at each of its starts. A
//! daemon that started without it, as after a restart of the computer, runs the app without a window, which
//! reads the identity from where only the app can and hands it over. The daemon keeps it in memory only, connects with it only while the app does not, does nothing with it but
//! answer sign-ins, and forgets it when it stops, when this machine leaves the account or when the account
//! removed that client.

use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Notify};
use tracing::{info, warn};

use crate::crypto::{from_b64u_fixed, import_device, is_device_id, x25519_shared_secret, DeviceIdentity, DeviceRole};
use crate::identity_ext::{
    build_add_entry, build_grant, open_grant, parse_checkpoint, CommittedKey, DeviceList, IdentityError, JoinRequest, ListCheckpoint,
};
use crate::local_relay::LocalRelayBroker;
use crate::pairing::{now_ms, Announced, PairError, Sponsor, PAIR_TTL_MS};
use crate::upgrade::{parse_relay_url, DeviceDirectBridge, ParsedRelayUrl, RemoteUpgradeSocket, MAX_DEVICE_LIST_PAGES};

const RPC_TIMEOUT: Duration = Duration::from_secs(20);
/// The relay pings every 20 seconds, so a silent connection is a dead one.
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);
const POLL: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// As many as the account service accepts announcements in an hour.
const HANDOVERS_PER_HOUR: usize = 5;
const HOUR: Duration = Duration::from_secs(3_600);
const CLOCK_SKEW_MS: i64 = 60_000;
/// The relay holds at most 32 unanswered messages of a connection.
const GRANTS_AT_ONCE: usize = 16;
/// All devices of an account share 250 messages a second, and the relay cuts every one of them beyond that. A
/// conversation has a key for each device that ever left the account, so there can be thousands.
const GRANTS_EVERY: Duration = Duration::from_millis(200);
/// How long the joiner waits for the keys of conversations before it is in. The others follow.
const GRANT_TIME: Duration = Duration::from_secs(3);
/// How often a connection that the relay cut is opened again, and the pause before that.
const TRIES: u32 = 4;
const CUT_PAUSE: Duration = Duration::from_secs(2);

/// The app may be locked out for a moment, or open and about to hand its identity over.
const APP_TRIES: u32 = 5;
const APP_PAUSE: Duration = Duration::from_secs(30);
const APP_TIME: Duration = Duration::from_secs(40);

type Socket = RemoteUpgradeSocket;

#[derive(Clone)]
struct Key {
    account: String,
    relay: ParsedRelayUrl,
    device: DeviceIdentity,
    trusted: ListCheckpoint,
}

impl Key {
    fn read(message: &Value) -> Result<Self, IdentityError> {
        let account = message["account"].as_str().unwrap_or_default().to_owned();
        let device = serde_json::from_value(message["key"].clone()).map_err(|_| IdentityError::invalid("not a device key"))?;
        let device = import_device(&device)?;
        let trusted = parse_checkpoint(&message["ckpt"])?;
        if device.role != DeviceRole::Client || trusted.account != account {
            return Err(IdentityError::invalid("not a client key of this account"));
        }
        Ok(Self { account, relay: parse_relay_url(message["relay"].as_str().unwrap_or_default())?, device, trusted })
    }
}

/// Which sign-ins were answered already. The relay repeats an open announcement on every connection.
#[derive(Default)]
struct Answered {
    rooms: VecDeque<String>,
    at: VecDeque<Instant>,
}

impl Answered {
    fn admit(&mut self, rv: &str, now: Instant) -> Result<(), &'static str> {
        if self.rooms.iter().any(|seen| seen == rv) {
            return Err("replayed");
        }
        while self.at.front().is_some_and(|at| now.duration_since(*at) >= HOUR) {
            self.at.pop_front();
        }
        if self.at.len() >= HANDOVERS_PER_HOUR {
            return Err("rate_limit");
        }
        if self.rooms.len() >= 256 {
            self.rooms.pop_front();
        }
        self.rooms.push_back(rv.to_owned());
        self.at.push_back(now);
        Ok(())
    }
}

pub(crate) struct Handover {
    machine: String,
    key: Mutex<Option<Key>>,
    answered: Mutex<Answered>,
    changed: Notify,
    /// The desktop app that this daemon came with.
    app: Option<PathBuf>,
}

impl Handover {
    pub(crate) fn new(machine: &str) -> Arc<Self> {
        Arc::new(Self {
            machine: machine.to_owned(),
            key: Mutex::default(),
            answered: Mutex::default(),
            changed: Notify::new(),
            app: std::env::current_exe().and_then(|path| path.canonicalize()).ok().and_then(|path| app_of(&path)),
        })
    }

    /// Takes the app's identity. The caller has verified that the message came from this user's app.
    pub(crate) fn accept(&self, message: &Value, attached: Option<&str>, paired_relay: Option<&str>) -> Result<(), IdentityError> {
        if attached.is_none() || attached != message["account"].as_str() {
            return Err(IdentityError::new("wrong_account", "this machine is not in that account"));
        }
        let relay = message["relay"].as_str().unwrap_or_default();
        let paired = paired_relay.ok_or_else(|| IdentityError::new("wrong_account", "this machine has no relay"))?;
        if parse_relay_url(relay)?.origin() != parse_relay_url(paired)?.origin() {
            return Err(IdentityError::new("wrong_account", "this machine uses another relay"));
        }
        let key = Key::read(message)?;
        if key.device.device == self.machine {
            return Err(IdentityError::invalid("a machine key cannot add devices"));
        }
        let mut current = self.key.lock().unwrap();
        // The app says the same at every start, which must not end an answer that is under way.
        if current.as_ref().is_some_and(|known| known.account == key.account && known.device == key.device) {
            return Ok(());
        }
        *current = Some(key);
        self.changed.notify_one();
        Ok(())
    }

    pub(crate) fn forget(&self) {
        *self.key.lock().unwrap() = None;
    }

    pub(crate) async fn run(self: Arc<Self>, broker: Arc<LocalRelayBroker>, bridge: Arc<DeviceDirectBridge>, mut shutdown: watch::Receiver<bool>) {
        let mut backoff = POLL;
        let mut app = self.app.clone();
        let mut tries = 0;
        let mut next_try = Instant::now();
        loop {
            let key = self.key.lock().unwrap().clone();
            let mut wait = POLL;
            if key.is_some() {
                // Whoever withdraws it later meant that, so the app is not asked again.
                app = None;
            } else if let Some(path) = &app {
                if broker.attached_account().is_some() && bridge.is_remote_connected() && Instant::now() >= next_try {
                    let given = tokio::select! {
                        given = ask_app(path) => given,
                        _ = shutdown.wait_for(|stop| *stop) => return,
                    };
                    tries += 1;
                    next_try = Instant::now() + APP_PAUSE;
                    if given || tries == APP_TRIES {
                        info!(given, "asked the app for the keys to answer sign-ins with");
                        app = None;
                    }
                }
            }
            if let Some(key) = key {
                if broker.attached_account().as_deref() != Some(key.account.as_str()) {
                    self.forget();
                } else if bridge.is_remote_connected() && !bridge.is_peer_online_remote(&key.device.device) {
                    let ended = tokio::select! {
                        ended = self.stand_in(&key) => ended,
                        _ = self.changed.notified() => Ok(()),
                        _ = shutdown.wait_for(|stop| *stop) => return,
                    };
                    match ended {
                        Ok(()) => backoff = POLL,
                        Err(err) if err.code() == "revoked" => {
                            info!("the account removed this computer's app, so it no longer answers sign-ins");
                            self.forget();
                        }
                        Err(err) => {
                            warn!(code = err.code(), "waiting for sign-ins was interrupted");
                            wait = backoff;
                            backoff = (backoff * 2).min(MAX_BACKOFF);
                        }
                    }
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.changed.notified() => {}
                _ = shutdown.wait_for(|stop| *stop) => return,
            }
        }
    }

    /// Waits for sign-ins with the app's identity, until the app itself connects.
    async fn stand_in(&self, key: &Key) -> Result<(), IdentityError> {
        let mut socket = Socket::connect(&key.relay.endpoint(), &key.account, &key.device, RPC_TIMEOUT).await?;
        socket.set_timeout(IDLE_TIMEOUT);
        let mut own_presence = false;
        loop {
            let message = socket.receive().await?;
            match message["t"].as_str().unwrap_or_default() {
                // The relay tells every connection of the account, this one first, that the device is here.
                "presence" if message["device"] == key.device.device.as_str() && message["online"] == true => {
                    if std::mem::replace(&mut own_presence, true) {
                        socket.close().await;
                        return Ok(());
                    }
                }
                "join_announce" => {
                    let Some(joining) = self.admit(key, &message) else { continue };
                    socket.set_timeout(RPC_TIMEOUT);
                    let role = joining.role;
                    let result = tokio::time::timeout(Duration::from_millis(PAIR_TTL_MS as u64), self.answer(key, &mut socket, joining)).await;
                    match result {
                        Ok(Ok(())) => info!(?role, "a device that signed in got the account's keys"),
                        Ok(Err(err)) => warn!(code = %err.code, "a sign-in was not answered"),
                        Err(_) => warn!(code = "timeout", "a sign-in was not answered"),
                    }
                    // The app may have connected meanwhile, so the connection starts over.
                    socket.close().await;
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    /// Only a fresh announcement of the account service gets an answer, and only once.
    fn admit(&self, key: &Key, message: &Value) -> Option<Announced> {
        let joining = announced(key, &self.machine, message, now_ms())?;
        if let Err(code) = self.answered.lock().unwrap().admit(message["rv"].as_str()?, Instant::now()) {
            if code != "replayed" {
                warn!(code, "a sign-in was not answered");
            }
            return None;
        }
        Some(joining)
    }

    async fn answer(&self, key: &Key, socket: &mut Socket, joining: Announced) -> Result<(), PairError> {
        let mut list = crate::upgrade::read_pair_device_list_on(socket, &key.account, &key.trusted).await?;
        may_answer(&list, key, &joining.device)?;
        let keys = held_keys(socket, &list, key).await?;
        self.trust(key, &list)?;

        let mut sponsor = Sponsor::enter(&key.relay, joining).await?;
        let result = async {
            let request = sponsor.offer(&list.checkpoint()?, &key.relay).await?;
            add_device(socket, &mut list, key, &request).await?;
            self.trust(key, &list)?;
            let recipient = joiner_box(&request)?;
            let (account_keys, thread_keys): (Vec<_>, Vec<_>) = keys.iter().partition(|held| held.scope == key.account);
            grant(socket, &list, key, &request, &recipient, &account_keys).await?;
            let thread_keys: &[&CommittedKey] = if request.role == DeviceRole::Client { &thread_keys } else { &[] };
            let started = Instant::now();
            let mut rest = thread_keys.chunks(GRANTS_AT_ONCE);
            while started.elapsed() < GRANT_TIME {
                let Some(batch) = rest.next() else { break };
                grant(socket, &list, key, &request, &recipient, batch).await?;
            }
            sponsor.done(&list.checkpoint()?).await?;
            for batch in rest {
                grant(socket, &list, key, &request, &recipient, batch).await?;
            }
            Ok::<(), PairError>(())
        }
        .await;
        match result {
            Ok(()) => {
                sponsor.close().await;
                Ok(())
            }
            Err(err) => {
                sponsor.abort(&err.code).await;
                Err(err)
            }
        }
    }

    /// Remembers how far the list went, so that a relay cannot go back to before a removal.
    fn trust(&self, key: &Key, list: &DeviceList) -> Result<(), IdentityError> {
        let mut current = self.key.lock().unwrap();
        let Some(current) = current.as_mut().filter(|current| current.device.device == key.device.device) else {
            return Err(IdentityError::new("removed", "the key was withdrawn"));
        };
        current.trusted = list.checkpoint()?;
        Ok(())
    }
}

/// `Bosun.app/Contents/Helpers/bosun` belongs to `Bosun.app/Contents/MacOS/bosun-desktop`. Elsewhere they are neighbours.
fn app_of(daemon: &Path) -> Option<PathBuf> {
    let folder = daemon.parent()?;
    [folder.parent()?.join("MacOS/bosun-desktop"), folder.join("bosun-desktop")].into_iter().find(|path| path.is_file())
}

async fn ask_app(app: &Path) -> bool {
    let run = tokio::process::Command::new(app)
        .arg("--hand-over")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status();
    matches!(tokio::time::timeout(APP_TIME, run).await, Ok(Ok(status)) if status.success())
}

fn announced(key: &Key, machine: &str, message: &Value, now: i64) -> Option<Announced> {
    let role = match message["role"].as_str()? {
        "client" => DeviceRole::Client,
        "machine" => DeviceRole::Machine,
        _ => return None,
    };
    let device = message["device"].as_str().filter(|id| is_device_id(id))?;
    let rv: [u8; 16] = from_b64u_fixed(message["rv"].as_str()?).ok()?;
    let expires_at = message["expiresAt"].as_i64()?;
    if device == key.device.device || device == machine || expires_at <= now || expires_at > now + PAIR_TTL_MS + CLOCK_SKEW_MS {
        return None;
    }
    Some(Announced { rv: rv.to_vec(), account: key.account.clone(), device: device.to_owned(), role })
}

fn may_answer(list: &DeviceList, key: &Key, joiner: &str) -> Result<(), IdentityError> {
    list.require_open()?;
    let own = list.require_active(&key.device.device, Some(DeviceRole::Client))?;
    if own.sign != key.device.sign_public || own.box_pub != key.device.box_public {
        return Err(IdentityError::new("wrong_device", "the account lists other keys for this client"));
    }
    if list.get(joiner).is_some_and(|device| device.revoked_seq.is_some()) {
        return Err(IdentityError::new("revoked", "the account removed this device"));
    }
    Ok(())
}

fn joiner_box(request: &JoinRequest) -> Result<[u8; 32], IdentityError> {
    let key: [u8; 32] = from_b64u_fixed(&request.box_key)?;
    // Nothing can be sealed to a low-order key.
    if x25519_shared_secret(&[1; 32], &key) == [0; 32] {
        return Err(IdentityError::new("bad_box_key", "the joining device has an unusable key"));
    }
    Ok(key)
}

async fn add_device(socket: &mut Socket, list: &mut DeviceList, key: &Key, request: &JoinRequest) -> Result<(), IdentityError> {
    let recipient = joiner_box(request)?;
    let sign: [u8; 32] = from_b64u_fixed(&request.sign)?;
    for _ in 0..4 {
        may_answer(list, key, &request.device)?;
        if let Some(known) = list.get(&request.device) {
            // An earlier attempt got this far, or the device signs in again.
            return if known.role == request.role && known.sign == sign && known.box_pub == recipient {
                Ok(())
            } else {
                Err(IdentityError::new("duplicate_device", "the account lists other keys for this device"))
            };
        }
        let entry = build_add_entry(list, &key.device.device, &key.device.sign_seed, request, now_ms().max(0) as u64)?;
        socket.send_json(&entry).await?;
        let answer = loop {
            let answer = socket.receive_types(&["dev_appended", "rejected", "error"]).await?;
            if answer["t"] == "error" || answer["seq"] == entry["seq"] {
                break answer;
            }
        };
        if answer["t"] == "dev_appended" {
            return list.append(&entry);
        }
        if answer["code"] != "seq_conflict" {
            return Err(IdentityError::new("rejected", "the relay did not add the device"));
        }
        *list = crate::upgrade::read_pair_device_list_on(socket, &key.account, &list.checkpoint()?).await?;
    }
    Err(IdentityError::new("seq_conflict", "the device list kept changing"))
}

/// Every key that the app holds: the account's, and those of the conversations.
async fn held_keys(socket: &mut Socket, list: &DeviceList, key: &Key) -> Result<Vec<CommittedKey>, IdentityError> {
    let mut held = BTreeMap::new();
    let mut after = 0;
    for _ in 0..MAX_DEVICE_LIST_PAGES {
        socket.send_json(&json!({ "v": 0, "t": "grants", "to": key.device.device, "after": after })).await?;
        let end = loop {
            let message = socket.receive_types(&["grant", "grants_end"]).await?;
            if message["t"] == "grants_end" {
                break message;
            }
            if let Ok(opened) = open_grant(&message, list, &key.device) {
                held.entry((opened.scope.clone(), opened.key.clone())).or_insert(CommittedKey {
                    account: opened.account, scope: opened.scope, key: opened.key, secret: opened.secret,
                    from_epoch: opened.from_epoch, commit: opened.commit, authority: opened.authority,
                });
            }
        };
        if end["more"] != true {
            let complete = list.entries().iter().filter(|entry| entry["op"] == "key").filter_map(|entry| entry["key"].as_str())
                .all(|id| held.contains_key(&(key.account.clone(), id.to_owned())));
            return if complete { Ok(held.into_values().collect()) } else { Err(IdentityError::new("missing_key", "an account key is missing")) };
        }
        after = end["next"].as_u64().filter(|next| *next > after).ok_or_else(|| IdentityError::invalid("invalid grant page"))?;
    }
    Err(IdentityError::new("pair_limit", "too many grants"))
}

async fn grant(
    socket: &mut Socket, list: &DeviceList, key: &Key, request: &JoinRequest, recipient: &[u8; 32], keys: &[&CommittedKey],
) -> Result<(), IdentityError> {
    for batch in keys.chunks(GRANTS_AT_ONCE) {
        let next = Instant::now() + GRANTS_EVERY;
        let grants = batch
            .iter()
            .map(|held| build_grant(held, &request.device, recipient, &key.device, list))
            .collect::<Result<Vec<_>, _>>()?;
        let mut result = send_grants(socket, &request.device, &grants).await;
        // On a new connection if the relay cut this one. Sending a key again changes nothing.
        for _ in 1..TRIES {
            let Err(err) = &result else { break };
            warn!(code = err.code(), "sending keys to a device that signed in goes on after a moment");
            tokio::time::sleep(CUT_PAUSE).await;
            result = async {
                *socket = Socket::connect(&key.relay.endpoint(), &key.account, &key.device, RPC_TIMEOUT).await?;
                send_grants(socket, &request.device, &grants).await
            }
            .await;
        }
        result?;
        if keys.len() >= GRANTS_AT_ONCE {
            tokio::time::sleep_until(next.into()).await;
        }
    }
    Ok(())
}

async fn send_grants(socket: &mut Socket, to: &str, grants: &[Value]) -> Result<(), IdentityError> {
    for grant in grants {
        socket.send_json(grant).await?;
    }
    for _ in grants {
        let answer = loop {
            let answer = socket.receive_types(&["granted", "rejected", "error"]).await?;
            if answer["t"] == "error" || answer["to"] == to {
                break answer;
            }
        };
        if answer["t"] != "granted" {
            return Err(IdentityError::new("rejected", "the relay did not take a key"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{b64u, create_device, export_device};
    use crate::identity_ext::{build_revoke_entry, create_local_identity_bundle, join_request};

    const NOW: i64 = 1_700_000_000_000;
    const RELAY: &str = "wss://api.example.test/ws";

    struct Account {
        key: Key,
        list: DeviceList,
    }

    fn account() -> Account {
        let device = create_device(DeviceRole::Client);
        let bundle = create_local_identity_bundle(&device, None, NOW as u64).unwrap();
        let mut list = DeviceList::new(&bundle.account).unwrap();
        for entry in &bundle.entries {
            list.append(entry).unwrap();
        }
        let key = Key { account: bundle.account, relay: parse_relay_url(RELAY).unwrap(), device, trusted: list.checkpoint().unwrap() };
        Account { key, list }
    }

    fn announcement(device: &str) -> Value {
        json!({ "v": 0, "t": "join_announce", "rv": b64u(&[7; 16]), "device": device, "role": "client", "expiresAt": NOW + 60_000 })
    }

    fn lent(key: &Key) -> Value {
        json!({
            "v": 0, "t": "local_handover_key", "account": key.account, "relay": RELAY,
            "key": export_device(&key.device), "ckpt": key.trusted,
        })
    }

    #[test]
    fn only_fresh_announcements_of_other_devices_count() {
        let Account { key, .. } = account();
        let (joiner, machine) = (create_device(DeviceRole::Client).device, create_device(DeviceRole::Machine).device);
        let read = |message: &Value| announced(&key, &machine, message, NOW);
        let good = announcement(&joiner);
        let accepted = read(&good).unwrap();
        assert_eq!((accepted.device.as_str(), accepted.role), (joiner.as_str(), DeviceRole::Client));

        for (field, bad) in [
            ("expiresAt", json!(NOW)),
            ("expiresAt", json!(NOW - 1)),
            ("expiresAt", json!(NOW + PAIR_TTL_MS + CLOCK_SKEW_MS + 1)),
            ("expiresAt", Value::Null),
            ("rv", json!(b64u(&[7; 15]))),
            ("rv", Value::Null),
            ("role", json!("root")),
            ("device", json!("dev_forged")),
            ("device", json!(key.device.device)),
            ("device", json!(machine)),
        ] {
            let mut message = good.clone();
            message[field] = bad.clone();
            assert!(read(&message).is_none(), "{field}: {bad}");
        }
    }

    #[test]
    fn an_announcement_is_answered_once_and_only_a_few_an_hour() {
        let mut answered = Answered::default();
        let start = Instant::now();
        assert_eq!(answered.admit("a", start), Ok(()));
        assert_eq!(answered.admit("a", start), Err("replayed"));
        for rv in ["b", "c", "d", "e"] {
            assert_eq!(answered.admit(rv, start), Ok(()));
        }
        assert_eq!(answered.admit("f", start), Err("rate_limit"));
        assert_eq!(answered.admit("a", start + HOUR), Err("replayed"));
        assert_eq!(answered.admit("f", start + HOUR), Ok(()));
    }

    #[test]
    fn a_removed_device_or_a_removed_app_gets_nothing() {
        let Account { key, mut list } = account();
        let joiner = create_device(DeviceRole::Client);
        assert!(may_answer(&list, &key, &joiner.device).is_ok());

        let add = |list: &mut DeviceList, device: &DeviceIdentity| {
            let entry = build_add_entry(list, &key.device.device, &key.device.sign_seed, &join_request(device, &key.account), NOW as u64).unwrap();
            list.append(&entry).unwrap();
        };
        let revoke = |list: &mut DeviceList, device: &str| {
            let entry = build_revoke_entry(list, &key.device.device, &key.device.sign_seed, device, NOW as u64, Vec::new()).unwrap();
            list.append(&entry).unwrap();
        };
        add(&mut list, &joiner);
        assert!(may_answer(&list, &key, &joiner.device).is_ok());
        revoke(&mut list, &joiner.device);
        assert_eq!(may_answer(&list, &key, &joiner.device).unwrap_err().code(), "revoked");

        let other = create_device(DeviceRole::Client);
        add(&mut list, &other);
        let stand_in = Key { device: other.clone(), ..key.clone() };
        assert!(may_answer(&list, &stand_in, "dev_new").is_ok());
        revoke(&mut list, &other.device);
        assert!(may_answer(&list, &stand_in, "dev_new").is_err());

        // A key that the account does not list, although the id is known.
        let forged = Key { device: DeviceIdentity { device: key.device.device.clone(), ..other }, ..key.clone() };
        assert_eq!(may_answer(&list, &forged, "dev_new").unwrap_err().code(), "wrong_device");
    }

    #[test]
    fn a_low_order_box_key_is_refused() {
        let Account { key, .. } = account();
        let mut request = join_request(&create_device(DeviceRole::Client), &key.account);
        assert!(joiner_box(&request).is_ok());
        request.box_key = b64u(&[0; 32]);
        assert_eq!(joiner_box(&request).unwrap_err().code(), "bad_box_key");
    }

    #[test]
    fn the_app_lends_its_key_only_for_the_account_of_this_machine() {
        let Account { key, .. } = account();
        let machine = create_device(DeviceRole::Machine);
        let handover = Handover::new(&machine.device);
        let (own, other) = (Some(key.account.as_str()), account().key);
        let refuse = |message: &Value, attached: Option<&str>, relay: Option<&str>| {
            assert!(handover.accept(message, attached, relay).is_err());
            assert!(handover.key.lock().unwrap().is_none());
        };
        refuse(&lent(&key), None, Some(RELAY));
        refuse(&lent(&key), Some(&other.account), Some(RELAY));
        refuse(&lent(&key), own, None);
        refuse(&lent(&key), own, Some("wss://other.example.test/ws"));
        let with = |field: &str, value: Value| {
            let mut message = lent(&key);
            message[field] = value;
            message
        };
        refuse(&with("key", json!(export_device(&machine))), own, Some(RELAY));
        refuse(&with("key", json!({})), own, Some(RELAY));
        refuse(&with("ckpt", json!(other.trusted)), own, Some(RELAY));

        handover.accept(&lent(&key), own, Some(RELAY)).unwrap();
        assert_eq!(handover.key.lock().unwrap().as_ref().unwrap().device, key.device);
    }

    #[test]
    fn the_trusted_list_only_goes_forward_with_the_key() {
        let Account { key, mut list } = account();
        let handover = Handover::new("dev_machine");
        handover.accept(&lent(&key), Some(&key.account), Some(RELAY)).unwrap();
        let entry = build_add_entry(
            &list, &key.device.device, &key.device.sign_seed,
            &join_request(&create_device(DeviceRole::Client), &key.account), NOW as u64,
        ).unwrap();
        list.append(&entry).unwrap();
        handover.trust(&key, &list).unwrap();
        // The app lends the same key again with what it knew before.
        handover.accept(&lent(&key), Some(&key.account), Some(RELAY)).unwrap();
        assert_eq!(handover.key.lock().unwrap().as_ref().unwrap().trusted, list.checkpoint().unwrap());
        handover.forget();
        assert!(handover.trust(&key, &list).is_err());
    }
}
