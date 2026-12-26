use bosun_client_core::{ClientEngine, LiveEngineConfig};
use std::time::Duration;

/// Opens a store that an engine used until now: it lets go of it a moment after it is dropped.
/// A command without an answer holds it for 15 seconds.
pub async fn reopened(config: impl Fn() -> LiveEngineConfig) -> ClientEngine {
    let started = std::time::Instant::now();
    loop {
        match ClientEngine::new_live(config()) {
            Ok(engine) => return engine,
            Err(err) if started.elapsed() > Duration::from_secs(30) => panic!("{err}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
        }
    }
}
