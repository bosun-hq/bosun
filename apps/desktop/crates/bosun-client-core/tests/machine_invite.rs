//! Inviting a machine from the desktop: what the person sees, and what the relay and the machine get.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{
    CPaceRole, PairChannel, PairChannelRole, b64u, canonical_bytes, from_b64u, from_b64u_fixed,
    pair_sas, pair_share_commitment, pairing_session_id, random_bytes, start_cpace,
};
use bosun_client_core::bosun_protocol::{
    DeviceIdentity, DeviceList, DeviceRole, build_thread_grant, commit_thread_key, create_device,
    create_local_identity_bundle, join_request, open_grant,
};
use bosun_client_core::{
    ActionOutcome, ClientAction, ClientEngine, ConnectionState, EngineError, LiveEngineConfig,
    MachineInviteStage, MemoryCredentialStore,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, accept_async, connect_async};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Default)]
struct RelayState {
    devs: Vec<Value>,
    grants: Vec<Value>,
    /// Both ends of each open room. The second is there once a machine came.
    rooms: HashMap<String, Vec<mpsc::UnboundedSender<String>>>,
    refuse_adds: usize,
    /// How long a room lives, when not five minutes.
    room_ms: Option<i64>,
}

/// A relay with one account and the pairing rooms of §11.8.
struct Harness {
    account: String,
    desktop: DeviceIdentity,
    relay: Arc<Mutex<RelayState>>,
    url: String,
    dir: tempfile::TempDir,
}

impl Harness {
    async fn new() -> Self {
        let desktop = create_device(DeviceRole::Client);
        let writer = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&writer, Some(desktop.clone()), 1_765_300_000_000)
            .unwrap();
        let account = bundle.account.clone();
        let list = DeviceList::verify(&account, &bundle.entries, None).unwrap();
        // The desktop also holds the key of a thread, which a new machine must not get.
        let nonce = b64u(&random_bytes::<16>());
        let thread =
            bosun_client_core::bosun_crypto::thread_id_of(&account, &writer.device, &nonce).unwrap();
        let key =
            commit_thread_key(&account, &thread, &nonce, "k1", random_bytes::<32>(), 0, &writer)
                .unwrap();
        let to_desktop = |grant: &Value| grant["to"] == desktop.device.as_str();
        let mut grants: Vec<Value> = bundle.grants.iter().filter(|g| to_desktop(g)).cloned().collect();
        grants.extend(
            build_thread_grant(&key, &list, &writer).unwrap().into_iter().filter(|g| to_desktop(g)),
        );
        assert_eq!(grants.len(), 2);

