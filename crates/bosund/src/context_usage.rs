//! How full the context of each thread's native session is, as clients show it next to the thread.

use chrono::Utc;
use serde_json::{json, Value};
use tracing::error;

use crate::engine::EngineShared;
use crate::protocol::RuntimeId;

const MAX_PER_RUNTIME: usize = 128;

pub(crate) fn note(shared: &EngineShared, thread: &str, runtime: RuntimeId, used: u64, size: u64) {
    let usage = json!({ "runtime": runtime, "used": used, "size": size, "at": Utc::now().timestamp_millis() });
    if let Err(err) = shared.events.put_context_usage(thread, &usage) {
        error!(%thread, error = %err, "failed to save how full the context of a thread is");
    }
    shared.context_usages.lock().unwrap().insert(thread.to_owned(), usage);
}

/// Publishes what the last turn left behind.
pub(crate) fn turn_ended(shared: &EngineShared, thread: &str, started_at: i64) {
    let at = shared.context_usages.lock().unwrap().get(thread).and_then(|usage| usage["at"].as_i64());
    if at.is_some_and(|at| at >= started_at) {
        shared.discovery_notify.notify_one();
    }
}

/// Adds the readings to the runtimes of an inventory, the latest first.
pub(crate) fn describe(shared: &EngineShared, inventory: &mut Value) {
    let usages = shared.context_usages.lock().unwrap();
    for runtime in inventory["runtimes"].as_array_mut().into_iter().flatten() {
        let mut readings: Vec<Value> = usages
            .iter()
            .filter(|(_, usage)| usage["runtime"] == runtime["id"])
            .map(|(thread, usage)| {
                json!({ "threadId": thread, "used": usage["used"], "size": usage["size"], "at": usage["at"] })
            })
            .collect();
        readings.sort_by_key(|reading| std::cmp::Reverse(reading["at"].as_i64()));
        readings.truncate(MAX_PER_RUNTIME);
        if let Some(latest) = readings.first() {
            runtime["contextUsage"] = latest.clone();
            runtime["contextUsages"] = json!(readings);
        }
    }
}
