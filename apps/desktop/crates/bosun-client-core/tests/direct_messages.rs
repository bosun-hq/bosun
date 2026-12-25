//! Terminals and development servers: live messages to a machine over a loopback relay, and back.

use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{
    ClientAction, ClientEngine, ConnectionState, DirectEvent, DirectRequest, LiveEngineConfig, MemoryCredentialStore,
    build_signed_command_with_checkpoint, open_signed_command,
};
use bosun_crypto::{b64u, random_bytes};
use bosun_protocol::{CommandEnvelope, DeviceIdentity, DeviceList, DeviceRole, create_device, create_local_identity_bundle};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{WebSocketStream, accept_async};

struct Setup {
    engine: ClientEngine,
    relay: WebSocketStream<TcpStream>,
    events: broadcast::Receiver<DirectEvent>,
    machine: DeviceIdentity,
    client: DeviceIdentity,
    list: DeviceList,
    _dir: tempfile::TempDir,
}

fn direct_id(kind: &str) -> String {
    format!("{kind}{}", b64u(&random_bytes::<16>()))
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

async fn send(relay: &mut WebSocketStream<TcpStream>, message: Value) {
    relay.send(Message::Text(message.to_string().into())).await.unwrap();
}

async fn setup() -> Setup {
    let client = create_device(DeviceRole::Client);
    let machine = create_device(DeviceRole::Machine);
    let bundle = create_local_identity_bundle(&machine, Some(client.clone()), 1_765_000_000_000).unwrap();
    let mut list = DeviceList::new(&bundle.account).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/v0/ws", listener.local_addr().unwrap());
    let dir = tempfile::tempdir().unwrap();
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: url.clone(),
        account_id: Some(bundle.account.clone()),
        device_identity: Some(client.clone()),
        ..Default::default()
    })
    .unwrap();
    let events = engine.subscribe_direct();
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: url }).await.unwrap();
    let (stream, _) = listener.accept().await.unwrap();
    let mut relay = accept_async(stream).await.unwrap();
    relay.next().await.unwrap().unwrap();
    send(&mut relay, json!({ "v": 0, "t": "welcome", "device": client.device, "online": [machine.device] })).await;
    for entry in &bundle.entries {
        send(&mut relay, entry.clone()).await;
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        while engine.state().connection_state != ConnectionState::Connected || engine.verified_devices().len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the app knows its devices");
    Setup { engine, relay, events, machine, client, list, _dir: dir }
}