        let relay = Arc::new(Mutex::new(RelayState {
            devs: bundle.entries.clone(),
            grants,
            ..Default::default()
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        tokio::spawn({
            let (relay, account) = (relay.clone(), account.clone());
            async move {
                while let Ok((stream, _)) = listener.accept().await {
                    tokio::spawn(serve(stream, relay.clone(), account.clone()));
                }
            }
        });
        Self {
            account,
            desktop,
            relay,
            url,
            dir: tempfile::tempdir().unwrap(),
        }
    }

    async fn connect(&self) -> ClientEngine {
        let engine = ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(self.dir.path().to_owned()),
            credentials: Arc::new(MemoryCredentialStore::new()),
            relay_url: self.url.clone(),
            account_id: Some(self.account.clone()),
            email: Some("invite@bosun.test".into()),
            device_identity: Some(self.desktop.clone()),
            local_machine_auto_provision: false,
            ..Default::default()
        })
        .unwrap();
        engine
            .dispatch(ClientAction::ConnectLiveRelay {
                relay_url: self.url.clone(),
            })
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(8), async {
            while engine.state().connection_state != ConnectionState::Connected
                || engine.verified_devices().is_empty()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the desktop never connected");
        engine
    }

    fn list(&self) -> DeviceList {
        DeviceList::verify(&self.account, &self.relay.lock().unwrap().devs, None).unwrap()
    }

    fn granted_to(&self, device: &str) -> Vec<Value> {
        let relay = self.relay.lock().unwrap();
        relay.grants.iter().filter(|g| g["to"] == device).cloned().collect()
    }
}

async fn serve(stream: TcpStream, relay: Arc<Mutex<RelayState>>, account: String) {
    let mut ws = accept_async(stream).await.unwrap();
    let Some(Ok(Message::Text(hello))) = ws.next().await else { return };
    let hello: Value = serde_json::from_str(&hello).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    if hello["mode"] != "pair" {
        let challenge = json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": now_ms() });
        let _ = ws.send(Message::Text(challenge.to_string().into())).await;
        let _ = ws.next().await;
        let _ = tx.send(json!({ "v": 0, "t": "welcome", "device": hello["device"], "online": [] }).to_string());
    }
    let mut room = None;
    loop {
        let text = tokio::select! {
            out = rx.recv() => match out {
                Some(text) => {
                    let _ = ws.send(Message::Text(text.into())).await;
                    continue;
                }
                None => break,
            },
            incoming = ws.next() => match incoming {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => break,
            },
        };
        let msg: Value = serde_json::from_str(&text).unwrap();
        let mut state = relay.lock().unwrap();
        let reply = |value: Value| {
            let _ = tx.send(value.to_string());
        };
        let rv = msg["rv"].as_str().unwrap_or_default().to_owned();
        match msg["t"].as_str().unwrap() {
            "devs" => {
                let after = msg["after"].as_u64().unwrap_or(0);
                for entry in state.devs.iter().filter(|e| e["seq"].as_u64() > Some(after)) {
                    reply(entry.clone());
                }
                reply(json!({ "v": 0, "t": "devs_end", "account": account, "after": after, "count": 0, "next": state.devs.len(), "more": false, "head": state.devs.len() }));
            }
            "grants" => {
                for grant in state.grants.iter().filter(|g| g["to"] == hello["device"]) {
                    reply(grant.clone());
                }
                reply(json!({ "v": 0, "t": "grants_end", "count": 0, "next": 0, "more": false }));
            }
            "discs" => reply(json!({ "v": 0, "t": "discs_end", "account": account, "count": 0, "next": "", "more": false })),
            "dev" if state.refuse_adds > 0 => {
                state.refuse_adds -= 1;
                reply(json!({ "v": 0, "t": "rejected", "code": "seq_conflict" }));
            }
            "dev" => {
                reply(json!({ "v": 0, "t": "dev_appended", "account": account, "seq": msg["seq"] }));
                state.devs.push(msg);
            }
            "grant" => {
                reply(json!({ "v": 0, "t": "granted", "scope": msg["scope"], "key": msg["key"], "to": msg["to"] }));
                state.grants.push(msg);
            }
            "pair_open" => {
                assert_eq!(msg.get("proto"), None, "both sides must answer for the digits");
                state.rooms.insert(rv.clone(), vec![tx.clone()]);
                reply(json!({ "v": 0, "t": "pair_opened", "rv": rv, "expiresAt": now_ms() + state.room_ms.unwrap_or(300_000) }));
                room = Some(rv);
            }
            "pair_join" => match state.rooms.get_mut(&rv) {
                Some(ends) if ends.len() == 1 => {
                    ends.push(tx.clone());
                    for end in ends {
                        let _ = end.send(json!({ "v": 0, "t": "pair_peer", "rv": rv }).to_string());
                    }
                    room = Some(rv);
                }
                _ => reply(json!({ "v": 0, "t": "rejected", "rv": rv, "code": "rv_busy" })),
            },
            "pair_msg" => {
                for end in &state.rooms[&rv] {
                    if !end.same_channel(&tx) {
                        let _ = end.send(text.to_string());
                    }
                }
            }
            "pair_close" => break,
            _ => {}
        }
    }
    if let Some(rv) = room {
        // The room and both of its sockets end together.
        for end in relay.lock().unwrap().rooms.remove(&rv).into_iter().flatten() {
            let _ = end.send(json!({ "v": 0, "t": "error", "code": "pair_closed" }).to_string());
        }
    }
}

/// `bosun join --invite`, as far as the sponsor can see it.
struct Joiner {
    ws: Ws,
    rv: String,
    channel: PairChannel,
    digits: String,
}

async fn receive(ws: &mut Ws) -> Result<Value, String> {
    let frame = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("a relay message");
    let Some(Ok(Message::Text(text))) = frame else { return Err("closed".into()) };
    let msg: Value = serde_json::from_str(&text).unwrap();
    match msg["code"].as_str() {
        Some(code) => Err(code.to_owned()),
        None => Ok(msg),
    }
}

async fn send(ws: &mut Ws, msg: Value) {
    ws.send(Message::Text(msg.to_string().into())).await.unwrap();
}

async fn enter(url: &str, rv: &str) -> Result<Ws, String> {
    let (mut ws, _) = connect_async(url).await.unwrap();
    send(&mut ws, json!({ "v": 0, "t": "hello", "mode": "pair" })).await;
    send(&mut ws, json!({ "v": 0, "t": "pair_join", "rv": rv })).await;
    receive(&mut ws).await?;
    Ok(ws)
}

impl Joiner {
    async fn join(url: &str, rv: &str) -> Self {
        let mut ws = enter(url, rv).await.unwrap();
        let raw_rv = from_b64u_fixed::<16>(rv).unwrap();
        let ci = canonical_bytes(&json!({
            "v": 0, "t": "pair_ci", "mode": "sponsor_invite", "relay": url.trim_end_matches("/ws"),
            "rv": rv, "account": null, "joiner": null,
        }))
        .unwrap();
        let mut cpace =
            start_cpace(CPaceRole::Initiator, &[], &ci, &pairing_session_id(&raw_rv)).unwrap();
        let data = |bytes: &[u8]| json!({ "v": 0, "t": "pair_msg", "rv": rv, "data": b64u(bytes) });
        send(&mut ws, data(&pair_share_commitment(cpace.share()))).await;
        let share = receive(&mut ws).await.unwrap();
        let isk = cpace.finish(&from_b64u(share["data"].as_str().unwrap()).unwrap(), &[]).unwrap();
        send(&mut ws, data(cpace.share())).await;
        Self {
            ws,
            rv: rv.to_owned(),
            channel: PairChannel::new(isk.as_slice(), PairChannelRole::Joiner).unwrap(),
            digits: pair_sas(isk.as_slice()),
        }
    }

