//! Classifies how a Claude turn failed, matching `failureFromAssistantError`, `failureFromResult` in
//! `apps/bosund/src/adapters/claude/map.ts` and `parseResetTime` in `inventory/reset-text.ts`.

use chrono::{DateTime, Datelike, Days, Local, LocalResult, NaiveDate, TimeZone};
use serde_json::Value;

use super::is_claude_auth_error_code;
use crate::runtimes::codex::failure::{public_detail, session_loss};
use crate::runtimes::SessionLoss;
use crate::thread_ops::{FailureClass, LimitWindow, LimitWindowKindWire, RunFailure};

const LIMIT_REACHED: &str = "Runtime usage limit reached";

/// The window of a rejected `rate_limit_event`.
#[derive(Debug, Clone)]
pub(super) struct Rejected {
    window: LimitWindow,
    reset_at: Option<i64>,
}

impl Rejected {
    pub(super) fn read(info: &Value) -> Option<Self> {
        // Extra usage pays for the turn once the window is full.
        let paid = matches!(info["overageStatus"].as_str(), Some("allowed" | "allowed_warning"));
        if info["status"] != "rejected" || paid || info["isUsingOverage"] == true {
            return None;
        }
        let bucket = info["rateLimitType"].as_str();
        let kind = match bucket {
            Some("five_hour") => LimitWindowKindWire::FiveHour,
            Some(name) if name.starts_with("seven_day") => LimitWindowKindWire::Weekly,
            _ => LimitWindowKindWire::Unknown,
        };
        let reset_at = (kind != LimitWindowKindWire::Unknown)
            .then(|| super::parse_reset_ms(info.get("resetsAt")))
            .flatten();
        let bucket = bucket.filter(|b| !b.is_empty() && b.len() <= 128).map(str::to_owned);
        Some(Self { window: LimitWindow { kind, minutes: None, bucket, slot: None }, reset_at })
    }
}

fn limit(retryable: bool, rejected: Option<&Rejected>, text: &str) -> RunFailure {
    let window = rejected.map(|r| r.window.clone()).unwrap_or(LimitWindow {
        kind: LimitWindowKindWire::Unknown,
        minutes: None,
        bucket: None,
        slot: None,
    });
    let account_wide = account_limit(text) || window.kind != LimitWindowKindWire::Unknown;
    let reset_at = rejected.and_then(|r| r.reset_at).or_else(|| {
        (retryable && account_wide).then(|| parse_reset_time(text, Local::now())).flatten()
    });
    RunFailure::usage_limit(retryable, LIMIT_REACHED, window, "unknown", reset_at)
}

fn account_limit(text: &str) -> bool {
    let lower = text.to_ascii_lowercase().replace('’', "'");
    ["you've hit your ", "you have hit your "].iter().any(|start| {
        lower.split(start).skip(1).any(|rest| {
            ["limit", "weekly limit", "usage limit", "session limit"].iter().any(|l| rest.starts_with(l))
        })
    })
}

/// Whether an error result only says that calls stayed refused because nothing could check them. Claude knew of it and
/// still answered in full.
pub(super) fn only_unchecked(result: &Value) -> bool {
    result["subtype"] == "success"
        && result["api_error_status"].is_null()
        && result["result"].as_str().is_some_and(|text| !text.is_empty())
        && result["errors"].as_array().is_some_and(|errors| {
            !errors.is_empty()
                && errors.iter().all(|e| e.as_str().is_some_and(|e| e.ends_with("[auto_mode_unchecked]")))
        })
}

/// How the turn ended, from everything the CLI reported before it closed its output.
#[derive(Default)]
pub(super) struct Ending {
    pub rejected: Option<Rejected>,
    /// `error` and text of an `assistant` message that only reports a failed request.
    pub assistant_error: Option<(String, String)>,
    pub result: Option<Value>,
    /// The model answered or used a tool, so the request was not refused up front.
    pub executed: bool,
}

impl Ending {
    /// A result without an error also settles an error that Claude recovered from.
    pub(super) fn is_clean(&self) -> bool {
        self.result.as_ref().is_some_and(|r| {
            (r["is_error"] != true || (only_unchecked(r) && self.assistant_error.is_none()))
                && !r["subtype"].as_str().is_some_and(|s| s.starts_with("error"))
        }) && self.rejected.is_none()
    }

