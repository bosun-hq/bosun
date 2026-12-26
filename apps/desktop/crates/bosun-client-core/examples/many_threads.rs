//! The desktop client of an account with many threads, for `tests/integration/rust-daemon-many-threads.test.ts`.
//!
//! Arguments: relay URL, account, signing seed, box secret, number of threads, store directory. Waits until every
//! thread shows its title and prints how often the connection was lost. Then prints how many threads wait for the
//! person each time that number changes, until its input ends.

use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::{ClientAction, ClientEngine, ConnectionState, LiveEngineConfig, MemoryCredentialStore, ThreadBadge};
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
    let ended = tokio::task::spawn_blocking(|| std::io::copy(&mut std::io::stdin(), &mut std::io::sink()));
    let mut known = 0;
    while !ended.is_finished() {
        let state = engine.state();
        let waiting = state.threads.iter().filter(|thread| matches!(thread.badge, ThreadBadge::Waiting(_))).count();
        if waiting != known {
            println!("{}", serde_json::json!({ "waiting": waiting, "threads": state.threads.len() }));
            known = waiting;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}
