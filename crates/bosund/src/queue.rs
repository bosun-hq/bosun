//! Always-sendable non-blocking per-thread queue engine.
//!
//! Guarantees:
//! - `enqueue()` persists durably to SQLite and returns an instant ACK (`queue_seq`, `queue_depth`,
//!   `rev`) in <5ms, even while a runtime turn is in flight or a CLI subprocess is cold-starting.
//! - Per-thread FIFO drain loop ensures strict per-thread turn serialization while distinct
//!   threads run concurrently.
//! - Full `edit`, `remove`, `clear`, `steer` (move-to-head + interrupt/steer signal), and
//!   automatic startup crash recovery.

use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use thiserror::Error;
use tokio::sync::Notify;
use tracing::{debug, warn};

use crate::protocol::{QueueAck, QueueItem, QueueOp, QueueVia};
use crate::store::{QueueStore, StoreError};

#[derive(Debug, Error)]
pub enum QueueError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid queue op: {0}")]
    InvalidOp(String),
}

/// Outcome returned by a `TurnDispatcher` when delivering one queued item to a runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchOutcome {
    /// Turn was accepted and completed (or cleanly handed off); mark item `delivered`.
    Delivered,
    /// Runtime is temporarily unavailable or held; return item to `queued` for later drain.
    RetryLater(String),
    /// Non-retryable delivery failure; mark item `failed`.
    Failed(String),
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Pluggable execution sink that turns queued items into runtime turns and supports mid-turn steer.
pub trait TurnDispatcher: Send + Sync + 'static {
    fn dispatch_turn<'a>(
        &'a self,
        thread_id: &'a str,
        item: &'a QueueItem,
    ) -> BoxFuture<'a, DispatchOutcome>;

    /// Signals the active runtime turn (if any) to steer or interrupt so the promoted head item runs next.
    fn steer_or_interrupt<'a>(
        &'a self,
        thread_id: &'a str,
        item: &'a QueueItem,
    ) -> BoxFuture<'a, bool> {
        let _ = (thread_id, item);
        Box::pin(async { false })
    }

    /// Whether the messages of a thread wait, although nothing runs.
    fn is_held(&self, _thread_id: &str) -> bool {
        false
    }
}

struct ThreadPump {
    mutation: Arc<tokio::sync::Mutex<()>>,
    notify: Notify,
    active: AtomicBool,
}

