//! Classifies what `codex app-server` reports as an error, matching `classify` in
//! `apps/bosund/src/adapters/codex/records.ts`, `codex/limits.ts` and `adapters/session-failure.ts`.

use serde_json::{json, Value};
use std::time::Duration;

use super::CodexRpc;
use crate::protocol::RuntimeId;
use crate::runtimes::catalog::parse_codex_reset_ms;
use crate::runtimes::{AdapterError, SessionLoss};
use crate::thread_ops::{FailureClass, LimitSlot, LimitWindow, LimitWindowKindWire, RunFailure};
use crate::usage_history::{account_id, codex_account_key};

const WRITER_CONFLICT: &str =
    "This thread is open in another Codex client. Close it there, then try again.";
pub(super) const DISCONNECTED: &str = "Codex app-server disconnected";
const MAX_DETAIL_CHARS: usize = 400;

pub(super) struct Classified {
    pub failure: RunFailure,
    pub variant: Option<String>,
    pub http: Option<i64>,
}

/// `error` is a native `TurnError`, or the `data` of a JSON-RPC error.
pub(super) fn classify(error: &Value, code: Option<i64>, message: Option<&str>) -> Classified {
    let info = &error["codexErrorInfo"];
    let variant = info
        .as_str()
        .or_else(|| info.as_object()?.keys().next().map(String::as_str));
    let http = variant.and_then(|v| info[v]["httpStatusCode"].as_i64());
    let message = message.or_else(|| error["message"].as_str());
    let failure = if message.is_some_and(is_writer_conflict) {
        RunFailure::generic(FailureClass::PermissionError, true, WRITER_CONFLICT).with_code("thread_writer_conflict")
    } else {
        let (class, retryable, fallback) = match (variant.unwrap_or(""), code, http) {
            (
                "sessionBudgetExceeded" | "usageLimitExceeded" | "rateLimitExceeded"
                | "apiKeySpendLimitExceeded" | "projectSpendLimitExceeded"
                | "organizationSpendLimitExceeded",
                ..,
            )
            | (_, _, Some(429)) => {
                return Classified {
                    failure: usage_limit(None, unknown_window(), None),
                    variant: variant.map(str::to_owned),
                    http,
                }
            }
            (
                "unauthorized" | "sandboxError" | "inferenceHookDenied" | "cyberPolicy"
                | "bioPolicy" | "misalignmentPolicyViolation" | "tooManyDenials",
                ..,
            )
            | (_, _, Some(401 | 403)) => {
                (FailureClass::PermissionError, false, "Codex denied the operation")
            }
            (
                "badRequest" | "contextWindowExceeded" | "threadRollbackFailed"
                | "activeTurnNotSteerable",
                ..,
            )
            | (_, Some(-32600 | -32602), _)
            | (_, _, Some(400)) => {
                (FailureClass::ValidationError, false, "Codex rejected the operation")
            }
            (
                "httpConnectionFailed" | "responseStreamConnectionFailed"
                | "responseStreamDisconnected",
                ..,
            ) => (FailureClass::TransportError, true, "Codex provider connection failed"),
            ("modelNotFound", ..) => {
                (FailureClass::ProviderError, false, "Codex provider failed")
            }
            (
                "flexUnavailable" | "serverOverloaded" | "policyCapacityUnavailable"
                | "internalServerError" | "responseTooManyFailedAttempts",
                ..,
            )
            | (_, Some(-32603), _)
            | (_, _, Some(500..)) => (FailureClass::ProviderError, true, "Codex provider failed"),
            // Codex may omit the machine-readable reason. A person can always try again.
            _ => (FailureClass::Unknown, true, "Codex reported an error"),
        };
        let text = message.and_then(public_detail).unwrap_or_else(|| fallback.to_owned());
        RunFailure::generic(class, retryable, text)
    };
    Classified {
        failure,
        variant: variant.map(str::to_owned),
        http,
    }
}

fn is_writer_conflict(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("already has an active writer")
        || ["client", "process", "app"]
            .iter()
            .any(|who| lower.contains(&format!("open in another codex {who}")))
}

