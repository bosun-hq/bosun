//! What is left of each agent's plan: how readings are merged, and when an agent is asked again.

use std::collections::HashMap;

use chrono::Utc;
use serde_json::{json, Value};

use crate::engine::{current_active_accounts, record_live_limits_for_discovery, EngineShared};
use crate::protocol::{LimitWindowKind, RuntimeId, RuntimeLimitSummary, RuntimeQuotaGroup, RuntimeQuotaWindow};

/// Two sources round the reset of one window differently.
const SAME_RESET_MS: i64 = 60_000;
const INTERVAL_MS: i64 = 10 * 60_000;
/// Agents that do not report their use with a turn are asked after it, but not more often than this.
const AFTER_TURN_MS: i64 = 30_000;
const RETRY_MS: [i64; 3] = [5_000, 15_000, 60_000];

#[derive(Default)]
struct Asked {
    at: i64,
    next: i64,
    failures: usize,
    asking: bool,
    turn_at: i64,
}

/// Uses the wall clock, so a computer that slept asks soon after it wakes.
#[derive(Default)]
pub(crate) struct QuotaClock(HashMap<RuntimeId, Asked>);

impl QuotaClock {
    pub(crate) fn asked(&mut self, runtime: RuntimeId, now: i64) {
        let entry = self.0.entry(runtime).or_default();
        entry.at = now;
        entry.asking = true;
        entry.next = now + INTERVAL_MS;
    }

    /// `resets` are those of the windows it answered with: after one, the number is a new one.
    pub(crate) fn answered(&mut self, runtime: RuntimeId, ok: bool, resets: &[i64], now: i64) {
        let entry = self.0.entry(runtime).or_default();
        entry.asking = false;
        if ok {
            entry.failures = 0;
            let reset = resets.iter().copied().filter(|&at| at > now).min().map(|at| at + 2_000);
            entry.next = reset.unwrap_or(i64::MAX).min(now + INTERVAL_MS);
            if entry.turn_at > entry.at {
                entry.next = entry.next.min(entry.at + AFTER_TURN_MS);
            }
        } else {
            entry.next = now + RETRY_MS.get(entry.failures).copied().unwrap_or(INTERVAL_MS);
            entry.failures += 1;
        }
    }

    pub(crate) fn turn_ended(&mut self, runtime: RuntimeId, now: i64) {
        if let Some(entry) = self.0.get_mut(&runtime) {
            entry.turn_at = now;
            entry.next = entry.next.min(now.max(entry.at + AFTER_TURN_MS));
        }
    }

    /// An agent that was never asked is not due: the first question belongs to the start.
    pub(crate) fn due(&self, runtime: RuntimeId, now: i64) -> bool {
        self.0.get(&runtime).is_some_and(|entry| {
            let set_back = now < entry.at;
            if entry.asking { set_back || now - entry.at >= INTERVAL_MS } else { set_back || now >= entry.next }
        })
    }

    pub(crate) fn asking(&self, runtime: RuntimeId) -> bool {
        self.0.get(&runtime).is_some_and(|entry| entry.asking)
    }
}

/// Why the last reading of a quota failed (`runtimes[].quotaError`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaErrorReason {
    Network,
    Timeout,
    /// The agent's CLI did not start, or reported an error of its own.
    Failed,
    Unreadable,
    /// Reading the quota cost tokens, so it is no longer read.
    Stopped,
}

impl QuotaErrorReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Timeout => "timeout",
            Self::Failed => "failed",
            Self::Unreadable => "unreadable",
            Self::Stopped => "stopped",
        }
    }

    fn saved(text: &str) -> Self {
        [Self::Network, Self::Timeout, Self::Unreadable, Self::Stopped]
            .into_iter()
            .find(|reason| reason.as_str() == text)
            .unwrap_or(Self::Failed)
    }

    /// From an error in the CLI's own words. It never says that the person is signed out.
    pub(crate) fn of_message(message: &str) -> Self {
        const TIMEOUT: [&str; 4] = ["timed out", "timeout", "deadline exceeded", "etimedout"];
        const NETWORK: [&str; 10] = [
            "network", "no such host", "dial tcp", "enotfound", "econn", "enetunreach", "eai_again",
            "connection refused", "connection reset", "unreachable",
        ];
        let message = message.to_ascii_lowercase();
        let has = |words: &[&str]| words.iter().any(|word| message.contains(word));
        if has(&TIMEOUT) {
            Self::Timeout
        } else if has(&NETWORK) {
            Self::Network
        } else {
            Self::Failed
        }
    }
}