impl Setup {
    /// The next live message the relay gets.
    async fn sent(&mut self) -> (String, Value) {
        let wait = async {
            loop {
                let Message::Text(text) = self.relay.next().await.unwrap().unwrap() else { continue };
                let packet: Value = serde_json::from_str(text.as_str()).unwrap();
                if packet["t"] == "device_direct" {
                    assert_eq!(packet.as_object().unwrap().len(), 3);
                    let cmd: CommandEnvelope = serde_json::from_value(packet["cmd"].clone()).unwrap();
                    let body = open_signed_command(&cmd, &self.client.sign_public, &self.machine).unwrap();
                    return (cmd.id, body);
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(5), wait).await.expect("a live message")
    }

    async fn answer(&mut self, from: &DeviceIdentity, id: &str, body: Value) {
        let cmd = build_signed_command_with_checkpoint(
            from, &self.client.device, &self.client.box_public, id, &body, &self.list.checkpoint().unwrap(),
        )
        .unwrap();
        send(&mut self.relay, json!({ "v": 0, "t": "device_direct", "cmd": cmd })).await;
    }

    async fn event(&mut self) -> DirectEvent {
        tokio::time::timeout(Duration::from_secs(5), self.events.recv()).await.expect("an event").unwrap()
    }

    /// `body` as this client gets it from the machine.
    fn from_machine(&self, id: String, mut body: Value) -> DirectEvent {
        body["ckpt"] = serde_json::to_value(self.list.checkpoint().unwrap()).unwrap();
        DirectEvent::Message { id, sender: self.machine.device.clone(), body }
    }
}

#[tokio::test]
async fn live_messages_go_to_the_machine_in_order_and_its_answers_come_back() {
    let mut s = setup().await;
    let ids = [direct_id("pty_"), direct_id("tun_"), direct_id("pty_")];
    let bodies = [
        json!({ "op": "terminal_open", "expiresAt": now() + 10_000 }),
        json!({ "op": "ports_list", "thread": "thr_a" }),
        json!({ "op": "terminal_input", "data": "bHM", "expiresAt": now() + 10_000 }),
    ];
    let messages: Vec<_> = ids
        .iter()
        .zip(&bodies)
        .map(|(id, body)| DirectRequest { to: s.machine.device.clone(), id: id.clone(), body: body.clone() })
        .collect();
    assert!(s.engine.send_direct(messages).await.is_empty());
    for (id, body) in ids.iter().zip(&bodies) {
        let (sent, mut received) = s.sent().await;
        let checkpoint = received.as_object_mut().unwrap().remove("ckpt").unwrap();
        assert_eq!(checkpoint, serde_json::to_value(s.list.checkpoint().unwrap()).unwrap());
        assert_eq!((&sent, &received), (id, body));
    }

    let machine = s.machine.clone();
    let output = json!({ "op": "terminal_output", "data": "aGk", "expiresAt": now() + 5_000 });
    let id = direct_id("pty_");
    s.answer(&machine, &id, output.clone()).await;
    let expected = s.from_machine(id, output);
    assert_eq!(s.event().await, expected);

    send(&mut s.relay, json!({ "v": 0, "t": "error", "code": "direct_unavailable", "id": ids[0] })).await;
    assert_eq!(s.event().await, DirectEvent::Undelivered { undelivered: ids[0].clone() });
}

#[tokio::test]
async fn only_what_a_live_message_may_be_goes_out_or_comes_in() {
    let mut s = setup().await;
    let to = s.machine.device.clone();
    let expires = now() + 10_000;
    let refused = vec![
        // No operation of a terminal, so it could be a command that needs an approval.
        DirectRequest { to: to.clone(), id: direct_id("pty_"), body: json!({ "op": "send", "text": "x" }) },
        DirectRequest { to: to.clone(), id: direct_id("cmd_"), body: json!({ "op": "terminal_open" }) },
        DirectRequest { to: to.clone(), id: "pty_short".into(), body: json!({ "op": "terminal_open" }) },
        DirectRequest { to: s.client.device.clone(), id: direct_id("pty_"), body: json!({ "op": "terminal_open" }) },
        DirectRequest {
            to,
            id: direct_id("pty_"),
            body: json!({ "op": "terminal_input", "data": "a".repeat(16 * 1024) }),
        },
    ];
    let ids: Vec<_> = refused.iter().map(|message| message.id.clone()).collect();
    assert_eq!(s.engine.send_direct(refused).await, ids);

    let machine = s.machine.clone();
    let stranger = create_device(DeviceRole::Machine);
    s.answer(&stranger, &direct_id("pty_"), json!({ "op": "terminal_output", "expiresAt": expires })).await;
    s.answer(&machine, &direct_id("pty_"), json!({ "op": "terminal_output", "expiresAt": now() - 1 })).await;
    s.answer(&machine, &direct_id("pty_"), json!({ "op": "terminal_output", "expiresAt": now() + 60_000 })).await;
    s.answer(&machine, &direct_id("pty_"), json!({ "op": "terminal_open", "expiresAt": expires })).await;
    let id = direct_id("tun_");
    let reply = json!({ "op": "port_reply", "replyTo": "tun_x" });
    s.answer(&machine, &id, reply.clone()).await;
    let expected = s.from_machine(id, reply);
    assert_eq!(s.event().await, expected);
}
