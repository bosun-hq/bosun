//! How an Antigravity turn ended (`adapters/acp/outcome.ts` and `adapters/agy/outcome.ts`).

use serde_json::Value;

use crate::approvals::{PermissionRule, RuleEffect, RulePattern};
use crate::protocol::RuntimeId;
use crate::runtimes::codex::failure::public_detail;
use crate::runtimes::{AdapterError, SessionLoss};
use crate::thread_ops::{FailureClass, RunFailure};

pub(super) const DRIFT: &str = "Antigravity left its approval mode; the turn was stopped";
pub(super) const UNMEDIATED: &str =
    "Antigravity reported an action that did not match Bosun's answer to its request";
pub(super) const QUARANTINED: &str = "This Antigravity version was stopped on this writer";
pub(crate) const SIGN_IN: &str = "Antigravity requires sign-in";
pub(super) const MODE: &str = "Antigravity did not confirm its approval mode";

pub(super) fn failed(class: FailureClass, retryable: bool, message: impl Into<String>) -> AdapterError {
    AdapterError::Failed(RuntimeId::Agy, RunFailure::generic(class, retryable, message))
}

pub(super) fn permission(message: &str) -> AdapterError {
    failed(FailureClass::PermissionError, false, message)
}

/// Names the rule that keeps the CLI from running, and what the person can do.
pub(super) fn rules(rules: &[PermissionRule]) -> AdapterError {
    const SHOWN: usize = 80;
    let name = rules.first().map_or_else(String::new, |rule| {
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
    permission(&format!(
        "Antigravity 不会在每次操作前都询问，所以有“每次询问”或“禁止”的规则时不能运行。{name}可以在设置的“权限与 MCP”里撤销，或换一个智能体来处理。"
    ))
}

pub(super) fn gone() -> AdapterError {
    failed(FailureClass::TransportError, true, "Antigravity connection failed")
}

/// The failure of a stop reason that is not a normal end.
pub(super) fn stop_failure(reason: Option<&str>) -> Option<AdapterError> {
    let message = match reason {
        Some("end_turn" | "cancelled") => return None,
        Some("max_tokens") => "Antigravity reached the output token limit",
        Some("max_turn_requests") => "Antigravity reached the request limit for one turn",
        Some("refusal") => "Antigravity refused to continue",
        _ => {
            return Some(failed(
                FailureClass::Unknown,
                false,
                "Antigravity ended the turn for an unrecognized reason",
            ))
        }
    };
    Some(failed(FailureClass::ProviderError, false, message))
}

/// A request that failed, in the words of the client. `resuming` is true for `session/resume`.
pub(super) fn classify(error: AdapterError, resuming: bool) -> AdapterError {
    let AdapterError::Rpc { code, message, data, .. } = &error else {
        return match error {
            AdapterError::Failed(..) | AdapterError::SessionLost(..) | AdapterError::Unavailable(..) => error,
            _ => gone(),
        };
    };
    if resuming && (*code == Some(-32002) || *code == Some(-32602) && message.starts_with("Session not found:")) {
        return AdapterError::SessionLost(RuntimeId::Agy, SessionLoss::ResumeFailed);
    }
    use FailureClass::*;
    match code {
        Some(-32700) => failed(TransportError, true, "Antigravity could not parse the request"),
        Some(-32600 | -32602) => failed(ValidationError, false, "Antigravity rejected the request"),
        Some(-32601) => failed(RuntimeUnavailable, false, "Antigravity does not support this request"),
        Some(-32000) => failed(RuntimeUnavailable, false, SIGN_IN),
        Some(-32002) => failed(ValidationError, false, "Antigravity could not find the requested resource"),
        _ => provider(message, data),
    }
}

/// A provider failure, by the HTTP status in the error data (`httpFailure` in `adapters/failures.ts`).
fn provider(message: &str, data: &Value) -> AdapterError {
    let status = data["status"]
        .as_u64()
        .or_else(|| data["statusCode"].as_u64())
        .or_else(|| data["response"]["status"].as_u64());
    use FailureClass::*;
    let (class, retryable, fallback) = match status {
        Some(401 | 403) => (PermissionError, false, "Provider denied the request"),
        Some(400 | 422) => (ValidationError, false, "Provider rejected the request"),
        Some(408) => (TransportError, true, "Provider request timed out"),
        _ => (ProviderError, true, "Antigravity failed to complete the request"),
    };
    failed(class, retryable, public_detail(message).unwrap_or_else(|| fallback.to_owned()))
}

/// A model or thought level the CLI would not take. No prompt was sent.
pub(super) fn configuration(error: Option<AdapterError>, what: &str) -> AdapterError {
    match error {
        Some(error @ AdapterError::Rpc { code: Some(-32000), .. }) => classify(error, false),
        None | Some(AdapterError::Rpc { .. }) => {
            failed(FailureClass::ValidationError, false, format!("Antigravity rejected the {what}"))
        }
        Some(error) => classify(error, false),
    }
}
