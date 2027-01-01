//! The desktop client without its windows, for `tests/integration/desktop-rust-snapshots.test.ts`.
//!
//! Arguments: relay URL, account, signing seed, box secret, thread. Every line of input is `<store directory> <text>`:
//! a client with that store connects, waits until the thread shows a message with the text, and prints the thread.

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{
    ClientAction, ClientEngine, EngineError, LiveEngineConfig, LocalStoreError, MemoryCredentialStore, TimelineItemView,
};
use bosun_crypto::from_b64u_fixed;
use bosun_protocol::{DeviceRole, device_from_secrets};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [relay_url, account, seed, secret, thread] = args.as_slice() else {
        return Err("expected five arguments".into());
    };
    let device =
        device_from_secrets(DeviceRole::Client, from_b64u_fixed(seed)?, from_b64u_fixed(secret)?);
    let mut credentials: HashMap<String, Arc<MemoryCredentialStore>> = HashMap::new();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let (dir, text) = line.split_once(' ').ok_or("expected a directory and a text")?;
        let credentials = credentials.entry(dir.to_owned()).or_default();
        let open = || ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(dir.into()),
            credentials: credentials.clone(),
            relay_url: relay_url.clone(),
            account_id: Some(account.clone()),
            email: Some("view@bosun.test".into()),
            device_identity: Some(device.clone()),
            ..Default::default()
        });
        let mut opened = open();
        // The engine before this one closes its store a moment after it is dropped.
        for _ in 0..500 {
            if !matches!(opened, Err(EngineError::Store(LocalStoreError::Busy))) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
            opened = open();
        }
        let engine = opened?;
        engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: relay_url.clone() }).await?;
        let mut shown = false;
        for _ in 0..400 {
            shown = engine.all_thread_details().get(thread).is_some_and(|detail| {
                !detail.is_running
                    && detail.timeline.iter().any(|item| {
                        matches!(item, TimelineItemView::AssistantMessage { markdown, .. } if markdown == text)
                    })
            });
            if shown {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if !shown {
            return Err(format!("the thread never showed {text:?}").into());
        }
        // Metadata comes after the records.
        tokio::time::sleep(Duration::from_millis(500)).await;
        println!("{}", serde_json::to_string(&engine.all_thread_details()[thread])?);
        engine.disconnect_relay();
        drop(engine);
    }
    Ok(())
}