/// The provider's own text explains more than a fixed sentence, but it can also quote a local
/// path or a credential. Return it only when it holds neither.
pub(in crate::runtimes) fn public_detail(message: &str) -> Option<String> {
    let text = message.trim();
    let lower = text.to_ascii_lowercase();
    if text.is_empty()
        || ["bearer ", "sk-", "api key", "api_key", "token=", "token:", "file://"]
            .iter()
            .any(|marker| lower.contains(marker))
        || text
            .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '(' | '=' | ':'))
            .any(|word| {
                word.starts_with('~')
                    || word.contains(":\\")
                    || (word.starts_with('/') && !word.starts_with("//") && word.len() > 1)
            })
    {
        return None;
    }
    Some(text.chars().take(MAX_DETAIL_CHARS).collect())
}

/// Recognizes a native session that cannot continue. Only use this on a request that is known
/// to fail before the turn runs.
pub(in crate::runtimes) fn session_loss(message: &str, http: Option<i64>) -> Option<SessionLoss> {
    if http.is_some_and(|status| matches!(status, 401 | 403 | 408 | 429 | 500..)) {
        return None;
    }
    message.lines().find_map(|line| {
        let lower = line.trim().to_ascii_lowercase();
        let mut detail = lower.as_str();
        if let Some(rest) = detail.strip_prefix("api error") {
            let rest = rest.trim_start_matches(|c: char| c == ' ' || c.is_ascii_digit());
            detail = rest.strip_prefix(':').unwrap_or(detail);
        } else if let Some(rest) = detail.strip_prefix("error:") {
            detail = rest;
        }
        let detail = detail.trim_start();
        let starts = |prefixes: &[&str]| prefixes.iter().any(|p| detail.starts_with(p));
        if starts(&[
            "unknown thread", "unknown session", "thread not found", "session not found",
            "no rollout found", "no conversation found", "no session found",
            "no such thread", "no such session", "corrupt rollout", "corrupt session",
            "incompatible session", "session cannot be resumed", "thread cannot be resumed",
            "session is corrupt", "thread is corrupt", "session is incompatible",
            "thread is incompatible",
        ]) || ["cannot", "failed to", "unable to"].iter().any(|verb| {
            detail
                .strip_prefix(&format!("{verb} resume "))
                .map(|rest| rest.trim_start_matches("the ").trim_start_matches("this "))
                .is_some_and(|rest| {
                    ["conversation", "session", "thread"].iter().any(|w| rest.starts_with(w))
                })
        }) {
            Some(SessionLoss::ResumeFailed)
        } else if ["thread", "session", "conversation"].iter().any(|subject| {
            detail
                .strip_prefix(&format!("{subject} history "))
                .is_some_and(|rest| {
                    ["exceeds", "too large", "is too large"].iter().any(|w| rest.starts_with(w))
                })
        }) || starts(&["resume history exceeds", "context window exceeded"])
        {
            Some(SessionLoss::SessionSize)
        } else if starts(&[
            "cannot change model in an existing thread", "cannot change model in an existing session",
            "cannot change model in this thread", "cannot change model in this session",
            "cannot switch model in an existing thread", "cannot switch model in an existing session",
            "cannot switch model in this thread", "cannot switch model in this session",
            "in-session model change is unsupported",
        ]) {
            Some(SessionLoss::ModelChanged)
        } else {
            None
        }
    })
}

/// Turns the refusal of `thread/start`, `thread/resume` or `turn/start` into what the person sees.
pub(super) async fn refine(rpc: &CodexRpc, error: AdapterError, resumes: bool) -> AdapterError {
    let AdapterError::Rpc { code, message, data, .. } = &error else {
        return error;
    };
    let classified = classify(data, *code, Some(message));
    // A thread of a gateway can't go on with another sign-in.
    if resumes && data["type"] == "modelProviderNotConfigured" && data["modelProvider"] == super::gateway::PROVIDER {
        return AdapterError::SessionLost(RuntimeId::Codex, SessionLoss::ResumeFailed);
    }
    if resumes
        && !matches!(
            classified.failure.class,
            FailureClass::UsageLimit | FailureClass::PermissionError | FailureClass::TransportError
        )
    {
        if let Some(reason) = session_loss(message, classified.http) {
            return AdapterError::SessionLost(RuntimeId::Codex, reason);
        }
    }
    AdapterError::Failed(RuntimeId::Codex, qualify(rpc, classified, data).await)
}