impl ThreadPump {
    fn new() -> Self {
        Self {
            mutation: Arc::new(tokio::sync::Mutex::new(())),
            notify: Notify::new(),
            active: AtomicBool::new(false),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueOpResult {
    Enqueued(QueueAck),
    Edited(QueueItem),
    Removed(QueueItem),
    Cleared { thread_id: String, count: usize },
    Steered { item: QueueItem, signalled_live_turn: bool },
}

/// Durable, always-sendable per-thread queue coordinator.
pub struct QueueEngine {
    store: Arc<QueueStore>,
    dispatcher: Arc<dyn TurnDispatcher>,
    pumps: Mutex<HashMap<String, Arc<ThreadPump>>>,
    shutdown: Arc<AtomicBool>,
}

impl QueueEngine {
    pub fn new(store: Arc<QueueStore>, dispatcher: Arc<dyn TurnDispatcher>) -> Arc<Self> {
        Arc::new(Self {
            store,
            dispatcher,
            pumps: Mutex::new(HashMap::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn store(&self) -> &Arc<QueueStore> {
        &self.store
    }

    /// Startup crash recovery: resets any `'delivering'` rows left by a previous crash to `'queued'`
    /// and immediately wakes background FIFO drain loops for every thread with pending work.
    pub fn recover_on_startup(self: &Arc<Self>) -> Result<(usize, Vec<String>), QueueError> {
        let (reset, threads) = self.store.recover_in_flight()?;
        for thread_id in &threads {
            self.wake_pump(thread_id);
        }
        Ok((reset, threads))
    }

    /// Persists immediately and returns an instant ACK (<5ms) without blocking on any active turn.
    pub fn enqueue(
        self: &Arc<Self>,
        thread_id: &str,
        payload: &Value,
        via: QueueVia,
    ) -> Result<QueueAck, QueueError> {
        let payload_json = serde_json::to_string(payload)?;
        let ack = self.store.enqueue(thread_id, &payload_json, via)?;
        self.wake_pump(thread_id);
        Ok(ack)
    }

    /// Atomically persists an idempotent message keyed by `dedup_key` (and optional `wake_id`)
    /// and wakes the thread pump if newly enqueued or still pending.
    pub fn enqueue_idempotent(
        self: &Arc<Self>,
        thread_id: &str,
        payload: &Value,
        via: QueueVia,
        dedup_key: &str,
        wake_id: Option<&str>,
    ) -> Result<(QueueAck, bool), QueueError> {
        let payload_json = serde_json::to_string(payload)?;
        let (ack, newly_enqueued) = self.store.enqueue_idempotent(
            thread_id,
            &payload_json,
            via,
            dedup_key,
            wake_id,
        )?;
        if newly_enqueued
            || self.store.list_pending(thread_id).is_ok_and(|(_, items)| {
                items.iter().any(|i| !i.held && i.status == crate::protocol::QueueStatus::Queued)
            })
        {
            self.wake_pump(thread_id);
        }
        Ok((ack, newly_enqueued))
    }

    /// Cancels all still-queued items owned by a cancelled/paused Wake job.
    pub fn cancel_queued_for_wake(&self, wake_id: &str) -> Result<Vec<QueueItem>, QueueError> {
        Ok(self.store.cancel_queued_for_wake(wake_id)?)
    }

    pub fn edit(
        &self,
        thread_id: &str,
        item_id: &str,
        payload: &Value,
    ) -> Result<QueueItem, QueueError> {
        let payload_json = serde_json::to_string(payload)?;
        Ok(self.store.edit(thread_id, item_id, &payload_json)?)
    }

    pub fn remove(&self, thread_id: &str, item_id: &str) -> Result<QueueItem, QueueError> {
        Ok(self.store.remove(thread_id, item_id)?)
    }

    pub fn clear(&self, thread_id: &str) -> Result<usize, QueueError> {
        Ok(self.store.clear(thread_id)?)
    }

    pub fn list(&self, thread_id: &str) -> Result<(u64, Vec<QueueItem>), QueueError> {
        Ok(self.store.list_pending(thread_id)?)
    }

    pub fn depth(&self, thread_id: &str) -> Result<usize, QueueError> {
        Ok(self.store.depth(thread_id)?)
    }

    /// Promotes an existing item (or inserts a fresh payload at head) and signals the active turn
    /// to steer/interrupt so this message executes immediately next.
    pub async fn steer(
        self: &Arc<Self>,
        thread_id: &str,
        item_id: Option<&str>,
        payload: Option<&Value>,
        via: QueueVia,
    ) -> Result<(QueueItem, bool), QueueError> {
        let item = match (item_id, payload) {
            (Some(id), _) => self.store.move_to_head(thread_id, id)?,
            (None, Some(val)) => {
                let json = serde_json::to_string(val)?;
                let ack = self.store.enqueue_at_head(thread_id, &json, via)?;
                let (_, items) = self.store.list_pending(thread_id)?;
                items
                    .into_iter()
                    .find(|i| i.id == ack.id)
                    .ok_or_else(|| StoreError::QueueItemNotFound(ack.id))?
            }
            (None, None) => {
                return Err(QueueError::InvalidOp(
                    "steer requires either item_id or payload".into(),
                ));
            }
        };

        let signalled = self.dispatcher.steer_or_interrupt(thread_id, &item).await;
        self.wake_pump(thread_id);
        Ok((item, signalled))
    }

    pub async fn apply_op(self: &Arc<Self>, op: QueueOp) -> Result<QueueOpResult, QueueError> {
        match op {
            QueueOp::Enqueue {
                thread_id,
                payload,
                via,
            } => Ok(QueueOpResult::Enqueued(self.enqueue(&thread_id, &payload, via)?)),
            QueueOp::Edit {
                thread_id,
                item_id,
                payload,
            } => Ok(QueueOpResult::Edited(self.edit(&thread_id, &item_id, &payload)?)),
            QueueOp::Remove { thread_id, item_id } => {
                Ok(QueueOpResult::Removed(self.remove(&thread_id, &item_id)?))
            }
            QueueOp::Clear { thread_id } => {
                let count = self.clear(&thread_id)?;
                Ok(QueueOpResult::Cleared { thread_id, count })
            }
            QueueOp::Steer {
                thread_id,
                item_id,
                payload,
                via,
            } => {
                let (item, signalled_live_turn) = self
                    .steer(&thread_id, item_id.as_deref(), payload.as_ref(), via)
                    .await?;
                Ok(QueueOpResult::Steered {
                    item,
                    signalled_live_turn,
                })
            }
        }
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let pumps = self.pumps.lock().unwrap();
        for pump in pumps.values() {
            pump.notify.notify_one();
        }
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutdown.load(Ordering::SeqCst)
    }

    /// Whether no message is being handed to a runtime.
    pub(crate) fn is_idle(&self) -> bool {
        self.pumps.lock().unwrap().values().all(|pump| !pump.active.load(Ordering::Acquire))
    }

    fn pump(&self, thread_id: &str) -> Arc<ThreadPump> {
        self.pumps.lock().unwrap().entry(thread_id.to_owned())
            .or_insert_with(|| Arc::new(ThreadPump::new()))
            .clone()
    }

    /// Serialize signed user revisions with claims, never with the body of a turn.
    /// While steering, a finishing turn cannot be replaced by a later FIFO claim.
    pub(crate) async fn lock_mutation(&self, thread_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        Arc::clone(&self.pump(thread_id).mutation).lock_owned().await
    }

    /// Runs a turn on a held thread, past its queue. None if the thread is busy.
    pub(crate) fn dispatch_held(self: &Arc<Self>, item: QueueItem) -> Option<BoxFuture<'static, ()>> {
        let pump = self.pump(&item.thread_id);
        if self.is_shutting_down()
            || pump.active.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err()
        {
            return None;
        }
        let engine = Arc::clone(self);
        Some(Box::pin(async move {
            engine.dispatcher.dispatch_turn(&item.thread_id, &item).await;
            pump.active.store(false, Ordering::Release);
            engine.wake_pump(&item.thread_id);
        }))
    }

    /// Ensures the per-thread FIFO drain task is running and wakes it.
    pub fn wake_pump(self: &Arc<Self>, thread_id: &str) {
        if self.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let pump = self.pump(thread_id);
        pump.notify.notify_one();

        // Spawn a single drain task per thread if none is active.
        if pump
            .active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let engine = Arc::clone(self);
            let tid = thread_id.to_owned();
            let pump_ref = Arc::clone(&pump);
            tokio::spawn(async move {
                engine.drain_loop(tid, pump_ref).await;
            });
        }
    }

    async fn drain_loop(self: Arc<Self>, thread_id: String, pump: Arc<ThreadPump>) {
        loop {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            if self.dispatcher.is_held(&thread_id) {
                pump.active.store(false, Ordering::Release);
                if !self.dispatcher.is_held(&thread_id)
                    && pump.active.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok()
                {
                    continue;
                }
                return;
            }
            let claim = {
                let _guard = pump.mutation.lock().await;
                self.store.claim_next_queued(&thread_id)
            };
            let next = match claim {
                Ok(Some(item)) => item,
                Ok(None) => {
                    // Release active flag and double-check in case an enqueue raced before exit.
                    pump.active.store(false, Ordering::Release);
                    let has_more = self.store.list_pending(&thread_id).is_ok_and(|(_, rows)|
                        rows.iter().any(|r| !r.held && r.status == crate::protocol::QueueStatus::Queued));
                    if has_more
                        && !self.shutdown.load(Ordering::SeqCst)
                        && pump
                            .active
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                    {
                        continue;
                    }
                    return;
                }
                Err(err) => {
                    warn!(thread = %thread_id, error = %err, "failed to claim next queued message");
                    break;
                }
            };

            debug!(thread = %thread_id, item = %next.id, seq = next.queue_seq, "draining queued message");
            match self.dispatcher.dispatch_turn(&thread_id, &next).await {
                DispatchOutcome::Delivered => {
                    if let Err(err) = self.store.mark_delivered(&thread_id, &next.id) {
                        warn!(thread = %thread_id, item = %next.id, error = %err, "failed to mark delivered");
                    }
                }
                DispatchOutcome::RetryLater(reason) => {
                    debug!(thread = %thread_id, item = %next.id, reason = %reason, "requeueing item for retry");
                    let _ = self.store.requeue(&thread_id, &next.id);
                    // Wait briefly or until explicitly nudged before retrying.
                    tokio::select! {
                        _ = pump.notify.notified() => {}
                        _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
                    }
                }
                DispatchOutcome::Failed(reason) => {
                    warn!(thread = %thread_id, item = %next.id, reason = %reason, "marking queued item failed");
                    let _ = self.store.mark_failed(&thread_id, &next.id);
                }
            }
        }
        pump.active.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{Duration, Instant};
    use tempfile::tempdir;
    use tokio::sync::Mutex as AsyncMutex;

    struct SlowMockDispatcher {
        turn_delay: Duration,
        delivered: AsyncMutex<Vec<(String, String)>>,
        steered: AsyncMutex<Vec<String>>,
    }

    impl SlowMockDispatcher {
        fn new(turn_delay: Duration) -> Arc<Self> {
            Arc::new(Self {
                turn_delay,
                delivered: AsyncMutex::new(Vec::new()),
                steered: AsyncMutex::new(Vec::new()),
            })
        }
    }

    impl TurnDispatcher for SlowMockDispatcher {
        fn dispatch_turn<'a>(
            &'a self,
            thread_id: &'a str,
            item: &'a QueueItem,
        ) -> BoxFuture<'a, DispatchOutcome> {
            Box::pin(async move {
                tokio::time::sleep(self.turn_delay).await;
                let v: Value = serde_json::from_str(&item.payload_json).unwrap();
                let text = v["text"].as_str().unwrap_or("").to_owned();
                self.delivered.lock().await.push((thread_id.to_owned(), text));
                DispatchOutcome::Delivered
            })
        }

        fn steer_or_interrupt<'a>(
            &'a self,
            _thread_id: &'a str,
            item: &'a QueueItem,
        ) -> BoxFuture<'a, bool> {
            Box::pin(async move {
                self.steered.lock().await.push(item.id.clone());
                true
            })
        }
    }

    #[tokio::test]
    async fn always_sendable_instant_ack_and_fifo_drain_during_slow_turn() {
        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let dispatcher = SlowMockDispatcher::new(Duration::from_millis(60));
        let engine = QueueEngine::new(store, dispatcher.clone());

        // First enqueue starts a 60ms simulated turn.
        let t0 = Instant::now();
        let ack1 = engine
            .enqueue("thr_fast", &json!({"text": "msg-1"}), QueueVia::User)
            .unwrap();
        let ack2 = engine
            .enqueue("thr_fast", &json!({"text": "msg-2"}), QueueVia::User)
            .unwrap();
        let ack3 = engine
            .enqueue("thr_fast", &json!({"text": "msg-3"}), QueueVia::User)
            .unwrap();
        let elapsed = t0.elapsed();

        assert_eq!(ack1.queue_seq, 1);
        assert_eq!(ack2.queue_seq, 2);
        assert_eq!(ack3.queue_seq, 3);
        // All 3 ACKs must return far faster than a single 60ms turn!
        assert!(
            elapsed < Duration::from_millis(30),
            "enqueue blocked unexpectedly: {elapsed:?}"
        );

        // Wait for FIFO drain to finish all 3 turns.
        for _ in 0..40 {
            if engine.depth("thr_fast").unwrap() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(engine.depth("thr_fast").unwrap(), 0);

        let delivered = dispatcher.delivered.lock().await.clone();
        assert_eq!(
            delivered,
            vec![
                ("thr_fast".to_owned(), "msg-1".to_owned()),
                ("thr_fast".to_owned(), "msg-2".to_owned()),
                ("thr_fast".to_owned(), "msg-3".to_owned()),
            ]
        );
    }

    #[tokio::test]
    async fn edit_remove_clear_and_steer_promote_to_head() {
        let store = Arc::new(QueueStore::open_in_memory().unwrap());
        let dispatcher = SlowMockDispatcher::new(Duration::from_millis(120));
        let engine = QueueEngine::new(store, dispatcher.clone());

        // Msg 1 begins delivering immediately (holds the pump for 120ms).
        let _a1 = engine
            .enqueue("thr_ops", &json!({"text": "turn-1"}), QueueVia::User)
            .unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;

        let a2 = engine
            .enqueue("thr_ops", &json!({"text": "turn-2"}), QueueVia::User)
            .unwrap();
        let a3 = engine
            .enqueue("thr_ops", &json!({"text": "turn-3-drop"}), QueueVia::User)
            .unwrap();
        let a4 = engine
            .enqueue("thr_ops", &json!({"text": "turn-4-urgent"}), QueueVia::User)
            .unwrap();

        // Edit a2, remove a3, steer a4 to head!
        engine
            .edit("thr_ops", &a2.id, &json!({"text": "turn-2-edited"}))
            .unwrap();
        engine.remove("thr_ops", &a3.id).unwrap();
        let (steered_item, signalled) = engine
            .steer("thr_ops", Some(&a4.id), None, QueueVia::User)
            .await
            .unwrap();
        assert!(signalled);
        assert_eq!(steered_item.id, a4.id);

        for _ in 0..50 {
            if engine.depth("thr_ops").unwrap() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let delivered: Vec<String> = dispatcher
            .delivered
            .lock()
            .await
            .iter()
            .map(|(_, t)| t.clone())
            .collect();
        assert_eq!(
            delivered,
            vec!["turn-1", "turn-4-urgent", "turn-2-edited"]
        );

        // Verify clear works on a fresh thread.
        let store2 = Arc::new(QueueStore::open_in_memory().unwrap());
        let _ = store2.enqueue("thr_clear", r#"{"text":"x"}"#, QueueVia::User).unwrap();
        let _ = store2.enqueue("thr_clear", r#"{"text":"y"}"#, QueueVia::User).unwrap();
        assert_eq!(store2.clear("thr_clear").unwrap(), 2);
        assert_eq!(store2.depth("thr_clear").unwrap(), 0);
    }

    #[tokio::test]
    async fn crash_recovery_resumes_persisted_queue_automatically() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("queue.sqlite");
        {
            let store = QueueStore::open(&db).unwrap();
            let a1 = store.enqueue("thr_crash", r#"{"text":"recovered-1"}"#, QueueVia::User).unwrap();
            let _a2 = store.enqueue("thr_crash", r#"{"text":"recovered-2"}"#, QueueVia::User).unwrap();
            // Simulate daemon dying while delivering a1.
            let _ = store.claim_next_queued("thr_crash").unwrap().unwrap();
            assert_eq!(a1.queue_seq, 1);
        }

        let store = Arc::new(QueueStore::open(&db).unwrap());
        let dispatcher = SlowMockDispatcher::new(Duration::from_millis(10));
        let engine = QueueEngine::new(store, dispatcher.clone());
        let (reset, threads) = engine.recover_on_startup().unwrap();
        assert_eq!(reset, 1);
        assert_eq!(threads, vec!["thr_crash".to_owned()]);

        for _ in 0..30 {
            if engine.depth("thr_crash").unwrap() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let delivered: Vec<String> = dispatcher
            .delivered
            .lock()
            .await
            .iter()
            .map(|(_, t)| t.clone())
            .collect();
        assert_eq!(delivered, vec!["recovered-1", "recovered-2"]);
    }
}
