//! What a device sees that opens a thread in the middle of a reply (§3.3, §4). It gets the deltas from
//! then on. The text before them comes with a snapshot of the reply every two seconds, and, for a
//! device that only has the records, with an occasional record of the unfinished reply.

use chrono::Utc;
use serde_json::{json, Map};
use std::time::Duration;

use crate::engine::EngineShared;
use crate::protocol::RecordBody;

pub(crate) const SNAPSHOT_INTERVAL: Duration = Duration::from_secs(2);
pub(crate) const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const MAX_SNAPSHOT_BYTES: usize = 64 * 1024;

/// How much of a reply has been repeated.
#[derive(Default)]
pub(crate) struct Repeated {
    snapshot: usize,
    record: usize,
}

impl Repeated {
    /// `next_idx` is the index of the item's next delta. `run` is given for replies that also get records.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn update(
        &mut self,
        shared: &EngineShared,
        thread: &str,
        item: &str,
        part: &str,
        text: &str,
        next_idx: u64,
        run: Option<&str>,
    ) {
        if text.is_empty() || text.len() > MAX_SNAPSHOT_BYTES {
            return;
        }
        let paused = text.len() == self.snapshot;
        if !paused {
            self.snapshot = text.len();
            let mut extra = Map::new();
            extra.insert("item".into(), json!(item));
            extra.insert("part".into(), json!(part));
            extra.insert("through".into(), json!(next_idx - 1));
            extra.insert("text".into(), json!(text));
            shared.emit_thread_frame(thread, "delta_snapshot", extra);
        }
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
