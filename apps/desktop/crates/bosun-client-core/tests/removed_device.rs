//! What the app does once the server closes with 4403, as it does for a device that was removed.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bosun_client_core::{
    ActionOutcome, AuthState, ClientAction, ClientEngine, ConnectionState, EngineError, LiveEngineConfig, MemoryCredentialStore,
};
use bosun_protocol::{DeviceRole, create_device, create_local_identity_bundle};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::net::TcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

/// Welcomes the first `welcomes` connections for a moment, and closes every one with 4403.
async fn relay(device: String, welcomes: usize, reason: &'static str) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/v0/ws", listener.local_addr().unwrap());
    let tries = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&tries);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut ws = accept_async(stream).await.unwrap();
            let _hello = ws.next().await;
            if count.fetch_add(1, Ordering::SeqCst) < welcomes {
                let welcome = json!({ "v": 0, "t": "welcome", "device": device, "online": [] });
                ws.send(Message::Text(welcome.to_string().into())).await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            let _ = ws.close(Some(CloseFrame { code: 4403.into(), reason: reason.into() })).await;
            while let Some(Ok(_)) = ws.next().await {}
        }
    });
    (url, tries)
}

async fn refused(welcomes: usize, reason: &'static str) {
    let (engine, _dir) = refused_app(welcomes, reason).await;
    engine.dispatch(ClientAction::DeleteAccountCopies).await.unwrap();
    let state = engine.state();
    assert_eq!(state.auth_state, AuthState::SignedOut);
    assert_eq!(state.account_refusal, None);
}

async fn refused_app(welcomes: usize, reason: &'static str) -> (ClientEngine, tempfile::TempDir) {
    let client = create_device(DeviceRole::Client);
    let machine = create_device(DeviceRole::Machine);
    let account = create_local_identity_bundle(&machine, Some(client.clone()), 1_765_000_000_000).unwrap().account;
    let dir = tempfile::tempdir().unwrap();
    let (url, tries) = relay(client.device.clone(), welcomes, reason).await;
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: url.clone(),
        account_id: Some(account),
        device_identity: Some(client),
        ..Default::default()
    })
    .unwrap();
    assert!(engine.dispatch(ClientAction::DeleteAccountCopies).await.is_err());

    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: url }).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while engine.state().account_refusal.is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the app notices");
    // Longer than the first waits between two tries.
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    let state = engine.state();
    assert_eq!(state.account_refusal.as_deref(), Some(reason));
    assert_eq!(state.connection_state, ConnectionState::Disconnected);
    assert_eq!(tries.load(Ordering::SeqCst), 1);
    // Nothing is deleted until the person asks for it.
    assert!(matches!(state.auth_state, AuthState::SignedIn { .. }));
    (engine, dir)
}

#[tokio::test]
async fn a_connected_app_stops_when_its_device_is_removed() {
    refused(1, "revoked").await;
}

#[tokio::test]
async fn an_app_that_was_removed_while_it_was_away_does_not_try_again() {
    refused(0, "revoked").await;
}

#[tokio::test]
async fn a_closed_account_is_told_apart_from_a_removed_device() {
    refused(0, "disabled").await;
}

/// Signs in to another account. Its server does not answer, so this gets no further than the question.
fn sign_in_elsewhere(engine: &ClientEngine) -> tokio::task::JoinHandle<Result<ActionOutcome, EngineError>> {
    let engine = engine.clone();
    tokio::spawn(async move {
        engine
            .dispatch(ClientAction::RecoverAccountWithCode {
                service_url: "http://127.0.0.1:9".into(),
                account_id: format!("acc_{}", "b".repeat(26)),
                recovery_code: "unused".to_owned().into(),
                email: Some("new@example.test".into()),
            })
            .await
    })
}

async fn question(engine: &ClientEngine) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while engine.state().settings.account_switch.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the app asks");
    assert_eq!(engine.state().settings.account_switch.unwrap().to, "new@example.test");
}

#[tokio::test]
async fn another_account_takes_over_after_one_confirmation() {
    let (engine, _dir) = refused_app(0, "revoked").await;

    let declined = sign_in_elsewhere(&engine);
    question(&engine).await;
    engine.dispatch(ClientAction::AnswerAccountSwitch { accept: false }).await.unwrap();
    let err = declined.await.unwrap().unwrap_err();
    assert!(matches!(err, EngineError::LocalMachine { ref code } if code == "switch_declined"), "{err:?}");
    let state = engine.state();
    assert!(matches!(state.auth_state, AuthState::SignedIn { .. }) && state.settings.account_switch.is_none());

    // The window was closed before the person answered.
    let gone = sign_in_elsewhere(&engine);
    question(&engine).await;
    gone.abort();
    assert!(gone.await.is_err());
    assert_eq!(engine.state().settings.account_switch, None);

    let accepted = sign_in_elsewhere(&engine);
    question(&engine).await;
    engine.dispatch(ClientAction::AnswerAccountSwitch { accept: true }).await.unwrap();
    assert!(accepted.await.unwrap().is_err());
    let state = engine.state();
    assert_eq!(state.auth_state, AuthState::SignedOut);
    assert_eq!((state.account_refusal, state.settings.account_switch), (None, None));
}
