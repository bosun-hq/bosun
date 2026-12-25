//! Signing in to another server while the first one does not answer.

use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{ClientAction, ClientEngine, ConnectionState, LiveEngineConfig, MemoryCredentialStore};
use bosun_protocol::{DeviceRole, create_device, create_local_identity_bundle};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

/// A server that takes every connection, and answers the first message after `hold` with a welcome or by hanging up.
async fn relay(device: String, welcomes: bool, hold: Duration) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/v0/ws", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let device = device.clone();
            tokio::spawn(async move {
                let mut ws = accept_async(stream).await.unwrap();
                let _hello = ws.next().await;
                tokio::time::sleep(hold).await;
                if !welcomes {
                    return;
                }
                let welcome = json!({ "v": 0, "t": "welcome", "device": device, "online": [] });
                let _ = ws.send(Message::Text(welcome.to_string().into())).await;
                while let Some(Ok(_)) = ws.next().await {}
            });
        }
    });
    url
}

async fn connected(engine: &ClientEngine) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while engine.state().connection_state != ConnectionState::Connected {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("connected");
}

#[tokio::test]
async fn a_server_that_was_left_cannot_undo_the_connection_to_the_new_one() {
    let client = create_device(DeviceRole::Client);
    let machine = create_device(DeviceRole::Machine);
    let account = create_local_identity_bundle(&machine, Some(client.clone()), 1_765_000_000_000).unwrap().account;
    let dir = tempfile::tempdir().unwrap();
    // The old server takes the connection and gives up on it after the new one has answered.
    let old = relay(client.device.clone(), false, Duration::from_millis(400)).await;
    let new = relay(client.device.clone(), true, Duration::ZERO).await;
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: old.clone(),
        account_id: Some(account),
        device_identity: Some(client),
        ..Default::default()
    })
    .unwrap();

    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: old }).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: new.clone() }).await.unwrap();
    connected(&engine).await;
    for _ in 0..80 {
        assert_eq!(engine.state().connection_state, ConnectionState::Connected);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // What 重试 does.
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: new }).await.unwrap();
    connected(&engine).await;
}