/// Adds the account, window and reset time to a usage limit, which Codex reports without them.
pub(super) async fn qualify(rpc: &CodexRpc, classified: Classified, raw: &Value) -> RunFailure {
    if classified.failure.class != FailureClass::UsageLimit {
        return classified.failure;
    }
    let read = |method: &'static str, params: Value| {
        rpc.request_with_timeout(method, params, Duration::from_secs(5))
    };
    let Some((account, workspace)) = read("account/read", json!({ "refreshToken": false }))
        .await
        .ok()
        .as_ref()
        .and_then(active_account)
    else {
        return classified.failure;
    };
    if classified.variant.as_deref() != Some("usageLimitExceeded") {
        return usage_limit(Some(account), unknown_window(), None);
    }
    let limits = read(
        "account/rateLimits/read",
        json!({ "excludeResetCreditDetails": true, "supportsLunaReserve": false }),
    )
    .await
    .unwrap_or(Value::Null);
    if limits["accountId"].as_str().is_some_and(|claimed| claimed != workspace) {
        return usage_limit(Some(account), unknown_window(), None);
    }
    let hint = raw["limitId"].as_str().filter(|s| !s.is_empty());
    limit_failure(account, &limits, hint, chrono::Utc::now().timestamp_millis())
}

/// The hashed Bosun account ID and the workspace of the signed-in ChatGPT account.
pub(in crate::runtimes) fn active_account(response: &Value) -> Option<(String, String)> {
    let user = response["userId"].as_str().filter(|s| !s.is_empty())?;
    let workspace = response
        .pointer("/workspaceRouting/chatgptAccountId")?
        .as_str()
        .filter(|s| !s.is_empty())?;
    (response.pointer("/account/type")?.as_str() == Some("chatgpt")).then(|| {
        (
            account_id(RuntimeId::Codex, &codex_account_key(user, workspace)),
            workspace.to_owned(),
        )
    })
}

fn usage_limit(account: Option<String>, window: LimitWindow, reset_at: Option<i64>) -> RunFailure {
    RunFailure::usage_limit(
        true,
        "Runtime usage limit reached",
        window,
        account.unwrap_or_else(|| "unknown".to_owned()),
        reset_at,
    )
}

fn unknown_window() -> LimitWindow {
    LimitWindow { kind: LimitWindowKindWire::Unknown, minutes: None, bucket: None, slot: None }
}

struct Blocking {
    slot: LimitSlot,
    minutes: Option<u64>,
    reset_at: Option<i64>,
}

/// The exhausted window that ends last. A window without a reset time never ends.
fn blocking(bucket: &Value, now: i64) -> Option<Blocking> {
    [("primary", LimitSlot::Primary), ("secondary", LimitSlot::Secondary)]
        .into_iter()
        .filter_map(|(name, slot)| {
            let window = &bucket[name];
            let used = window["usedPercent"].as_f64().or_else(|| window["used_percent"].as_f64())?;
            let reset_at = parse_codex_reset_ms(window.get("resetsAt").or_else(|| window.get("resets_at")));
            (used >= 100.0 && reset_at.is_none_or(|at| at > now)).then(|| Blocking {
                slot,
                minutes: window["windowDurationMins"]
                    .as_u64()
                    .or_else(|| window["window_minutes"].as_u64())
                    .filter(|&m| m > 0),
                reset_at,
            })
        })
        .max_by_key(|b| b.reset_at.unwrap_or(i64::MAX))
}

