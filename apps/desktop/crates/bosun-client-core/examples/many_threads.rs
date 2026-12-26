//! The desktop client of an account with many threads, for `tests/integration/rust-daemon-many-threads.test.ts`.
//!
//! Arguments: relay URL, account, signing seed, box secret, number of threads, store directory. Waits until every
//! thread shows its title and prints how often the connection was lost.

use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{ClientAction, ClientEngine, ConnectionState, LiveEngineConfig, MemoryCredentialStore};
use bosun_crypto::from_b64u_fixed;
use bosun_protocol::{DeviceRole, device_from_secrets};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [relay_url, account, seed, secret, count, dir] = args.as_slice() else {
        return Err("expected six arguments".into());
    };
    let count: usize = count.parse()?;
    let device = device_from_secrets(DeviceRole::Client, from_b64u_fixed(seed)?, from_b64u_fixed(secret)?);
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.into()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: relay_url.clone(),
        account_id: Some(account.clone()),
        email: Some("many@bosun.test".into()),
        device_identity: Some(device),
        ..Default::default()
    })?;
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: relay_url.clone() }).await?;
    let (mut lost, mut connected, mut titled) = (0, false, 0);
    for _ in 0..1_500 {
        let state = engine.state();
        let now = state.connection_state == ConnectionState::Connected;
        lost += usize::from(connected && !now);
        connected = now;
        titled = state.threads.iter().filter(|thread| thread.title.starts_with("Thread ")).count();
        if titled >= count {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    println!("{}", serde_json::json!({ "lost": lost, "titled": titled }));
    Ok(())
}
