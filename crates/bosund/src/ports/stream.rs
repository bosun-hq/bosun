//! One tunnelled TCP connection (protocol §5.8 "Stream"). Each side has one data frame on the way at a time.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::wire::{Frame, FrameKind, MAX_FRAME_BYTES};
use crate::crypto::b64u;

const IDLE: Duration = Duration::from_secs(30);
const RECENT_IDS: usize = 8;

pub(super) enum Command {
    Frame(Frame),
    /// The relay could not deliver the message with this id.
    Undelivered(String),
    Close { notify: bool },
}

pub(super) struct StreamHooks {
    /// Whether the client still may use the listener.
    pub authorized: Box<dyn Fn() -> bool + Send + Sync>,
    /// Sends a frame with these fields to the client and gives its id.
    pub send: Box<dyn Fn(Value) -> Option<String> + Send + Sync>,
}

struct Sender {
    hooks: Arc<StreamHooks>,
    seq: u64,
    recent: Vec<String>,
}

impl Sender {
    fn emit(&mut self, mut payload: Value) -> bool {
        payload["seq"] = json!(self.seq);
        self.seq += 1;
        let Some(id) = (self.hooks.send)(payload) else { return false };
        self.recent.push(id);
        if self.recent.len() > RECENT_IDS {
            self.recent.remove(0);
        }
        true
    }
}

/// Runs until either side closes. `reply_id` is the message that announced the stream.
pub(super) async fn run(socket: TcpStream, reply_id: String, lifetime: Duration, hooks: StreamHooks, mut commands: mpsc::UnboundedReceiver<Command>) {
    let hooks = Arc::new(hooks);
    let mut out = Sender { hooks: Arc::clone(&hooks), seq: 0, recent: vec![reply_id] };
    if pump(socket, lifetime, &mut out, &mut commands).await {
        out.emit(json!({ "kind": "close" }));
    }
}

/// Whether the client is to be told that the stream closed.
async fn pump(socket: TcpStream, lifetime: Duration, out: &mut Sender, commands: &mut mpsc::UnboundedReceiver<Command>) -> bool {
    let hooks = Arc::clone(&out.hooks);
    let end = Instant::now() + lifetime;
    let mut idle = Instant::now() + IDLE;
    let (mut reader, mut writer) = socket.into_split();
    let mut buffer = vec![0u8; MAX_FRAME_BYTES];
    let mut expected = 0u64;
    let mut credit: Option<u64> = None;
    let mut writing: Option<(u64, Vec<u8>, usize)> = None;
    let (mut sent_fin, mut received_fin) = (false, false);
    loop {
        if sent_fin && received_fin && credit.is_none() {
            return false;
        }
        tokio::select! {
            biased;
            command = commands.recv() => match command {
                None => return false,
                Some(Command::Close { notify }) => return notify,
                Some(Command::Undelivered(id)) => {
                    if out.recent.contains(&id) {
                        return false;
                    }
                }
                Some(Command::Frame(frame)) => {
                    if !(hooks.authorized)() {
                        return false;
                    }
                    if frame.seq < expected {
                        continue;
                    }
                    if frame.seq != expected {
                        return true;
                    }
                    expected += 1;
                    match frame.kind {
                        FrameKind::Data(bytes) => {
                            if received_fin || writing.is_some() {
                                return true;
                            }
                            writing = Some((frame.seq, bytes, 0));
                        }
                        FrameKind::Ack(seq) => {
                            if credit != Some(seq) {
                                return true;
                            }
                            credit = None;
                            idle = Instant::now() + IDLE;
                        }
                        FrameKind::Fin => {
                            if received_fin || writing.is_some() {
                                return true;
                            }
                            received_fin = true;
                            // The other side may have closed the connection already.
                            let _ = writer.shutdown().await;
                        }
                        FrameKind::Close => return false,
                    }
                }
            },
            () = tokio::time::sleep_until(end.min(idle)) => return (hooks.authorized)(),
            written = async { let (_, bytes, at) = writing.as_ref().unwrap(); writer.write(&bytes[*at..]).await }, if writing.is_some() => {
                let Ok(written) = written else { return (hooks.authorized)() };
                let (seq, bytes, at) = writing.as_mut().unwrap();
                *at += written;
                if *at < bytes.len() {
                    continue;
                }
                let seq = *seq;
                writing = None;
                idle = Instant::now() + IDLE;
                if !(hooks.authorized)() || !out.emit(json!({ "kind": "ack", "ack": seq })) {
                    return false;
                }
            }
            read = reader.read(&mut buffer), if credit.is_none() && !sent_fin => {
                let Ok(read) = read else { return (hooks.authorized)() };
                if !(hooks.authorized)() {
                    return false;
                }
                let payload = if read == 0 {
                    sent_fin = true;
                    json!({ "kind": "fin" })
                } else {
                    credit = Some(out.seq);
                    idle = Instant::now() + IDLE;
                    json!({ "kind": "data", "data": b64u(&buffer[..read]) })
                };
                if !out.emit(payload) {
                    return false;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn a_large_response_waits_for_each_ack_and_ends_with_fin() {
        let response: Vec<u8> = (0..1024 * 1024).map(|index| 65 + (index % 26) as u8).collect();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (mut upstream, _) = listener.accept().await.unwrap();
        let body = response.clone();
        let server = tokio::spawn(async move {
            let mut request = Vec::new();
            upstream.read_to_end(&mut request).await.unwrap();
            upstream.write_all(&body).await.unwrap();
            request
        });
        let (sent, mut frames) = mpsc::unbounded_channel();
        let (commands, receiver) = mpsc::unbounded_channel();
        let hooks = StreamHooks {
            authorized: Box::new(|| true),
            send: Box::new(move |frame| {
                let id = frame["seq"].to_string();
                sent.send(frame).ok().map(|()| id)
            }),
        };
        let task = tokio::spawn(run(socket, "reply".into(), Duration::from_secs(20), hooks, receiver));
        let give = |seq, kind| commands.send(Command::Frame(Frame { seq, kind })).ok().unwrap();
        give(0, FrameKind::Data(b"GET /".to_vec()));
        assert_eq!(frames.recv().await.unwrap(), json!({ "kind": "ack", "ack": 0, "seq": 0 }));
        give(1, FrameKind::Fin);
        let (mut got, mut seq) = (Vec::new(), 2);
        let mut frame = frames.recv().await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(frames.try_recv().is_err());
        while frame["kind"] == "data" {
            let bytes = crate::crypto::from_b64u(frame["data"].as_str().unwrap()).unwrap();
            assert!(bytes.len() <= MAX_FRAME_BYTES);
            got.extend(bytes);
            give(seq, FrameKind::Ack(frame["seq"].as_u64().unwrap()));
            seq += 1;
            frame = frames.recv().await.unwrap();
        }
        assert_eq!(frame["kind"], "fin");
        assert!(got == response);
        assert_eq!(server.await.unwrap(), b"GET /");
        task.await.unwrap();
        assert!(frames.recv().await.is_none());
    }
}
