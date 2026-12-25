//! Dedicated Tokio multi-threaded runtime bridge for `bosun_client_core::ClientEngine`.
//! Ensures GPUI's foreground UI thread never blocks on SQLCipher, relay I/O, or artifact hosting.

use std::sync::Arc;

use bosun_client_core::{ActionOutcome, AppState, ClientAction, ClientEngine, EngineError};

/// Owns a background Tokio multi-threaded runtime and exposes non-blocking `ClientEngine` dispatch.
#[derive(Clone)]
pub struct RuntimeBridge {
    runtime: Arc<tokio::runtime::Runtime>,
    engine: ClientEngine,
}

impl RuntimeBridge {
    pub fn new(engine: ClientEngine) -> Result<Self, std::io::Error> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("bosun-core-rt")
            .enable_all()
            .build()?;
        Ok(Self {
            runtime: Arc::new(runtime),
            engine,
        })
    }

    pub fn engine(&self) -> &ClientEngine {
        &self.engine
    }

    /// Runs a short future on the owned Tokio runtime (used for binding loopback listeners).
    pub fn block_on<F: std::future::Future>(&self, fut: F) -> F::Output {
        self.runtime.block_on(fut)
    }

    /// Takes up work without an account again, in the background.
    pub fn resume_local_use(&self) {
        let engine = self.engine.clone();
        self.runtime
            .spawn(async move { engine.resume_local_use().await });
    }

    /// Keeps the daemon of this computer answering while the app is open.
    pub fn watch_local_machine(&self) {
        let engine = self.engine.clone();
        self.runtime.spawn(async move { engine.watch_local_machine().await });
    }

    /// Spawns an `AppState` watch-channel forwarder that feeds an `async_channel::Receiver<AppState>`
    /// consumable directly inside `cx.spawn(...)` on the GPUI foreground thread.
    pub fn subscribe_state(&self) -> async_channel::Receiver<AppState> {
        let (tx, rx) = async_channel::unbounded();
        let mut watch_rx = self.engine.subscribe_watch();
        self.runtime.spawn(async move {
            while watch_rx.changed().await.is_ok() {
                let snapshot = watch_rx.borrow_and_update().clone();
                if tx.send(snapshot).await.is_err() {
                    break;
                }
            }
        });
        rx
    }

    /// Fire-and-forget dispatch of a `ClientAction` on the background Tokio runtime.
    pub fn dispatch(&self, action: ClientAction) {
        let engine = self.engine.clone();
        self.runtime.spawn(async move {
            if let Err(err) = engine.dispatch(action).await {
                tracing::warn!("bosun client action failed: {err}");
            }
        });
    }

    /// Dispatches a `ClientAction` and resolves the `ActionOutcome` via an `async_channel`
    /// receiver that GPUI can await cleanly inside `cx.spawn(...)`.
    pub fn dispatch_for_result(
        &self,
        action: ClientAction,
    ) -> async_channel::Receiver<Result<ActionOutcome, EngineError>> {
        let (tx, rx) = async_channel::bounded(1);
        let engine = self.engine.clone();
        self.runtime.spawn(async move {
            let outcome = engine.dispatch(action).await;
            let _ = tx.send(outcome).await;
        });
        rx
    }
}
