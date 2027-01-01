//! Devin's command line, `devin acp`. Checked with version 3000.18.13 without an account: what it reports in a
//! turn follows its published description.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::acp::dialect::{self, Dialect, Modes, ResultExtras};
use super::acp::AcpAdapter;
use super::{merge_extra_env, scrubbed_base_env};
use crate::protocol::RuntimeId;

pub(crate) static DIALECT: Dialect = Dialect {
    id: RuntimeId::Devin,
    args: &["acp"],
    files: &[],
    env: launch_env,
    version: Some(|init| init["agentInfo"]["version"].as_str().map(str::to_owned)),
    refuses: |_| None,
    sign_in: dialect::no_sign_in,
    // It opens a session without one, and then offers no model.
    signed_in: |_, session| {
        session.map(|new| crate::runtimes::catalog::normalize_agy_acp_models(new).is_some())
    },
    session_meta: dialect::no_meta,
    loads: true,
    // Its other modes let it do more without asking.
    modes: Some(Modes { asks: "accept-edits", reviews: None }),
    tool,
    report,
    log: None,
    // The names of its tools are not known, so a person looks at each edit it asks about.
    edits: &[],
    paths: &["file_path", "path"],
    empty_means_new: true,
    sums_usage: true,
    settings: ".config/devin",
    is_agy: false,
    failure: dialect::no_failure,
};

pub(crate) fn adapter() -> AcpAdapter {
    AcpAdapter::speaking(&DIALECT, &[])
}

fn launch_env(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    merge_extra_env(&mut env, extra);
    env
}

fn tool(call: &mut Value, _: Option<&Value>, _: &Path) {
    if let Some(name) = call["_meta"]["cognition.ai/toolName"].as_str().map(str::to_owned) {
        call["name"] = json!(name);
    }
    if let Some(call) = call.as_object_mut() {
        call.remove("_meta");
        call.retain(|_, value| !value.is_null());
    }
}

/// Devin reports each request to a model twice: once plain, and once with the agent that made it.
fn report(report: &mut Value, seen: &mut HashSet<String>) -> ResultExtras {
    if report["sessionUpdate"] != "usage_update" {
        return ResultExtras::default();
    }
    let own = report["_meta"].take();
    let count = |name: &str| own[format!("cognition.ai/{name}")].as_u64();
    if let (Some(input), Some(output)) = (count("inputTokens"), count("outputTokens")) {
        let (read, write) = (count("cachedReadTokens").unwrap_or(0), count("cachedWriteTokens").unwrap_or(0));
        if seen.insert(format!("{input} {output} {read} {write} {}", report["used"])) {
            report["inputTokens"] = json!(input);
            report["outputTokens"] = json!(output);
            report["cachedReadTokens"] = json!(read);
            report["cachedWriteTokens"] = json!(write);
        }
    }
    let agent = own["cognition.ai/subagent_context"]["parentAgentId"].as_str();
    if agent.is_some_and(|agent| agent != "root") {
        // How full another agent's context is says nothing about the thread's.
        report.as_object_mut().map(|report| report.remove("used"));
    }
    ResultExtras::default()
}