/// Codex and Claude do not say why they gave no quota.
pub(crate) fn asked(shared: &EngineShared, runtime: RuntimeId, answered: Option<bool>) {
    let store = &shared.usage_store;
    let saved = if answered == Some(false) {
        store.record_quota_error(runtime, QuotaErrorReason::Failed.as_str(), Utc::now().timestamp_millis())
    } else {
        store.clear_quota_error(runtime)
    };
    if let Err(err) = saved {
        tracing::warn!(runtime = %runtime, error = %err, "the state of the quota was not saved");
    }
    shared.discovery_notify.notify_one();
}

/// Tells clients that the numbers of an agent are older than its last, failed reading, and why it failed.
pub(crate) fn describe(shared: &EngineShared, inventory: &mut Value) {
    for row in inventory["runtimes"].as_array_mut().into_iter().flatten() {
        let Some(runtime) = row["id"].as_str().and_then(|id| id.parse::<RuntimeId>().ok()) else { continue };
        if row["login"] == "logged_out"
            || row.get("buildState").is_some()
            || !shared.config.lock().unwrap().is_usage_allowed(runtime)
        {
            continue;
        }
        let Ok(Some(known)) = shared.usage_store.load_quota(runtime) else { continue };
        let (Some(error), Some(at)) = (known.last_error, known.last_error_at) else { continue };
        let windows = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let newest = windows(&row["limits"])
            .into_iter()
            .chain(windows(&row["quotaGroups"]).iter().flat_map(|group| windows(&group["windows"])))
            .filter_map(|window| window["observedAt"].as_i64())
            .max();
        // A turn can report the numbers after a failed reading.
        if newest.is_none_or(|newest| newest <= at) {
            row["quotaError"] = json!({ "reason": QuotaErrorReason::saved(&error).as_str(), "at": at });
        }
    }
}

fn same_reset(a: Option<i64>, b: Option<i64>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if (a - b).abs() <= SAME_RESET_MS)
}

/// Merges what a turn reported about one window. A report can leave out the number, the reset or the length of the window.
fn merge_report(limits: &mut Vec<RuntimeLimitSummary>, mut report: RuntimeLimitSummary, now: i64) {
    let has = |kind| limits.iter().any(|limit: &RuntimeLimitSummary| limit.window == kind);
    report.window = match report.window {
        LimitWindowKind::Primary if has(LimitWindowKind::FiveHour) => LimitWindowKind::FiveHour,
        LimitWindowKind::Primary | LimitWindowKind::Secondary if has(LimitWindowKind::Weekly) => LimitWindowKind::Weekly,
        window => window,
    };
    if report.limited && report.window != LimitWindowKind::Unknown {
        // This window explains why the account was stopped.
        limits.retain(|limit| limit.window != LimitWindowKind::Unknown);
    }
    let Some(slot) = limits.iter_mut().find(|limit| limit.window == report.window) else {
        if report.remaining.is_some() || report.limited {
            limits.push(report);
        }
        return;
    };
    let current = slot.reset_at.is_some_and(|reset| reset > now)
        && (report.reset_at.is_none() || same_reset(slot.reset_at, report.reset_at));
    if current {
        report.reset_at = report.reset_at.or(slot.reset_at);
        if report.remaining.is_none() {
            report.remaining = slot.remaining;
            // The number is as old as it was.
            report.observed_at = if report.limited { report.observed_at } else { slot.observed_at };
        }
    }
    *slot = report;
    limits.retain(|limit| limit.remaining.is_some() || limit.limited);
}

/// Saves what a turn reported. Windows of two accounts never mix.
pub(crate) fn turn_reported(shared: &EngineShared, runtime: RuntimeId, account: Option<&str>, report: RuntimeLimitSummary) {
    let _one_at_a_time = shared.quota_clock.lock().unwrap();
    let now = Utc::now().timestamp_millis();
    let known = shared.usage_store.load_bound_limits(runtime).unwrap_or_default();
    // A session of an earlier sign-in, or one that cannot tell its account, must not replace the current account's numbers.
    if known.account_id.is_some()
        && known.account_id.as_deref() != account
        && (account.is_none() || current_active_accounts(shared).get(&runtime) == known.account_id.as_ref())
    {
        return;
    }
    let mut limits = if known.account_id.as_deref() == account { known.limits } else { Vec::new() };
    merge_report(&mut limits, report, now);
    save(shared, runtime, account, &limits, now);
}