    async fn send(&mut self, msg: &Value) {
        let sealed = self.channel.seal(&canonical_bytes(msg).unwrap()).unwrap();
        send(&mut self.ws, json!({ "v": 0, "t": "pair_msg", "rv": self.rv, "data": b64u(&sealed) })).await;
    }

    async fn receive(&mut self) -> Result<Value, String> {
        let msg = receive(&mut self.ws).await?;
        let plain = self.channel.open(&from_b64u(msg["data"].as_str().unwrap()).unwrap()).unwrap();
        Ok(serde_json::from_slice(&plain).unwrap())
    }

    async fn request(&mut self, device: &DeviceIdentity, account: &str) {
        let request = join_request(device, account);
        self.send(&json!({
            "t": "join_request", "account": account, "device": request.device, "role": request.role,
            "sign": request.sign, "box": request.box_key, "proof": request.proof,
            "name": "build-box", "platform": "linux",
        }))
        .await;
    }
}

struct Invite<'a> {
    engine: &'a ClientEngine,
    id: String,
    locator: String,
}

impl<'a> Invite<'a> {
    async fn open(engine: &'a ClientEngine) -> Self {
        let Ok(ActionOutcome::MachineInviteCreated {
            id,
            locator,
            expires_at_ms,
            ..
        }) = engine.dispatch(ClientAction::CreateMachineInvite).await
        else {
            panic!("no invite")
        };
        let left = expires_at_ms as i64 - now_ms();
        assert!((290_000..=300_000).contains(&left), "{left}");
        Self { engine, id, locator }
    }

    async fn after(&self, seen: &str) -> Result<MachineInviteStage, String> {
        let poll = ClientAction::PollMachineInvite {
            id: self.id.clone(),
            seen: Some(seen.into()),
        };
        match tokio::time::timeout(Duration::from_secs(8), self.engine.dispatch(poll)).await.unwrap() {
            Ok(ActionOutcome::MachineInvite(stage)) => Ok(stage),
            Err(EngineError::MachineInvite { code }) => Err(code),
            other => panic!("{other:?}"),
        }
    }

    async fn answer(&self, machine: Option<&str>, accept: bool) -> Result<(), String> {
        let answer = ClientAction::AnswerMachineInvite {
            id: self.id.clone(),
            machine: machine.map(str::to_owned),
            accept,
        };
        match self.engine.dispatch(answer).await {
            Ok(_) => Ok(()),
            Err(EngineError::MachineInvite { code }) => Err(code),
            Err(other) => panic!("{other:?}"),
        }
    }
}

fn failed(code: &str) -> Result<MachineInviteStage, String> {
    Ok(MachineInviteStage::Failed { code: code.into() })
}

