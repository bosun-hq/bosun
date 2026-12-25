//! The closed bodies of `tun_` messages (`packages/protocol/src/ports.ts`, `packages/identity/src/ports.ts`).

use serde_json::{json, Map, Value};

use crate::crypto::{build_command, from_b64u, open_command, DeviceIdentity, DeviceRole};
use crate::identity_ext::{is_direct_handle, is_direct_id, parse_checkpoint, parse_command_envelope, DeviceList, MAX_DIRECT_BYTES, MAX_SAFE_INTEGER};

pub(super) const MAX_FRAME_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum FrameKind {
    Data(Vec<u8>),
    Ack(u64),
    Fin,
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Frame {
    pub seq: u64,
    pub kind: FrameKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Request {
    Open,
    Stop,
    PreviewStart,
    PreviewConnect,
    PreviewClose,
}

impl Request {
    pub(super) fn is_preview(self) -> bool {
        matches!(self, Self::PreviewStart | Self::PreviewConnect | Self::PreviewClose)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Body {
    List,
    /// A list that also names the process of each listener.
    Details,
    /// `target` is a listener handle, or a preview id for the two operations on a lease.
    Request { request: Request, target: String, expires_at: i64 },
    Stream { listener: String, stream: String, frame: Frame },
}

pub(super) enum Opened {
    Message { id: String, sender: String, thread: String, body: Body },
    /// A signed frame with a wrong form, which ends its stream.
    BadFrame { sender: String, thread: String, listener: String, stream: String },
}

fn uint(value: &Value) -> Option<u64> {
    value.as_u64().filter(|value| *value <= MAX_SAFE_INTEGER)
}

fn handle(value: &Value) -> Option<String> {
    value.as_str().filter(|value| is_direct_handle(value)).map(str::to_owned)
}

fn is_thread(value: &str) -> bool {
    let id = value.strip_prefix("thr_").unwrap_or_default();
    id.len() == 26 && id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// The body without what only a client accepts. The checkpoint is checked by the caller.
fn parse(body: &Map<String, Value>) -> Option<(String, Body)> {
    let thread = body.get("thread")?.as_str().filter(|thread| is_thread(thread))?.to_owned();
    let exact = |more: &[&str]| {
        body.len() == more.len() + 3 && ["op", "ckpt", "thread"].iter().chain(more).all(|key| body.contains_key(*key))
    };
    let op = body.get("op")?.as_str()?;
    let request = match op {
        "ports_list" if exact(&["details"]) => return (body["details"] == true).then_some((thread, Body::Details)),
        "ports_list" => return exact(&[]).then_some((thread, Body::List)),
        "port_stream" => {
            let kind = body.get("kind")?.as_str()?;
            let fields = ["listener", "stream", "seq", "kind"];
            let kind = match kind {
                "data" if exact(&[&fields[..], &["data"]].concat()) => {
                    let data = body["data"].as_str().filter(|data| data.len() <= (MAX_FRAME_BYTES * 4).div_ceil(3))?;
                    let bytes = from_b64u(data).ok()?;
                    FrameKind::Data(Some(bytes).filter(|bytes| (1..=MAX_FRAME_BYTES).contains(&bytes.len()))?)
                }
                "ack" if exact(&[&fields[..], &["ack"]].concat()) => FrameKind::Ack(uint(&body["ack"])?),
                "fin" if exact(&fields) => FrameKind::Fin,
                "close" if exact(&fields) => FrameKind::Close,
                _ => return None,
            };
            let frame = Frame { seq: uint(&body["seq"])?, kind };
            return Some((thread, Body::Stream { listener: handle(&body["listener"])?, stream: handle(&body["stream"])?, frame }));
        }
        "port_open" => Request::Open,
        "port_stop" => Request::Stop,
        "port_preview_start" => Request::PreviewStart,
        "port_preview_connect" => Request::PreviewConnect,
        "port_preview_close" => Request::PreviewClose,
        _ => return None,
    };
    let target = if matches!(request, Request::PreviewConnect | Request::PreviewClose) { "preview" } else { "listener" };
    if !exact(&[target, "expiresAt"]) {
        return None;
    }
    let expires_at = i64::try_from(uint(&body["expiresAt"])?).ok()?;
    Some((thread, Body::Request { request, target: handle(&body[target])?, expires_at }))
}

/// Checks signature, roles and checkpoint. `None` for everything that gets no answer.
pub(super) fn open(raw: &Value, list: &mut DeviceList, me: &DeviceIdentity) -> Option<Opened> {
    let packet = raw.as_object()?;
    if packet.len() != 3 || packet.get("v")? != 0 || packet.get("t")? != "device_direct" || raw.to_string().len() > MAX_DIRECT_BYTES {
        return None;
    }
    let cmd = parse_command_envelope(packet.get("cmd")?).ok()?;
    if cmd.to != me.device || !is_direct_id(&cmd.id) {
        return None;
    }
    let sender = list.require_active(&cmd.from, None).ok()?.clone();
    if sender.role != DeviceRole::Client || list.require_active(&me.device, None).ok()?.role != DeviceRole::Machine {
        return None;
    }
    let signed: Value = open_command(&cmd, &sender.sign, me).ok()?;
    let body = signed.as_object()?;
    let parsed = parse(body);
    if parsed.is_none() && body.get("op")? != "port_stream" {
        return None;
    }
    list.accept_checkpoint(&parse_checkpoint(body.get("ckpt")?).ok()?).ok()?;
    Some(match parsed {
        Some((thread, body)) => Opened::Message { id: cmd.id, sender: sender.device, thread, body },
        None => {
            let text = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
            Opened::BadFrame { sender: sender.device, thread: text("thread"), listener: text("listener"), stream: text("stream") }
        }
    })
}

pub(super) fn build(list: &DeviceList, me: &DeviceIdentity, to: &str, mut body: Value, id: &str) -> Option<String> {
    list.require_open().ok()?;
    list.require_active(&me.device, None).ok()?;
    let recipient = list.require_active(to, Some(DeviceRole::Client)).ok()?;
    body["ckpt"] = serde_json::to_value(list.checkpoint().ok()?).ok()?;
    let cmd = build_command(me, to, &recipient.box_pub, id, &body, None, None).ok()?;
    let text = json!({ "v": 0, "t": "device_direct", "cmd": cmd }).to_string();
    (text.len() <= MAX_DIRECT_BYTES).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bodies_are_closed() {
        let handle = crate::terminal::terminal_handle();
        let thread = format!("thr_{}", "a".repeat(26));
        let read = |body: Value| parse(body.as_object().unwrap()).map(|(_, body)| body);
        assert_eq!(read(json!({ "op": "ports_list", "ckpt": {}, "thread": thread })), Some(Body::List));
        assert_eq!(read(json!({ "op": "ports_list", "ckpt": {}, "thread": thread, "port": 80 })), None);
        assert_eq!(read(json!({ "op": "ports_list", "ckpt": {}, "thread": thread, "details": true })), Some(Body::Details));
        assert_eq!(read(json!({ "op": "ports_list", "ckpt": {}, "thread": thread, "details": 1 })), None);
        assert_eq!(read(json!({ "op": "ports_list", "ckpt": {}, "thread": "thr_1" })), None);
        let open = json!({ "op": "port_open", "ckpt": {}, "thread": thread, "listener": handle, "expiresAt": 5 });
        assert_eq!(read(open.clone()), Some(Body::Request { request: Request::Open, target: handle.clone(), expires_at: 5 }));
        let mut address = open.clone();
        address["host"] = json!("127.0.0.1");
        assert_eq!(read(address), None);
        let mut lease = open;
        lease["op"] = json!("port_preview_connect");
        assert_eq!(read(lease), None);
        let frame = |more: Value| {
            let mut body = json!({ "op": "port_stream", "ckpt": {}, "thread": thread, "listener": handle, "stream": handle, "seq": 1 });
            body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            read(body)
        };
        assert!(frame(json!({ "kind": "fin" })).is_some());
        assert!(frame(json!({ "kind": "fin", "ack": 1 })).is_none());
        assert!(frame(json!({ "kind": "data", "data": "" })).is_none());
        assert!(frame(json!({ "kind": "data", "data": crate::crypto::b64u(&[1; MAX_FRAME_BYTES]) })).is_some());
        assert!(frame(json!({ "kind": "data", "data": crate::crypto::b64u(&[1; MAX_FRAME_BYTES + 1]) })).is_none());
    }
}