/// Codex reports all it knows with a turn, except that an account is no longer stopped.
pub(crate) fn turn_ended(shared: &EngineShared, runtime: RuntimeId) {
    let mut clock = shared.quota_clock.lock().unwrap();
    let stopped = || {
        let limits = shared.usage_store.load_bound_limits(runtime).unwrap_or_default().limits;
        limits.iter().any(|limit| limit.window == LimitWindowKind::Unknown)
    };
    if runtime != RuntimeId::Codex || stopped() {
        clock.turn_ended(runtime, Utc::now().timestamp_millis());
    }
}

/// Saves an agent's own answer, which names every window that applies.
pub(crate) fn agent_answered(
    shared: &EngineShared,
    runtime: RuntimeId,
    account: Option<&str>,
    limits: &[RuntimeLimitSummary],
    at: i64,
) -> bool {
    let _one_at_a_time = shared.quota_clock.lock().unwrap();
    let known = shared.usage_store.load_bound_limits(runtime).unwrap_or_default();
    let mut limits = limits.to_vec();
    if runtime == RuntimeId::Claude && known.account_id.as_deref() == account {
        // Claude's answer measures use. That it refused a request a moment ago still holds.
        for limit in &mut limits {
            limit.limited |= known.limits.iter().any(|old| {
                old.window == limit.window && old.limited && same_reset(old.reset_at, limit.reset_at)
            });
        }
    }
    save(shared, runtime, account, &limits, at)
}

fn save(shared: &EngineShared, runtime: RuntimeId, account: Option<&str>, limits: &[RuntimeLimitSummary], at: i64) -> bool {
    let saved = shared.usage_store.save_bound_limits(runtime, account, limits, at).is_ok();
    if saved {
        record_live_limits_for_discovery(shared, runtime, account, limits);
        shared.discovery_notify.notify_one();
    }
    saved
}

