//! Grok's command line, `grok agent stdio`. Checked with version 1.0.122.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::acp::dialect::{self, Dialect, EditTool, Failure, ResultExtras};
use super::acp::AcpAdapter;
use super::{merge_extra_env, scrubbed_base_env};
use crate::protocol::RuntimeId;
use crate::thread_ops::FailureClass;

/// What Grok says of its own about a tool call.
const TOOL: &str = "x.ai/tool";
const RATE_LIMITED: i64 = -32003;

pub(crate) static DIALECT: Dialect = Dialect {
    id: RuntimeId::Grok,
    // Without a leader, each session has a process of its own.
    args: &["agent", "--no-leader", "stdio"],
    files: &[],
    env: launch_env,
    version: Some(|init| {
        let version = init.pointer("/agentInfo/version").or_else(|| init.pointer("/_meta/agentVersion"));
        version.and_then(Value::as_str).map(str::to_owned)
    }),
    refuses: |_| None,
    sign_in,
    signed_in: |init, _| Some(offered(init).next().is_some()),
    // Otherwise the person's own settings may let it run without asking.
    session_meta: || Some(json!({ "yoloMode": false, "autoMode": false })),
    loads: false,
    modes: None,
    tool,
    report,
    log: None,
    edits: &[
        EditTool { name: "search_replace", path: "file_path", old: Some("old_string"), new: "new_string", everywhere: Some("replace_all") },
        EditTool { name: "write", path: "file_path", old: None, new: "content", everywhere: None },
    ],
    paths: &["file_path", "target_file"],
    empty_means_new: true,
    sums_usage: false,
    settings: ".grok",
    is_agy: false,
    failure,
};

pub(crate) fn adapter() -> AcpAdapter {
    AcpAdapter::speaking(&DIALECT, &[])
}

fn launch_env(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    merge_extra_env(&mut env, extra);
    env
}

/// The ways to sign in that Grok offers and that need no browser.
fn offered(init: &Value) -> impl Iterator<Item = &str> {
    let methods = init["authMethods"].as_array().into_iter().flatten();
    methods.filter_map(|method| method["id"].as_str()).filter(|id| matches!(*id, "xai.api_key" | "cached_token"))
}

fn sign_in(init: &Value, env: &HashMap<String, String>) -> Option<String> {
    let has_key = env.get("XAI_API_KEY").is_some_and(|key| !key.trim().is_empty());
    let wanted = if has_key { "xai.api_key" } else { "cached_token" };
    offered(init).find(|id| *id == wanted).or_else(|| offered(init).next()).map(str::to_owned)
}

/// Grok names the tool only in its own fields, and writes paths as the model did.
fn tool(call: &mut Value, known: Option<&Value>, cwd: &Path) {
    let own = call["_meta"][TOOL].take();
    if let Some(name) = own["name"].as_str() {
        call["name"] = json!(name);
    }
    if call["kind"].is_null() && known.is_none_or(|known| known["kind"].is_null()) {
        if let Some(kind) = own["kind"].as_str() {
            call["kind"] = json!(match kind {
                "write" | "edit" => "edit",
                "execute" | "read" | "delete" | "move" | "search" | "fetch" => kind,
                _ => "other",
            });
        }
    }
    if let Some(call) = call.as_object_mut() {
        call.remove("_meta");
    }
    if let Some(input) = call["rawInput"].as_object_mut() {
        // Only some of the reports of a call carry it.
        input.remove("variant");
        for field in DIALECT.paths {
            if let Some(path) = input.get_mut(*field) {
                dialect::make_absolute(path, cwd);
            }
        }
    } else if call["rawInput"].is_null() {
        call.as_object_mut().map(|call| call.remove("rawInput"));
    }
    for block in call["content"].as_array_mut().into_iter().flatten().filter(|block| block["type"] == "diff") {
        dialect::make_absolute(&mut block["path"], cwd);
    }
}

/// The result of a prompt says in Grok's own fields what the turn used.
fn report(report: &mut Value, _: &mut HashSet<String>) -> ResultExtras {
    let own = &report["_meta"];
    let (used, usage) = (own["totalTokens"].as_u64().filter(|used| *used > 0), own["usage"].clone());
    if report["usage"].is_null() && usage["inputTokens"].is_u64() {
        report["usage"] = json!({
            "inputTokens": usage["inputTokens"],
            "outputTokens": usage["outputTokens"],
            "cachedReadTokens": usage["cachedReadTokens"],
            "cachedWriteTokens": usage["cacheCreationTokens"],
            "thoughtTokens": usage["reasoningTokens"],
        });
    }
    // Grok ends a turn whose action was refused. Nobody stopped it.
    if report["stopReason"] == "cancelled" && report["_meta"]["cancellationCategory"] == "PermissionRejected" {
        report["stopReason"] = json!("end_turn");
    }
    ResultExtras { used }
}

fn failure(code: Option<i64>, text: &str) -> Option<Failure> {
    // The status as a word of its own. An ID or a count can have the same digits in it.
    let status = text.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| word == "429");
    (code == Some(RATE_LIMITED) || status)
        .then_some(Failure::Other(FailureClass::UsageLimit, false, "{name} reached its usage limit"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_status_itself_is_a_usage_limit() {
        for (code, text) in [(Some(RATE_LIMITED), "slow down"), (None, "HTTP 429 Too Many Requests"), (None, r#"{"status":429}"#)] {
            assert!(failure(code, text).is_some(), "{text}");
        }
        for text in ["request 7f4291c0 failed", "142900 tokens", "internal error"] {
            assert!(failure(Some(-32603), text).is_none(), "{text}");
        }
    }
}