#[tokio::test]
async fn a_machine_joins_after_both_questions_and_gets_only_the_account_key() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let known = h.relay.lock().unwrap().devs.len();
    let invite = Invite::open(&engine).await;
    let machine = create_device(DeviceRole::Machine);
    assert_eq!(invite.answer(None, true).await, Err("invalid".into()), "there is no question yet");

    let mut joiner = Joiner::join(&h.url, &invite.locator).await;
    assert_eq!(enter(&h.url, &invite.locator).await.err(), Some("rv_busy".into()));
    assert_eq!(
        invite.after("waiting").await,
        Ok(MachineInviteStage::Digits { digits: joiner.digits.clone() })
    );
    // An answer for a machine does not count for the digits.
    assert_eq!(invite.answer(Some(&machine.device), true).await, Err("invalid".into()));
    invite.answer(None, true).await.unwrap();
    assert_eq!(invite.answer(None, true).await, Err("invalid".into()), "one answer each");

    let offer = joiner.receive().await.unwrap();
    assert_eq!((&offer["t"], &offer["account"]), (&json!("pair_offer"), &json!(h.account)));
    assert_eq!(offer["ckpt"], serde_json::to_value(h.list().checkpoint().unwrap()).unwrap());
    joiner.request(&machine, &h.account).await;
    assert_eq!(
        invite.after("digits").await,
        Ok(MachineInviteStage::Confirm {
            device: machine.device.clone(),
            name: "build-box".into(),
            platform: "linux".into(),
        })
    );
    assert_eq!(invite.answer(Some(&h.desktop.device), true).await, Err("invalid".into()));
    assert_eq!(h.relay.lock().unwrap().devs.len(), known, "nothing is added before the second yes");
    assert!(h.granted_to(&machine.device).is_empty());

    // Another device changes the list at the same moment.
    h.relay.lock().unwrap().refuse_adds = 1;
    invite.answer(Some(&machine.device), true).await.unwrap();
    assert!(matches!(
        invite.after("confirm").await,
        Ok(MachineInviteStage::Paired { device, .. }) if device == machine.device
    ));
    let done = joiner.receive().await.unwrap();
    assert_eq!(done["t"], "pair_done");
    let list = h.list();
    assert_eq!(done["ckpt"], serde_json::to_value(list.checkpoint().unwrap()).unwrap());
    list.require_active(&machine.device, Some(DeviceRole::Machine)).unwrap();
    let grants = h.granted_to(&machine.device);
    assert_eq!(grants.len(), 1);
    assert_eq!(open_grant(&grants[0], &list, &machine).unwrap().scope, h.account);
    assert!(engine.verified_devices().iter().any(|d| d.to_string().contains(&machine.device)));
    assert_eq!(joiner.receive().await, Err("pair_closed".into()));
}

#[tokio::test]
async fn a_no_to_either_question_leaves_the_machine_out() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let known = h.relay.lock().unwrap().devs.len();

    let invite = Invite::open(&engine).await;
    let mut joiner = Joiner::join(&h.url, &invite.locator).await;
    invite.after("waiting").await.unwrap();
    invite.answer(None, false).await.unwrap();
    assert_eq!(invite.after("digits").await, failed("declined"));
    // The refusal is the first thing the machine hears: it never learns the account.
    let abort = json!({ "t": "pair_abort", "reason": "declined" });
    assert_eq!(joiner.receive().await, Ok(abort.clone()));

    let invite = Invite::open(&engine).await;
    let machine = create_device(DeviceRole::Machine);
    let mut joiner = Joiner::join(&h.url, &invite.locator).await;
    invite.after("waiting").await.unwrap();
    invite.answer(None, true).await.unwrap();
    joiner.receive().await.unwrap();
    joiner.request(&machine, &h.account).await;
    invite.after("digits").await.unwrap();
    invite.answer(Some(&machine.device), false).await.unwrap();
    assert_eq!(invite.after("confirm").await, failed("declined"));
    assert_eq!(joiner.receive().await, Ok(abort));
    assert_eq!(h.relay.lock().unwrap().devs.len(), known);
    assert!(h.granted_to(&machine.device).is_empty());
}