/// Clients prefer groups over `limits`, so the account's own group has to carry the newest numbers too.
pub(crate) fn update_account_group(groups: &mut Vec<RuntimeQuotaGroup>, limits: &[RuntimeLimitSummary]) {
    if groups.is_empty() || limits.is_empty() {
        return;
    }
    groups.retain(|group| group.key != "default");
    let windows = limits.iter().map(|limit| RuntimeQuotaWindow {
        window: limit.window,
        remaining: limit.remaining,
        reset_at: limit.reset_at,
        observed_at: limit.observed_at,
        limited: limit.limited,
        not_started: None,
    });
    groups.insert(0, RuntimeQuotaGroup { key: "default".to_owned(), label: None, windows: windows.collect() });
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;
    const RESET: i64 = NOW + 3_600_000;

    fn limit(window: LimitWindowKind, remaining: Option<f64>, reset_at: Option<i64>, limited: bool) -> RuntimeLimitSummary {
        RuntimeLimitSummary { window, remaining, reset_at, observed_at: Some(NOW), limited }
    }

    #[test]
    fn a_report_without_a_number_keeps_the_known_one() {
        let known = RuntimeLimitSummary { observed_at: Some(NOW - 60_000), ..limit(LimitWindowKind::FiveHour, Some(0.4), Some(RESET), false) };
        let mut limits = vec![known.clone()];
        // Claude says only "allowed", with the reset in whole seconds.
        merge_report(&mut limits, limit(LimitWindowKind::FiveHour, None, Some(RESET - 400), false), NOW);
        assert_eq!((limits[0].remaining, limits[0].observed_at), (known.remaining, known.observed_at));

        merge_report(&mut limits, limit(LimitWindowKind::FiveHour, None, Some(RESET), true), NOW);
        assert!(limits[0].limited);

        // The number of a window that ended says nothing about the next one.
        merge_report(&mut limits, limit(LimitWindowKind::FiveHour, None, Some(RESET + 18_000_000), false), RESET + 1);
        assert_eq!(limits, []);
    }

    #[test]
    fn a_report_without_a_length_goes_to_the_window_it_means() {
        let mut limits = vec![
            limit(LimitWindowKind::FiveHour, Some(0.9), Some(RESET), false),
            limit(LimitWindowKind::Weekly, Some(0.8), Some(RESET * 2), false),
        ];
        merge_report(&mut limits, limit(LimitWindowKind::Primary, Some(0.7), None, false), NOW);
        merge_report(&mut limits, limit(LimitWindowKind::Secondary, Some(0.6), None, false), NOW);
        let shown: Vec<_> = limits.iter().map(|l| (l.window, l.remaining, l.reset_at)).collect();
        assert_eq!(shown, [
            (LimitWindowKind::FiveHour, Some(0.7), Some(RESET)),
            (LimitWindowKind::Weekly, Some(0.6), Some(RESET * 2)),
        ]);

        // A plan with only a weekly window reports it first.
        limits.remove(0);
        merge_report(&mut limits, limit(LimitWindowKind::Primary, Some(0.5), None, false), NOW);
        assert_eq!(limits.iter().map(|l| (l.window, l.remaining)).collect::<Vec<_>>(), [(LimitWindowKind::Weekly, Some(0.5))]);
    }

    #[test]
    fn a_failure_is_named_from_the_words_of_the_cli() {
        use QuotaErrorReason::*;
        for (said, reason) in [
            ("Get \"https://example.test\": dial tcp: lookup example.test: no such host", Network),
            ("connect ECONNREFUSED 127.0.0.1:443", Network),
            ("dial tcp 10.0.0.1:443: i/o timeout", Timeout),
            ("context deadline exceeded", Timeout),
            ("panic: index out of range", Failed),
        ] {
            assert_eq!(QuotaErrorReason::of_message(said), reason, "{said}");
        }
        for reason in [Network, Timeout, Failed, Unreadable, Stopped] {
            assert_eq!(QuotaErrorReason::saved(reason.as_str()), reason);
        }
        // An earlier version saved the words of the CLI.
        assert_eq!(QuotaErrorReason::saved("agy usage command exited with Some(1)"), Failed);
    }

    #[test]
    fn the_accounts_group_shows_the_newest_numbers() {
        let old = limit(LimitWindowKind::Weekly, Some(0.9), Some(RESET), false);
        let mut groups = Vec::new();
        update_account_group(&mut groups, std::slice::from_ref(&old));
        assert!(groups.is_empty());
        groups.push(RuntimeQuotaGroup { key: "default".into(), label: None, windows: Vec::new() });
        groups.push(RuntimeQuotaGroup { key: "opus".into(), label: Some("Opus".into()), windows: Vec::new() });
        update_account_group(&mut groups, &[limit(LimitWindowKind::Weekly, Some(0.3), Some(RESET), true)]);
        assert_eq!(groups.iter().map(|group| group.key.as_str()).collect::<Vec<_>>(), ["default", "opus"]);
        assert_eq!((groups[0].windows[0].remaining, groups[0].windows[0].limited), (Some(0.3), true));
    }

    #[test]
    fn the_clock_retries_soon_and_asks_again_after_a_reset_a_turn_and_sleep() {
        let codex = RuntimeId::Codex;
        let mut clock = QuotaClock::default();
        assert!(!clock.due(codex, NOW));
        clock.asked(codex, NOW);
        assert!(!clock.due(codex, NOW + 1_000));
        clock.answered(codex, false, &[], NOW + 1_000);
        assert!(clock.due(codex, NOW + 6_000));
        clock.answered(codex, false, &[], NOW);
        assert!(!clock.due(codex, NOW + 14_000));

        clock.answered(codex, true, &[NOW + 5_000, NOW - 5_000], NOW);
        assert!(!clock.due(codex, NOW + 5_000));
        assert!(clock.due(codex, NOW + 7_000));

        clock.answered(codex, true, &[], NOW);
        clock.turn_ended(codex, NOW + 1_000);
        assert!(!clock.due(codex, NOW + 1_000));
        assert!(clock.due(codex, NOW + AFTER_TURN_MS));

        clock.asked(codex, NOW + 1_000);
        clock.answered(codex, true, &[], NOW);
        assert!(!clock.due(codex, NOW + INTERVAL_MS - 1));
        // Asleep for a night, or the clock was set back.
        assert!(clock.due(codex, NOW + 8 * 3_600_000));
        assert!(clock.due(codex, NOW - 3_600_000));
    }
}
