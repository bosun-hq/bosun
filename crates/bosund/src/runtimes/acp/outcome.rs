//! How a turn of an ACP CLI ended (`adapters/acp/outcome.ts` and `adapters/agy/outcome.ts`).

use serde_json::Value;

use super::dialect::{Dialect, Failure};
use crate::approvals::{PermissionRule, RuleEffect, RulePattern};
use crate::runtimes::codex::failure::public_detail;
use crate::runtimes::{AdapterError, SessionLoss};
use crate::thread_ops::{FailureClass, RunFailure};

pub(in crate::runtimes) const DRIFT: &str = "{name} left its approval mode; the turn was stopped";
pub(in crate::runtimes) const UNMEDIATED: &str =
    "{name} reported an action that did not match Bosun's answer to its request";
pub(in crate::runtimes) const QUARANTINED: &str = "This {name} version was stopped on this writer";
pub(in crate::runtimes) const MODE: &str = "{name} did not confirm its approval mode";

pub(in crate::runtimes) fn failed(d: &Dialect, class: FailureClass, retryable: bool, message: impl Into<String>) -> AdapterError {
    AdapterError::Failed(d.id, RunFailure::generic(class, retryable, d.say(&message.into())))
}

pub(in crate::runtimes) fn permission(d: &Dialect, message: &str) -> AdapterError {
    failed(d, FailureClass::PermissionError, false, message)
}

/// Names the rule that keeps the CLI from running, and what the person can do.
pub(in crate::runtimes) fn rules(d: &Dialect, rules: &[PermissionRule]) -> AdapterError {
    const SHOWN: usize = 80;
    let which = rules.first().map_or_else(String::new, |rule| {
        let effect = if rule.effect == RuleEffect::Deny { "禁止" } else { "每次询问" };
        let (kind, what) = match &rule.pattern {
            RulePattern::ArgvPrefix { argv } => ("命令", argv.join(" ")),
            RulePattern::PathGlob { glob } => ("文件", glob.clone()),
            RulePattern::McpTool { server, name } => ("工具", format!("{server} / {name}")),
        };
        let mut shown: String = what.chars().take(SHOWN).collect();
        if shown.len() < what.len() {
            shown.push('…');
        }
        let more = if rules.len() > 1 { format!("等 {} 条规则", rules.len()) } else { String::new() };
        format!("现在有“{effect}”{kind}“{shown}”{more}。")
    });
    let message = format!(
        "{} 不会在每次操作前都询问，所以有“每次询问”或“禁止”的规则时不能运行。{which}可以在设置的“权限与 MCP”里撤销，或换一个智能体来处理。",
        d.name()
    );
    AdapterError::Failed(d.id, RunFailure::generic(FailureClass::PermissionError, false, message))
}

pub(in crate::runtimes) fn gone(d: &Dialect) -> AdapterError {
    failed(d, FailureClass::TransportError, true, "{name} connection failed")
}

/// The failure of a stop reason that is not a normal end.
pub(in crate::runtimes) fn stop_failure(d: &Dialect, reason: Option<&str>) -> Option<AdapterError> {
    let message = match reason {
        Some("end_turn" | "cancelled") => return None,
        Some("max_tokens") => "{name} reached the output token limit",
        Some("max_turn_requests") => "{name} reached the request limit for one turn",
        Some("refusal") => "{name} refused to continue",
        _ => {
            return Some(failed(
                d,
                FailureClass::Unknown,
                false,
                "{name} ended the turn for an unrecognized reason",
            ))
        }
    };
    Some(failed(d, FailureClass::ProviderError, false, message))
}

/// A request that failed, in the words of the client. `resuming` is true when it was to continue a session.
pub(in crate::runtimes) fn classify(d: &Dialect, error: AdapterError, resuming: bool) -> AdapterError {
    let AdapterError::Rpc { code, message, data, .. } = &error else {
        return match error {
            AdapterError::Failed(..) | AdapterError::SessionLost(..) | AdapterError::Unavailable(..) => error,
            _ => gone(d),
        };
    };
    if resuming && (*code == Some(-32002) || *code == Some(-32602) && message.starts_with("Session not found:")) {
        return AdapterError::SessionLost(d.id, SessionLoss::ResumeFailed);
    }
    let detail = data.as_str().map_or_else(|| message.clone(), |data| format!("{message}: {data}"));
    match (d.failure)(*code, &detail) {
        Some(Failure::SessionGone) if resuming => return AdapterError::SessionLost(d.id, SessionLoss::ResumeFailed),
        Some(Failure::SignIn) => return failed(d, FailureClass::RuntimeUnavailable, false, d.sign_in_needed()),
        Some(Failure::Other(class, retryable, text)) => return failed(d, class, retryable, text),
        Some(Failure::SessionGone) | None => {}
    }
    use FailureClass::*;
    match code {
        Some(-32700) => failed(d, TransportError, true, "{name} could not parse the request"),
        Some(-32600 | -32602) => failed(d, ValidationError, false, "{name} rejected the request"),
        Some(-32601) => failed(d, RuntimeUnavailable, false, "{name} does not support this request"),
        Some(-32000) => failed(d, RuntimeUnavailable, false, d.sign_in_needed()),
        Some(-32002) => failed(d, ValidationError, false, "{name} could not find the requested resource"),
        _ => provider(d, message, data),
    }
}

/// A provider failure, by the HTTP status in the error data (`httpFailure` in `adapters/failures.ts`).
fn provider(d: &Dialect, message: &str, data: &Value) -> AdapterError {
    let status = data["status"]
        .as_u64()
        .or_else(|| data["statusCode"].as_u64())
        .or_else(|| data["response"]["status"].as_u64());
    use FailureClass::*;
    let (class, retryable, fallback) = match status {
        Some(401 | 403) => (PermissionError, false, "Provider denied the request"),
        Some(400 | 422) => (ValidationError, false, "Provider rejected the request"),
        Some(408) => (TransportError, true, "Provider request timed out"),
        _ => (ProviderError, true, "{name} failed to complete the request"),
    };
    let message = public_detail(message).unwrap_or_else(|| d.say(fallback));
    AdapterError::Failed(d.id, RunFailure::generic(class, retryable, message))
}

/// A model or thought level the CLI would not take. No prompt was sent.
pub(in crate::runtimes) fn configuration(d: &Dialect, error: Option<AdapterError>, what: &str) -> AdapterError {
    match error {
        Some(error @ AdapterError::Rpc { code: Some(-32000), .. }) => classify(d, error, false),
        None | Some(AdapterError::Rpc { .. }) => {
            failed(d, FailureClass::ValidationError, false, format!("{{name}} rejected the {what}"))
        }
        Some(error) => classify(d, error, false),
    }
}