    /// The CLI ended without a word about the turn.
    pub(super) fn is_silent(&self) -> bool {
        self.result.is_none() && self.rejected.is_none() && self.assistant_error.is_none() && !self.executed
    }

    fn result_text(&self) -> String {
        let Some(result) = &self.result else { return String::new() };
        let errors: Vec<&str> =
            result["errors"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        result["result"].as_str().filter(|s| !s.is_empty()).map_or_else(|| errors.join("\n"), str::to_owned)
    }

    pub(super) fn text(&self) -> String {
        let assistant = self.assistant_error.as_ref().map_or("", |(_, text)| text);
        let result = self.result_text();
        [assistant, result.as_str()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
    }

    /// The CLI refused to continue the session before the model saw the message.
    pub(super) fn session_loss(&self) -> Option<SessionLoss> {
        if self.startup_failure() == Some("resume_target_not_found") {
            return Some(SessionLoss::ResumeFailed);
        }
        let refused = self.assistant_error.as_ref()
            .is_none_or(|(code, _)| matches!(code.as_str(), "invalid_request" | "model_not_found"));
        (!self.executed && self.rejected.is_none() && refused).then(|| session_loss(&self.text(), None)).flatten()
    }

    /// Why the CLI could not start at all.
    fn startup_failure(&self) -> Option<&str> {
        self.result.as_ref()?["startup_failure_reason"].as_str()
    }

    pub(super) fn is_auth(&self) -> bool {
        self.assistant_error.as_ref().is_some_and(|(code, _)| is_claude_auth_error_code(code))
            || (self.result.as_ref().is_some_and(|r| r["is_error"] == true && !only_unchecked(r))
                && super::is_claude_auth_error_text(&self.result_text()))
    }

    pub(super) fn failure(&self) -> RunFailure {
        let text = self.text();
        let known = self.rejected.as_ref();
        let explain = |class, retryable, fallback: &str| {
            let detail = self.assistant_error.as_ref().map(|(_, t)| t.clone()).filter(|t| !t.is_empty())
                .unwrap_or_else(|| self.result_text());
            RunFailure::generic(class, retryable, public_detail(&detail).unwrap_or_else(|| fallback.to_owned()))
        };
        if self.is_auth() {
            return explain(FailureClass::RuntimeUnavailable, false, "Not logged in · Please run /login");
        }
        if let Some((code, _)) = &self.assistant_error {
            return match code.as_str() {
                "billing_error" => limit(false, None, &text),
                "rate_limit" => limit(true, known, &text),
                "overloaded" | "server_error" => {
                    explain(FailureClass::ProviderError, true, "Claude provider failed")
                }
                "invalid_request" | "model_not_found" => {
                    explain(FailureClass::ValidationError, false, "Claude rejected the request")
                }
                "max_output_tokens" => {
                    explain(FailureClass::ProviderError, false, "Claude reached the output token limit")
                }
                _ => explain(FailureClass::Unknown, false, "Claude reported an error"),
            };
        }
        let Some(result) = &self.result else {
            return match known {
                Some(_) => limit(true, known, &text),
                None => RunFailure::generic(
                    FailureClass::TransportError, true, "Claude stopped before the turn ended",
                ),
            };
        };
        if let Some(reason) = self.startup_failure() {
            let fallback = format!("Claude Code could not start ({reason})");
            return explain(FailureClass::RuntimeUnavailable, false, &fallback);
        }
        let subtype = result["subtype"].as_str().unwrap_or("success");
        if subtype == "error_max_budget_usd" {
            return limit(false, None, &text);
        }
        let lower = text.to_ascii_lowercase();
        if known.is_some()
            || account_limit(&text)
            || ["session limit", "rate limit reached", "rate limit exceeded"].iter().any(|m| lower.contains(m))
        {
            return limit(true, known, &text);
        }
        let retryable = matches!(subtype, "success" | "error_during_execution");
        // The errors of an aborted request are the CLI's own diagnostics.
        if subtype == "success" {
            explain(FailureClass::ProviderError, retryable, "Claude returned an error result")
        } else {
            RunFailure::generic(FailureClass::ProviderError, retryable, "Claude returned an error result")
        }
    }
}

/// Reset time from text such as "You've hit your limit · resets 6pm (Asia/Tokyo)". The CLI writes
/// the machine's own time, so the zone in parentheses is the local one.
fn parse_reset_time(text: &str, now: DateTime<Local>) -> Option<i64> {
    if let Some(digits) = text.split('|').skip(1).find_map(|rest| {
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        matches!(digits.len(), 10 | 13).then_some(digits)
    }) {
        let n: i64 = digits.parse().ok()?;
        return Some(if digits.len() == 10 { n * 1000 } else { n });
    }
    let lower = text.to_ascii_lowercase();
    let at = lower.find("reset")?;
    let mut rest = lower[at + 5..].trim_start_matches('s').trim_start();
    if let Some(span) = rest.strip_prefix("in ") {
        return duration_ms(span).map(|ms| now.timestamp_millis() + ms);
    }
    for skip in ["at ", "on "] {
        rest = rest.strip_prefix(skip).unwrap_or(rest).trim_start();
    }
    let mut date = None;
    if rest.starts_with(|c: char| c.is_ascii_alphabetic()) {
        const MONTHS: [&str; 12] =
            ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        let month = MONTHS.iter().position(|m| rest.starts_with(m))? as u32 + 1;
        rest = rest.trim_start_matches(|c: char| c.is_ascii_alphabetic() || c == '.').trim_start();
        let (day, after) = number(rest)?;
        rest = after;
        for suffix in ["st", "nd", "rd", "th"] {
            rest = rest.strip_prefix(suffix).unwrap_or(rest);
        }
        rest = rest.trim_start_matches(',').trim_start();
        rest = rest.strip_prefix("at ").unwrap_or(rest).trim_start();
        date = Some((month, day));
    }
    let (mut hour, after) = number(rest)?;
    rest = after;
    let mut minute = None;
    if let Some(after) = rest.strip_prefix(':') {
        let (value, after) = number(after)?;
        minute = Some(value);
        rest = after;
    }
    let half = rest.trim_start().replace('.', "");
    if half.starts_with("am") || half.starts_with("pm") {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12 + if half.starts_with('p') { 12 } else { 0 };
    } else if minute.is_none() {
        // A bare number is too ambiguous to wait for.
        return None;
    }
    let clock = |day: NaiveDate| {
        let naive = day.and_hms_opt(hour, minute.unwrap_or(0), 0)?;
        match Local.from_local_datetime(&naive) {
            LocalResult::Single(at) | LocalResult::Ambiguous(at, _) => Some(at),
            LocalResult::None => Local.from_local_datetime(&(naive + chrono::Duration::hours(1))).earliest(),
        }
    };
    let today = now.date_naive();
    let candidate = match date {
        Some((month, day)) => {
            let on = |year| NaiveDate::from_ymd_opt(year, month, day).and_then(clock);
            on(today.year()).filter(|at| *at >= now - chrono::Duration::days(1)).or_else(|| on(today.year() + 1))?
        }
        None => clock(today).filter(|at| *at > now).or_else(|| clock(today.checked_add_days(Days::new(1))?))?,
    };
    Some(candidate.timestamp_millis())
}

fn number(text: &str) -> Option<(u32, &str)> {
    let end = text.find(|c: char| !c.is_ascii_digit()).unwrap_or(text.len());
    Some((text[..end].parse().ok().filter(|n| *n < 100)?, &text[end..]))
}

fn duration_ms(mut text: &str) -> Option<i64> {
    let mut total = 0;
    while let Some((n, rest)) = number(text) {
        let rest = rest.trim_start();
        let unit = match rest.chars().next() {
            Some('d') => 86_400_000,
            Some('h') => 3_600_000,
            Some('m') => 60_000,
            _ => break,
        };
        total += i64::from(n) * unit;
        text = rest.trim_start_matches(|c: char| c.is_ascii_alphabetic()).trim_start();
    }
    (total > 0).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ending(error: &str, text: &str) -> RunFailure {
        Ending { assistant_error: Some((error.into(), text.into())), ..Default::default() }.failure()
    }

    #[test]
    fn classifies_failures_like_the_typescript_daemon() {
        use FailureClass::*;
        for (code, class, retryable) in [
            ("authentication_failed", RuntimeUnavailable, false),
            ("billing_error", UsageLimit, false),
            ("rate_limit", UsageLimit, true),
            ("overloaded", ProviderError, true),
            ("model_not_found", ValidationError, false),
            ("max_output_tokens", ProviderError, false),
            ("unknown", Unknown, false),
        ] {
            let failure = ending(code, "x");
            assert_eq!((failure.class, failure.retryable), (class, retryable), "{code}");
        }
        let result = |v: Value| Ending { result: Some(v), ..Default::default() };
        let turns = result(json!({ "subtype": "error_max_turns", "is_error": true, "errors": ["/x"] })).failure();
        assert_eq!((turns.class, turns.retryable, turns.message.as_str()),
            (ProviderError, false, "Claude returned an error result"));
        let limited = result(json!({ "subtype": "success", "is_error": true,
            "result": "You've hit your weekly limit · resets 6pm (Asia/Tokyo)" })).failure();
        assert_eq!(limited.class, UsageLimit);
        assert!(limited.reset_at.flatten().is_some());
        assert_eq!(Ending::default().failure().class, TransportError);
    }

    #[test]
    fn a_call_that_nothing_could_check_does_not_fail_an_answer() {
        const UNCHECKED: &str = "Auto mode could not check some actions Claude tried: Bash. [auto_mode_unchecked]";
        let result = |change: Value| {
            let mut result = json!({ "subtype": "success", "is_error": true, "api_error_status": null,
                "result": "Please run /login on the server", "errors": [UNCHECKED] });
            result.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            Ending { result: Some(result), ..Default::default() }
        };
        let answered = result(json!({}));
        assert!(answered.is_clean() && !answered.is_auth());
        for change in [
            json!({ "result": "" }),
            json!({ "errors": [] }),
            json!({ "errors": [UNCHECKED, "aborted"] }),
            json!({ "api_error_status": 529 }),
            json!({ "subtype": "error_during_execution" }),
        ] {
            assert!(!result(change.clone()).is_clean(), "{change}");
        }
        let assistant_error = Some(("overloaded".to_owned(), "x".to_owned()));
        assert!(!Ending { assistant_error, ..result(json!({})) }.is_clean());
    }

    #[test]
    fn a_rejected_window_names_itself_in_the_failure() {
        let info = json!({ "status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_900_000_000 });
        let failure = Ending { rejected: Rejected::read(&info), ..Default::default() }.failure();
        assert_eq!(serde_json::to_value(failure).unwrap(), json!({ "class": "usage_limit", "retryable": true,
            "message": LIMIT_REACHED, "window": { "kind": "five_hour", "bucket": "five_hour" },
            "account": "unknown", "resetAt": 1_900_000_000_000_i64 }));
        assert!(Rejected::read(&json!({ "status": "allowed_warning" })).is_none());
        assert!(Rejected::read(&json!({ "status": "rejected", "overageStatus": "allowed" })).is_none());
        assert!(Rejected::read(&json!({ "status": "rejected", "overageStatus": "rejected" })).is_some());
    }

    #[test]
    fn a_missing_session_is_lost_only_before_the_model_answers() {
        let mut end = Ending {
            result: Some(json!({ "subtype": "error_during_execution", "is_error": true,
                "errors": ["No conversation found with session ID: 1"] })),
            ..Default::default()
        };
        assert_eq!(end.session_loss(), Some(SessionLoss::ResumeFailed));
        end.executed = true;
        assert_eq!(end.session_loss(), None);
    }

    #[test]
    fn reads_the_reset_time_from_limit_text() {
        let now = Local.with_ymd_and_hms(2026, 12, 30, 15, 30, 0).unwrap();
        let read = |text: &str| parse_reset_time(text, now).map(|ms| Local.timestamp_millis_opt(ms).unwrap().naive_local().to_string());
        assert_eq!(read("resets 6pm (X/Y)").as_deref(), Some("2026-12-30 18:00:00"));
        assert_eq!(read("resets at 9:15 am").as_deref(), Some("2026-12-31 09:15:00"));
        assert_eq!(read("resets Jan 2nd, 9am").as_deref(), Some("2027-01-02 09:00:00"));
        assert_eq!(read("resets in 1h 30m").as_deref(), Some("2026-12-30 17:00:00"));
        assert_eq!(parse_reset_time("limit reached|1900000000", now), Some(1_900_000_000_000));
        assert_eq!(read("resets 6"), None);
    }
}