#[tokio::test]
async fn a_dishonest_joiner_never_reaches_the_second_question() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let known = h.relay.lock().unwrap().devs.len();
    let machine = create_device(DeviceRole::Machine);
    let other = create_device(DeviceRole::Machine);
    let proofless = |d: &DeviceIdentity| {
        let request = join_request(d, &h.account);
        json!({
            "t": "join_request", "account": h.account, "device": request.device, "role": "machine",
            "sign": request.sign, "box": request.box_key, "proof": join_request(&other, &h.account).proof,
            "name": "build-box", "platform": "linux",
        })
    };
    let mut renamed = proofless(&machine);
    renamed["name"] = json!("build\u{202e}box");
    let mut chatty = proofless(&machine);
    chatty["note"] = json!("extra");
    let mut client = proofless(&machine);
    client["role"] = json!("client");
    let mut foreign = proofless(&machine);
    foreign["account"] = json!("acc_other");
    for (request, code) in [
        (client, "wrong_role"),
        (proofless(&machine), "bad_proof"),
        (renamed, "invalid"),
        (chatty, "invalid"),
        (foreign, "wrong_account"),
        (json!({ "t": "pair_abort", "reason": "declined" }), "declined"),
    ] {
        let invite = Invite::open(&engine).await;
        let mut joiner = Joiner::join(&h.url, &invite.locator).await;
        invite.after("waiting").await.unwrap();
        invite.answer(None, true).await.unwrap();
        joiner.receive().await.unwrap();
        joiner.send(&request).await;
        assert_eq!(invite.after("digits").await, failed(code), "{request}");
    }

    // A share that does not match its commitment could be chosen to make the digits equal.
    let invite = Invite::open(&engine).await;
    let mut ws = enter(&h.url, &invite.locator).await.unwrap();
    for data in [random_bytes::<32>(), random_bytes::<32>()] {
        send(&mut ws, json!({ "v": 0, "t": "pair_msg", "rv": invite.locator, "data": b64u(&data) })).await;
    }
    assert_eq!(invite.after("waiting").await, failed("bad_share"));
    assert_eq!(h.relay.lock().unwrap().devs.len(), known);
}

#[tokio::test]
async fn closing_replacing_and_signing_out_end_an_invite() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    let gone = async |invite: &Invite<'_>| {
        assert_eq!(invite.after("waiting").await, Err("cancelled".into()));
        assert_eq!(invite.answer(None, true).await, Err("cancelled".into()));
        tokio::time::timeout(Duration::from_secs(5), async {
            while h.relay.lock().unwrap().rooms.contains_key(&invite.locator) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the room stayed open");
        assert_eq!(enter(&h.url, &invite.locator).await.err(), Some("rv_busy".into()));
    };

    let replaced = Invite::open(&engine).await;
    let closed = Invite::open(&engine).await;
    gone(&replaced).await;
    // The page can only close the invite that it opened.
    let close = |id: &str| engine.dispatch(ClientAction::CancelMachineInvite { id: id.to_owned() });
    close(&replaced.id).await.unwrap();
    assert!(h.relay.lock().unwrap().rooms.contains_key(&closed.locator));
    close(&closed.id).await.unwrap();
    gone(&closed).await;

    // The person closes the dialog while the machine shows the digits.
    let compared = Invite::open(&engine).await;
    let mut joiner = Joiner::join(&h.url, &compared.locator).await;
    compared.after("waiting").await.unwrap();
    close(&compared.id).await.unwrap();
    gone(&compared).await;
    assert_eq!(joiner.receive().await.unwrap()["t"], "pair_abort");

    let left = Invite::open(&engine).await;
    engine.dispatch(ClientAction::SignOut).await.unwrap();
    gone(&left).await;
    let refused = engine.dispatch(ClientAction::CreateMachineInvite).await;
    assert!(matches!(refused, Err(EngineError::MachineInvite { code }) if code == "disconnected"));
}

#[tokio::test]
async fn an_invite_ends_when_the_relay_closes_its_room() {
    let h = Harness::new().await;
    let engine = h.connect().await;
    h.relay.lock().unwrap().room_ms = Some(400);
    let Ok(ActionOutcome::MachineInviteCreated { id, locator, .. }) =
        engine.dispatch(ClientAction::CreateMachineInvite).await
    else {
        panic!("no invite")
    };
    let invite = Invite { engine: &engine, id, locator };
    let _joiner = Joiner::join(&h.url, &invite.locator).await;
    // Also with a question open: a late yes counts for nothing.
    let mut stage = invite.after("waiting").await;
    if matches!(stage, Ok(MachineInviteStage::Digits { .. })) {
        stage = invite.after("digits").await;
    }
    assert_eq!(stage, failed("expired"));
    assert_eq!(invite.answer(None, true).await, Err("expired".into()));
}
