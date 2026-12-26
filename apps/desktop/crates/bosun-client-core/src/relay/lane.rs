//! A further connection of this device that only follows threads. A relay takes a limited number of them on one
//! connection, so an account with more threads needs several.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message};

use super::{
    RelayClientConfig, RelayError, RelayOutbound, RelayWireMessage, closed_by_relay, parse_relay_message,
    perform_handshake,
};

pub(super) enum LaneEvent {
    /// Ready for threads, with the number the relay named for it.
    Opened(Option<usize>),
    Failed(RelayError),
    /// A message about a thread, and the whole of it if it is an error.
    Message(RelayWireMessage, Option<Value>),
    /// It was open and has ended.
    Closed(RelayError),
}

/// Connects in the background. The connection ends when the returned sender is dropped.
pub(super) fn open(config: RelayClientConfig, events: mpsc::Sender<LaneEvent>) -> mpsc::UnboundedSender<String> {
    let (sender, mut texts) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let connect = async {
            let (mut ws, _) = tokio::time::timeout(config.handshake_timeout, connect_async(config.relay_url.as_str()))
                .await
                .map_err(|_| RelayError::Transport("Connection timed out".into()))?
                .map_err(|e| RelayError::Transport(e.to_string()))?;
            let limit = perform_handshake(&config, &mut ws).await?.4;
            Ok::<_, RelayError>((ws, limit))
        };
        let connected = tokio::select! {
            connected = connect => connected,
            _ = events.closed() => return,
        };
        let mut ws = match connected {
            Ok((ws, limit)) => {
                let _ = events.send(LaneEvent::Opened(limit)).await;
                ws
            }
            Err(err) => {
                let _ = events.send(LaneEvent::Failed(err)).await;
                return;
            }
        };
        let mut ping = tokio::time::interval(Duration::from_secs(25));
        ping.tick().await;
        let lost = |err: tokio_tungstenite::tungstenite::Error| RelayError::Transport(err.to_string());
        let end = loop {
            tokio::select! {
                _ = ping.tick() => {
                    if let Err(err) = ws.send(Message::Ping(Vec::new().into())).await {
                        break lost(err);
                    }
                }
                text = texts.recv() => {
                    let Some(text) = text else {
                        let _ = ws.close(None).await;
                        return;
                    };
                    if let Err(err) = ws.send(Message::Text(text.into())).await {
                        break lost(err);
                    }
                }
                frame = ws.next() => match frame {
                    Some(Ok(Message::Text(text))) => {
                        if let Some(event) = about_thread(text.as_str())
                            && events.send(event).await.is_err()
                        {
                            return;
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if let Err(err) = ws.send(Message::Pong(payload)).await {
                            break lost(err);
                        }
                    }
                    Some(Ok(Message::Close(frame))) => break closed_by_relay(frame),
                    Some(Ok(_)) => {}
                    Some(Err(err)) => break lost(err),
                    None => break RelayError::Transport("Relay stream ended".into()),
                },
            }
        };
        let _ = events.send(LaneEvent::Closed(end)).await;
    });
    sender
}

/// The relay sends the commands and lists of the account to each connection. The first one handles them.
fn about_thread(text: &str) -> Option<LaneEvent> {
    let message = parse_relay_message(text).ok()?;
    match message {
        RelayWireMessage::Record { .. }
        | RelayWireMessage::PageEnd { .. }
        | RelayWireMessage::Frame { .. }
        | RelayWireMessage::Meta { .. }
        | RelayWireMessage::MetaPageEnd { .. }
        | RelayWireMessage::MetaLive { .. }
        | RelayWireMessage::MetaStored { .. }
        | RelayWireMessage::MetaRejected { .. }
        | RelayWireMessage::MetaResetRequired { .. } => Some(LaneEvent::Message(message, None)),
        RelayWireMessage::Error { .. } => {
            let error: Value = serde_json::from_str(text).ok()?;
            error["thread"].is_string().then_some(LaneEvent::Message(message, Some(error)))
        }
        RelayWireMessage::Unknown(ref raw) if raw["thread"].is_string() => Some(LaneEvent::Message(message, None)),
        _ => None,
    }
}

/// The thread of a message that the relay only takes on the connection that follows the thread.
pub(super) fn thread_of(message: &RelayOutbound) -> Option<String> {
    let of = |raw: &Value| {
        let metadata = raw["t"].as_str().is_some_and(|kind| kind.starts_with("meta"));
        metadata.then(|| raw["thread"].as_str().map(str::to_owned)).flatten()
    };
    match message {
        RelayOutbound::MetaPageAck { thread, .. } | RelayOutbound::Unsub { thread, .. } => Some(thread.clone()),
        RelayOutbound::Meta { env, .. } => env["thread"].as_str().map(str::to_owned),
        RelayOutbound::Raw(raw) => of(raw),
        RelayOutbound::RawText(text) => of(&serde_json::from_str(text).ok()?),
        _ => None,
    }
}
