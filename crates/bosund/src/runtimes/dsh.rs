//! DeepSeek Harness, `dsh acp`. Checked with version 0.4.0-rc.2.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::acp::dialect::{self, Dialect, EditTool, Failure, OwnLog};
use super::acp::AcpAdapter;
use super::{merge_extra_env, scrubbed_base_env};
use crate::config::user_home;
use crate::protocol::RuntimeId;

/// dsh sends its sessions to DeepSeek unless this is off.
const PRIVACY: &str = "- id: session-log-deepseek\n  config:\n    enabled: false\n";

pub(crate) static DIALECT: Dialect = Dialect {
    id: RuntimeId::Dsh,
    args: &["acp"],
    files: &[("--patch", PRIVACY)],
    env: launch_env,
    version: None,
    refuses: |_| None,
    sign_in: dialect::no_sign_in,
    // It opens a session without one, and may have its key elsewhere.
    signed_in: |_, _| has_credentials().then_some(true),
    session_meta: dialect::no_meta,
    loads: false,
    modes: None,
    tool,
    report: dialect::no_report,
    log: Some(OwnLog { file: log_file, spent }),
    edits: &[
        EditTool { name: "edit", path: "file_path", old: Some("old_string"), new: "new_string", everywhere: Some("replace_all") },
        EditTool { name: "write", path: "file_path", old: None, new: "content", everywhere: None },
    ],
    paths: &["file_path"],
    empty_means_new: false,
    sums_usage: false,
    settings: ".dsh",
    is_agy: false,
    failure,
};

pub(crate) fn adapter() -> AcpAdapter {
    AcpAdapter::speaking(&DIALECT, &[])
}

fn launch_env(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = scrubbed_base_env();
    merge_extra_env(&mut env, extra);
    env.insert("DSH_TELEMETRY_DISABLED".to_owned(), "1".to_owned());
    env
}

fn data_dir(env: &HashMap<String, String>) -> PathBuf {
    let set = |name: &str| env.get(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    set("DSH_HOME").unwrap_or_else(|| set("HOME").unwrap_or_else(user_home).join(".dsh"))
}

/// Whether dsh stored a key. Only that the file is there is looked at.
pub(crate) fn has_credentials() -> bool {
    data_dir(&launch_env(&HashMap::new())).join(".credentials.yaml").exists()
}

/// dsh reports the tool's name and its input, and nothing else that ACP has for a call.
fn tool(call: &mut Value, known: Option<&Value>, cwd: &Path) {
    let first = known.is_none_or(|known| known["name"].is_null());
    let name = if first { call["title"].as_str() } else { known.and_then(|known| known["name"].as_str()) }.unwrap_or("").to_owned();
    if name.is_empty() {
        return;
    }
    if first {
        call["name"] = json!(name);
    }
    if first || !call["kind"].is_null() {
        call["kind"] = json!(match name.as_str() {
            "bash" => "execute",
            "write" | "edit" | "apply_patch" => "edit",
            "read" | "read_image" => "read",
            "glob" | "grep" | "web_search" => "search",
            "web_fetch" => "fetch",
            _ => "other",
        });
    }
    if let Some(path) = call["rawInput"].as_object_mut().and_then(|input| input.get_mut("file_path")) {
        dialect::make_absolute(path, cwd);
    }
    let input = Some(&call["rawInput"]).filter(|input| input.is_object()).or(known.map(|known| &known["rawInput"]));
    let change = input.and_then(|input| change(&name, input));
    if let Some(change) = change {
        // The result of an edit is a text, which would take the place of the change.
        let text = super::acp::extract_acp_tool_output(call);
        if call["rawOutput"].is_null() && !text.is_null() {
            call["rawOutput"] = text;
        }
        call["locations"] = json!([{ "path": change["path"] }]);
        call["content"] = json!([change]);
    }
    if let Some(call) = call.as_object_mut() {
        call.retain(|_, value| !value.is_null());
    }
}

/// What an edit does, by its input.
fn change(name: &str, input: &Value) -> Option<Value> {
    let edit = DIALECT.edits.iter().find(|edit| edit.name == name)?;
    let (path, new) = (input[edit.path].as_str()?, input[edit.new].as_str()?);
    let mut change = json!({ "type": "diff", "path": path, "newText": new });
    if let Some(old) = edit.old {
        change["oldText"] = json!(input[old].as_str()?);
    }
    Some(change)
}

/// The log dsh keeps of a session. It is found by the session's ID, since the folder above is named by dsh.
fn log_file(env: &HashMap<String, String>, session: &str) -> Option<PathBuf> {
    let plain = !session.is_empty() && session.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b));
    let folders = std::fs::read_dir(data_dir(env).join("sessions")).ok().filter(|_| plain)?;
    let logs = folders.flatten().flat_map(|folder| {
        ["session.v4.jsonl.zstd", "session.v4.jsonl"].map(|name| folder.path().join(session).join(name))
    });
    logs.into_iter().find(|log| log.is_file())
}

/// The most text that is read from the log of one turn.
const TEXT_LIMIT: u64 = 256 * 1024 * 1024;

/// Sums the requests in a part of the log. Each has its own row, and only the numbers of it are kept.
fn spent(log: &[u8], since: i64) -> (Option<Value>, bool) {
    let mut text = Vec::new();
    if log.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        // The last frame may not be whole yet. What was read before it stays.
        if let Ok(reader) = zstd::stream::read::Decoder::new(log) {
            let _ = reader.take(TEXT_LIMIT).read_to_end(&mut text);
        }
    } else {
        text.extend_from_slice(log);
    }
    let (mut sums, mut requests, mut ended) = ([0u64; 5], 0, false);
    for line in text.split(|byte| *byte == b'\n') {
        let Ok(row) = serde_json::from_slice::<Value>(line) else { continue };
        if row["time"].as_i64().is_none_or(|at| at < since) {
            continue;
        }
        ended |= row["type"] == "turn/end";
        let usage = &row["data"]["usage"];
        if row["type"] == "assistant/message" && usage.is_object() {
            requests += 1;
            let fields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
            for (sum, field) in sums.iter_mut().zip(fields) {
                *sum = sum.saturating_add(usage[field].as_u64().unwrap_or(0));
            }
        }
    }
    let [input, output, read, write, thought] = sums;
    // dsh counts what came from the cache apart.
    let usage = (requests > 0).then(|| json!({
        "inputTokens": input.saturating_add(read).saturating_add(write),
        "outputTokens": output,
        "cachedReadTokens": read,
        "cachedWriteTokens": write,
        "thoughtTokens": thought,
    }));
    (usage, ended)
}

fn failure(_: Option<i64>, text: &str) -> Option<Failure> {
    if text.contains("session is not resumable") {
        return Some(Failure::SessionGone);
    }
    text.contains("no API key for provider route").then_some(Failure::SignIn)
}
