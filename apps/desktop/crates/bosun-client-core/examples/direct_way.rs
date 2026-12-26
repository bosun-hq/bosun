//! The signed-in desktop client on the computer of the daemon, for `tests/integration/desktop-rust-direct.test.ts`.
//!
//! Arguments: relay URL, account, signing seed, box secret, store directory, directory of the daemon's sockets.
//! Every line of input is `{"thread", "text"?, "until"}`: the client sends the text, if there is one, and waits until
//! the newest reply of the thread ends with `until`. It prints `{"sentAt", "shown": [[time, reply], …], "serverAway"}` with every
//! state of the newest reply on the way. `{"direct": [{"to", "id", "body"}, …]}` sends live messages, and `{"direct": …}` comes out for
//! each that a machine sends.

use std::io::BufRead;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{
    ClientAction, ClientEngine, ConnectionState, EncryptedFileCredentialStore, LiveEngineConfig, TimelineItemView,
};
use bosun_crypto::from_b64u_fixed;
use bosun_protocol::{DeviceRole, device_from_secrets};
use serde_json::{Value, json};

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [relay_url, account, seed, secret, store, sockets] = args.as_slice() else {
        return Err("expected six arguments".into());
    };
    let device =
        device_from_secrets(DeviceRole::Client, from_b64u_fixed(seed)?, from_b64u_fixed(secret)?);
    let store = Path::new(store);
    std::fs::create_dir_all(store)?;
    let key_file = store.join("test.key");
    std::fs::write(&key_file, [7u8; 32])?;
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(store.into()),
        credentials: Arc::new(EncryptedFileCredentialStore::open_with_key_file(store, &key_file)?),
        relay_url: relay_url.clone(),
        account_id: Some(account.clone()),
        email: Some("direct@bosun.test".into()),
        device_identity: Some(device),
        local_socket_dir: Some(sockets.into()),
        ..Default::default()
    })?;
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: relay_url.clone() }).await?;
    let mut changes = engine.subscribe_watch();
    let mut direct = engine.subscribe_direct();
    tokio::spawn(async move {
        while let Ok(event) = direct.recv().await {
            println!("{}", json!({ "direct": event }));
        }
    });
    let (lines_tx, mut lines) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = lines_tx.send(line);
        }
    });
    while let Some(line) = lines.recv().await {
        let mut request: Value = serde_json::from_str(&line)?;
        if request["direct"].is_array() {
            changes.wait_for(|state| state.machines.iter().any(|machine| machine.online)).await?;
            for id in engine.send_direct(serde_json::from_value(request["direct"].take())?).await {
                println!("{}", json!({ "direct": { "undelivered": id } }));
            }
            continue;
        }
        let (thread, until) = (request["thread"].as_str().unwrap(), request["until"].as_str().unwrap());
        let newest = || {
            let details = engine.all_thread_details();
            let detail = details.get(thread)?;
            detail.timeline.iter().rev().find_map(|item| match item {
                TimelineItemView::AssistantMessage { markdown, .. } => Some((markdown.clone(), detail.is_running)),
                _ => None,
            })
        };
        if request["text"].is_string() {
            // The composer sends nothing before that.
            let is_connected = changes.wait_for(|state| state.connection_state == ConnectionState::Connected);
            drop(tokio::time::timeout(Duration::from_secs(10), is_connected).await??);
        }
        let sent_at = now();
        if let Some(text) = request["text"].as_str() {
            let send = ClientAction::SendMessage {
                thread_id: thread.to_owned(),
                text: text.to_owned(),
                attachments: Vec::new(),
            };
            let engine = engine.clone();
            tokio::spawn(async move {
                if let Err(err) = engine.dispatch(send).await {
                    eprintln!("send: {err}");
                }
            });
        }
        let mut shown: Vec<(i64, String)> = Vec::new();
        let is_shown = async {
            loop {
                changes.borrow_and_update();
                if let Some((text, runs)) = newest() {
                    if shown.last().is_none_or(|(_, last)| *last != text) {
                        shown.push((now(), text.clone()));
                    }
                    if text.ends_with(until) && !runs {
                        return;
                    }
                }
                let _ = tokio::time::timeout(Duration::from_millis(500), changes.changed()).await;
            }
        };
        let done = tokio::time::timeout(Duration::from_secs(20), is_shown).await.is_ok();
        let server_away = changes.borrow().server_away;
        println!("{}", json!({ "sentAt": sent_at, "shown": shown, "done": done, "serverAway": server_away }));
    }
    Ok(())
}