fn limit_failure(account: String, limits: &Value, hint: Option<&str>, now: i64) -> RunFailure {
    let keyed = limits["rateLimitsByLimitId"].as_object().filter(|m| !m.is_empty());
    let legacy = &limits["rateLimits"];
    let find = |id: &str| {
        keyed
            .and_then(|m| m.get(id))
            .or_else(|| (legacy["limitId"].as_str() == Some(id)).then_some(legacy))
    };
    let bucket = hint.map(str::to_owned).or_else(|| {
        let candidates: Vec<&str> = match keyed {
            Some(map) => map.keys().map(String::as_str).collect(),
            None => legacy["limitId"].as_str().into_iter().collect(),
        };
        let mut blocked = candidates
            .into_iter()
            .filter(|id| find(id).is_some_and(|b| blocking(b, now).is_some()));
        match (blocked.next(), blocked.next()) {
            (Some(only), None) => Some(only.to_owned()),
            _ => None,
        }
    });
    let spent = |v: &Value| v["spendControlReached"] == true;
    if spent(limits) || spent(legacy) || keyed.is_some_and(|m| m.values().any(spent)) {
        return usage_limit(Some(account), unknown_window(), None);
    }
    let bucket = bucket.filter(|id| id.len() <= 128);
    let Some(block) = bucket.as_deref().and_then(find).and_then(|b| blocking(b, now)) else {
        return usage_limit(Some(account), LimitWindow { bucket, ..unknown_window() }, None);
    };
    let kind = match block.minutes {
        Some(300) => LimitWindowKindWire::FiveHour,
        Some(10_080) => LimitWindowKindWire::Weekly,
        Some(_) => LimitWindowKindWire::Other,
        None => LimitWindowKindWire::Unknown,
    };
    let window = LimitWindow { kind, minutes: block.minutes, bucket, slot: Some(block.slot) };
    usage_limit(Some(account), window, block.reset_at)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn class(error: Value) -> (FailureClass, bool) {
        let failure = classify(&error, None, None).failure;
        (failure.class, failure.retryable)
    }

    #[test]
    fn classifies_native_errors_like_the_typescript_daemon() {
        use FailureClass::*;
        for (info, expected) in [
            (json!("usageLimitExceeded"), (UsageLimit, true)),
            (json!("unauthorized"), (PermissionError, false)),
            (json!("contextWindowExceeded"), (ValidationError, false)),
            (json!({"responseStreamDisconnected": {"httpStatusCode": null}}), (TransportError, true)),
            (json!({"responseStreamConnectionFailed": {"httpStatusCode": 429}}), (UsageLimit, true)),
            (json!({"httpConnectionFailed": {"httpStatusCode": 401}}), (PermissionError, false)),
            (json!("serverOverloaded"), (ProviderError, true)),
            (json!("modelNotFound"), (ProviderError, false)),
        ] {
            assert_eq!(class(json!({ "message": "x", "codexErrorInfo": info })), expected, "{info}");
        }
        assert_eq!(class(json!({ "message": "x" })), (Unknown, true));
        assert_eq!(classify(&Value::Null, Some(-32602), Some("bad")).failure.class, ValidationError);
    }

    #[test]
    fn shows_the_providers_reason_but_never_a_path_or_a_key() {
        let text = |m: &str| classify(&json!({ "message": m }), None, None).failure.message;
        assert_eq!(text("The model is at capacity."), "The model is at capacity.");
        assert_eq!(text("cannot read /home/someone/.codex/x"), "Codex reported an error");
        assert_eq!(text("bad key sk-abc"), "Codex reported an error");
        assert_eq!(text("thread already has an active writer at /x"), WRITER_CONFLICT);
        assert_eq!(text("and/or https://help.openai.com/x"), "and/or https://help.openai.com/x");
    }

    #[test]
    fn recognizes_a_session_that_cannot_continue() {
        use SessionLoss::*;
        assert_eq!(session_loss("No rollout found for thread id abc", None), Some(ResumeFailed));
        assert_eq!(session_loss("Error: failed to resume the thread: x", None), Some(ResumeFailed));
        assert_eq!(session_loss("API Error 400: thread not found", None), Some(ResumeFailed));
        assert_eq!(session_loss("thread history is too large", None), Some(SessionSize));
        assert_eq!(session_loss("Cannot change model in this thread", None), Some(ModelChanged));
        assert_eq!(session_loss("thread not found", Some(500)), None);
        assert_eq!(session_loss("the tool said: thread not found", None), None);
    }

    #[test]
    fn names_the_window_that_blocks_the_account() {
        let now = 1_000_000;
        let limits = json!({ "rateLimitsByLimitId": {
            "codex": { "primary": { "usedPercent": 100, "windowDurationMins": 300, "resetsAt": 5_000 },
                       "secondary": { "usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 9_000 } },
            "other": { "primary": { "usedPercent": 4, "windowDurationMins": 300, "resetsAt": 5_000 } } } });
        let failure = limit_failure("acc".into(), &limits, None, now);
        assert_eq!(
            serde_json::to_value(&failure).unwrap(),
            json!({ "class": "usage_limit", "retryable": true, "message": "Runtime usage limit reached",
                "window": { "kind": "weekly", "minutes": 10080, "bucket": "codex", "slot": "secondary" },
                "account": "acc", "resetAt": 9_000_000 })
        );
        let spent = limit_failure("acc".into(), &json!({ "spendControlReached": true }), None, now);
        assert_eq!(serde_json::to_value(&spent).unwrap()["resetAt"], Value::Null);
        assert_eq!(serde_json::to_value(&spent).unwrap()["window"], json!({ "kind": "unknown" }));
    }
}
