//! Live messages between this app and a machine: terminals (protocol §5.12) and the servers that agents
//! started (§5.8). They are signed and sealed here, and the page reads what is in them. Nothing keeps
//! them: one that finds no way is reported and gone.

use super::*;
use bosun_protocol::parse_command_envelope;

const MAX_DIRECT_BYTES: usize = 16 * 1024;
/// How long a terminal message is good for.
const TERMINAL_FRAME_MS: i64 = 10_000;
const TERMINAL_REQUESTS: &[&str] = &["terminal_open", "terminal_input", "terminal_resize", "terminal_close"];
const TERMINAL_REPLIES: &[&str] = &["terminal_output", "terminal_exit"];
const PORT_REQUESTS: &[&str] = &["ports_list", "port_open", "port_stop", "port_stream"];
const PORT_REPLIES: &[&str] = &["port_reply", "port_stream"];

#[derive(Debug, Clone, Deserialize)]
pub struct DirectRequest {
    pub to: String,
    pub id: String,
    pub body: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum DirectEvent {
    /// A verified message from a machine.
    Message { id: String, sender: String, body: Value },
    /// The machine could not be reached with this message.
    Undelivered { undelivered: String },
}

fn is_of(kind: &str, id: &str) -> bool {
    id.strip_prefix(kind).is_some_and(|rest| from_b64u_fixed::<16>(rest).is_ok())
}

fn may_carry(id: &str, body: &Value, terminal: &[&str], port: &[&str]) -> bool {
    let op = body["op"].as_str().unwrap_or_default();
    (is_of("pty_", id) && terminal.contains(&op)) || (is_of("tun_", id) && port.contains(&op))
}

fn seal(d: &EngineData, message: &DirectRequest) -> Option<Value> {
    if !may_carry(&message.id, &message.body, TERMINAL_REQUESTS, PORT_REQUESTS) {
        return None;
    }
    let list = d.device_list.as_ref()?;
    list.require_active(&d.identity.device, Some(DeviceRole::Client)).ok()?;
    let machine = list.require_active(&message.to, Some(DeviceRole::Machine)).ok()?;
    let checkpoint = list.checkpoint().ok()?;
    let cmd = build_signed_command_with_checkpoint(
        &d.identity, &message.to, &machine.box_pub, &message.id, &message.body, &checkpoint,
    )
    .ok()?;
    let packet = json!({ "v": 0, "t": "device_direct", "cmd": cmd });
    (packet.to_string().len() <= MAX_DIRECT_BYTES).then_some(packet)
}

fn open(d: &EngineData, packet: &Value, now: i64) -> Option<DirectEvent> {
    if packet.to_string().len() > MAX_DIRECT_BYTES {
        return None;
    }
    let cmd = parse_command_envelope(&packet["cmd"]).ok()?;
    if cmd.to != d.identity.device {
        return None;
    }
    let list = d.device_list.as_ref()?;
    let sender = list.require_active(&cmd.from, Some(DeviceRole::Machine)).ok()?;
    let body = open_signed_command(&cmd, &sender.sign, &d.identity).ok()?;
    let checkpoint = serde_json::from_value(body.get("ckpt")?.clone()).ok()?;
    list.verify_checkpoint(&checkpoint).ok()?;
    if !may_carry(&cmd.id, &body, TERMINAL_REPLIES, PORT_REPLIES) {
        return None;
    }
    if cmd.id.starts_with("pty_") {
        let left = body["expiresAt"].as_i64()?.checked_sub(now)?;
        if left <= 0 || left > TERMINAL_FRAME_MS {
            return None;
        }
    }
    Some(DirectEvent::Message { id: cmd.id, sender: cmd.from, body })
}

impl ClientEngine {
    /// What comes from machines from now on.
    pub fn subscribe_direct(&self) -> broadcast::Receiver<DirectEvent> {
        self.inner.direct.subscribe()
    }

    /// Sends in this order, and returns the ids of the messages that did not go out.
    pub async fn send_direct(&self, messages: Vec<DirectRequest>) -> Vec<String> {
        let (relay, sealed) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let relay = d
                .relay_handle
                .clone()
                .filter(|_| !d.local_device_revoked && d.state.connection_state == ConnectionState::Connected);
            let sealed: Vec<_> = messages.into_iter().map(|message| (seal(&d, &message), message.id)).collect();
            (relay, sealed)
        };
        let mut unsent = Vec::new();
        for (packet, id) in sealed {
            let sent = match (&relay, packet) {
                (Some(relay), Some(packet)) => relay.send(RelayOutbound::Raw(packet)).await.is_ok(),
                _ => false,
            };
            if !sent {
                unsent.push(id);
            }
        }
        unsent
    }

    /// Takes a live message, or the notice that one was not delivered. They come often and change
    /// nothing in the state, so no window is told about a change.
    pub(super) fn take_direct(&self, from: &RelayHandle, message: &RelayWireMessage) -> bool {
        let event = match message {
            RelayWireMessage::Unknown(packet) if packet["t"] == "device_direct" => {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                if !d.relay_handle.as_ref().is_some_and(|current| current.is_same(from)) {
                    return true;
                }
                open(&d, packet, now_ms())
            }
            RelayWireMessage::Error { id: Some(id), .. } if is_of("pty_", id) || is_of("tun_", id) => {
                Some(DirectEvent::Undelivered { undelivered: id.clone() })
            }
            _ => return false,
        };
        if let Some(event) = event {
            let _ = self.inner.direct.send(event);
        }
        true
    }
}
