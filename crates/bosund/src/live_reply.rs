//! What a device sees that opens a thread in the middle of a reply (§3.3, §4). It gets the deltas from
//! then on. The text before them comes with a snapshot of the reply, twice a second while the reply is
//! new and every two seconds later. A device that only has the records gets an occasional record of the
//! unfinished reply.

use chrono::Utc;
use serde_json::{json, Map};
use std::time::Duration;

use crate::engine::EngineShared;
use crate::protocol::RecordBody;

pub(crate) const SNAPSHOT_INTERVAL: Duration = Duration::from_millis(500);
/// The first message of a thread is often answered before its reader has caught up.
const EARLY_TICKS: u32 = 8;
const EARLY_BYTES: usize = 8 * 1024;
const LATER_EVERY: u32 = 4;
pub(crate) const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const MAX_SNAPSHOT_BYTES: usize = 64 * 1024;

/// How much of a reply has been repeated.
#[derive(Default)]
pub(crate) struct Repeated {
    snapshot: usize,
    /// The length two seconds ago.
    before: usize,
    record: usize,
    ticks: u32,
}

impl Repeated {
    /// Called once every `SNAPSHOT_INTERVAL`. `run` is given for replies that also get records.
    pub(crate) fn update(
        &mut self,
        shared: &EngineShared,
        thread: &str,
        item: &str,
        part: &str,
        text: &str,
        run: Option<&str>,
    ) {
        self.ticks = self.ticks.saturating_add(1);
        let slow_tick = self.ticks % LATER_EVERY == 0;
        let early = self.ticks < EARLY_TICKS && text.len() <= EARLY_BYTES;
        if text.is_empty() || text.len() > MAX_SNAPSHOT_BYTES || !(slow_tick || early) {
            return;
        }
        // At first also without new text, for a reader that arrived since the last one.
        if early || text.len() != self.snapshot {
            self.snapshot = text.len();
            let mut extra = Map::new();
            extra.insert("item".into(), json!(item));
            extra.insert("part".into(), json!(part));
            extra.insert("text".into(), json!(text));
            shared.emit_thread_frame(thread, "delta_snapshot", extra);
        }
        if !slow_tick {
            return;
        }
        let paused = text.len() == std::mem::replace(&mut self.before, text.len());
        // Every record holds the whole text. Growing by half each time keeps the log within three
        // times the size of the reply.
        let due = text.len() > self.record && (paused || text.len() >= self.record + self.record / 2);
        if let Some(run) = run.filter(|_| due) {
            self.record = text.len();
            let _ = shared.emit_thread_record(
                thread,
                &RecordBody {
                    item: item.to_owned(),
                    kind: "assistant_message".to_owned(),
                    run: Some(run.to_owned()),
                    ts: Utc::now().timestamp_millis(),
                    status: "running".to_owned(),
                    data: json!({ "text": text }),
                    native: None,
                },
            );
        }
    }
}

pub(crate) fn send_heartbeat(shared: &EngineShared, thread: &str, run: &str) {
    let mut extra = Map::new();
    extra.insert("run".into(), json!(run));
    extra.insert("state".into(), json!("running"));
    shared.emit_thread_frame(thread, "heartbeat", extra);
}

/// A timer whose first tick comes after one period.
pub(crate) fn every(period: Duration) -> tokio::time::Interval {
    let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    timer
}
