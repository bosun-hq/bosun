//! How full the context of each thread's native session is, and what the thread and its last turn used, as
//! clients show it next to the thread.

use chrono::Utc;
use serde_json::{json, Value};
use tracing::error;

use crate::engine::EngineShared;
use crate::protocol::RuntimeId;
use crate::usage_history::{request_cost, tier_cost, RecordedTurnUsage, RequestTokens};

const MAX_PER_RUNTIME: usize = 128;
const MAX_SPENT_PER_RUNTIME: usize = 64;

pub(crate) fn note(shared: &EngineShared, thread: &str, runtime: RuntimeId, used: u64, size: u64) {
    change(shared, thread, |usage| {
        usage["runtime"] = json!(runtime);
        usage["used"] = json!(used);
        usage["size"] = json!(size);
    });
}

fn change(shared: &EngineShared, thread: &str, edit: impl FnOnce(&mut Value)) {
    let mut usages = shared.context_usages.lock().unwrap();
    let usage = usages.entry(thread.to_owned()).or_insert_with(|| json!({}));
    edit(usage);
    usage["at"] = json!(Utc::now().timestamp_millis());
    if let Err(err) = shared.events.put_context_usage(thread, usage) {
        error!(%thread, error = %err, "failed to save what a thread uses");
    }
}

/// Adds what the agent reported while a turn ran, which `spent.ts_ms` tells apart from the turns before it.
pub(crate) fn spent(shared: &EngineShared, spent: &RecordedTurnUsage) {
    change(shared, &spent.thread_id, |usage| add_spent(usage, spent));
}

fn add_spent(usage: &mut Value, spent: &RecordedTurnUsage) {
    let cached = spent.cached_tokens.saturating_add(spent.cache_write_tokens);
    let uncached = spent.input_tokens.saturating_sub(if spent.input_includes_cached { cached } else { 0 });
    let tokens = RequestTokens {
        input: uncached,
        cache_read: spent.cached_tokens,
        cache_write_5m: spent.cache_write_tokens,
        cache_write_1h: 0,
        output: spent.output_tokens,
        fast: false,
    };
    // Only Codex reports each request by itself. A sum of requests is no long prompt.
    let cost = spent.model.as_deref().and_then(|model| match spent.runtime {
        RuntimeId::Codex => request_cost(model, &tokens),
        _ => tier_cost(model, false, &tokens),
    });
    if usage["spentRuntime"] != json!(spent.runtime) {
        // Clients show it with the runtime that the thread uses now.
        usage["spentRuntime"] = json!(spent.runtime);
        usage["turn"] = Value::Null;
    }
    let same_turn = usage["turn"]["startedAt"] == json!(spent.ts_ms);
    let sum = |before: &Value| {
        let count = |key: &str, more: u64| json!(before[key].as_u64().unwrap_or(0).saturating_add(more));
        // Without a price for one part, the cost of the whole is not known.
        let known = before.is_null() || before["costUsd"].is_number();
        json!({
            "input": count("input", uncached.saturating_add(cached)),
            "output": count("output", spent.output_tokens),
            "cached": count("cached", spent.cached_tokens),
            "costUsd": cost.filter(|_| known).map(|cost| before["costUsd"].as_f64().unwrap_or(0.0) + cost),
        })
    };
    let mut turn = sum(if same_turn { &usage["turn"] } else { &Value::Null });
    turn["startedAt"] = json!(spent.ts_ms);
    usage["total"] = sum(&usage["total"]);
    usage["turn"] = turn;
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
    let cfg = shared.config.lock().unwrap().clone();
    let usages = shared.context_usages.lock().unwrap();
    for runtime in inventory["runtimes"].as_array_mut().into_iter().flatten() {
        let mut readings: Vec<Value> = usages
            .iter()
            .filter(|(_, usage)| usage["runtime"] == runtime["id"] && usage["size"].is_u64())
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
        let allowed = runtime["id"].as_str().and_then(|id| id.parse().ok()).is_some_and(|id| cfg.is_usage_allowed(id));
        let mut spent: Vec<Value> = usages
            .iter()
            .filter(|(_, usage)| allowed && usage["spentRuntime"] == runtime["id"])
            .map(|(thread, usage)| {
                json!({ "threadId": thread, "at": usage["at"], "total": usage["total"], "turn": usage["turn"] })
            })
            .collect();
        spent.sort_by_key(|row| std::cmp::Reverse(row["at"].as_i64()));
        spent.truncate(MAX_SPENT_PER_RUNTIME);
        if !spent.is_empty() {
            runtime["threadUsages"] = json!(spent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_thread_used_adds_up_over_its_requests_and_turns() {
        let report = |ts_ms, input_tokens, model: &str| RecordedTurnUsage {
            runtime: RuntimeId::Codex,
            thread_id: "thr_1".into(),
            native_session_id: None,
            model: Some(model.into()),
            ts_ms,
            input_tokens,
            output_tokens: 10,
            cached_tokens: 40,
            cache_write_tokens: 0,
            input_includes_cached: true,
        };
        let mut usage = json!({ "runtime": "codex", "used": 1, "size": 2 });
        add_spent(&mut usage, &report(1, 100, "gpt-5.6-terra"));
        add_spent(&mut usage, &report(1, 200, "gpt-5.6-terra"));
        assert_eq!((&usage["turn"]["input"], &usage["turn"]["cached"]), (&json!(300), &json!(80)));
        let first = usage["turn"]["costUsd"].as_f64().unwrap();
        assert!(first > 0.0);
        add_spent(&mut usage, &report(2, 50, "gpt-5.6-terra"));
        assert_eq!((&usage["turn"]["input"], &usage["total"]["input"]), (&json!(50), &json!(350)));
        assert!(usage["total"]["costUsd"].as_f64().unwrap() > first);

        add_spent(&mut usage, &report(3, 1, "a-model-without-a-price"));
        add_spent(&mut usage, &report(4, 1, "gpt-5.6-terra"));
        assert!(usage["total"]["costUsd"].is_null() && usage["turn"]["costUsd"].is_number());
        assert_eq!(usage["used"], 1);
    }
}
