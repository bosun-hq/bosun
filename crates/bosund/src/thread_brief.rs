//! What one Thread has to do and why, as a document that the person and the agent keep up to date.
//!
//! The Thread holds it as one record, next to the version before it. The agent gets it before its
//! input like the project's context: on the first turn of a native session, and again once it changed.
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::warn;

use crate::engine::{EngineSession, EngineShared};
use crate::identity_ext::DeviceInfo;
use crate::project_context::{is_slash_command, latest, place, text_arg, Place, ToolError, MAX_BYTES, MAX_REV};
use crate::protocol::{RecordBody, RuntimeId};
use crate::thread_ops::ThreadOpError;

const BRIEF_ITEM: &str = "itm_brief";
/// The version that the current one replaced. Snapshots keep only the last record of an item.
const BEFORE_ITEM: &str = "itm_brief_before";
const BRIEF_KIND: &str = "thread_brief";

pub(crate) const BRIEF_TOOLS: [&str; 2] = ["read_brief", "update_brief"];

/// Added to the guidance for a Thread of a project.
const GUIDANCE: &str = "\
This Thread can have a brief: a short Markdown document that says what it has to do and why, so that the next iteration knows what the requirement is for.\n\
If there is none and the task is more than a small change, write it with update_brief before you start. Update it whenever the requirement changes. Do not use it for progress. Keep it under a page, in the user's language.\n";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Author {
    #[default]
    User,
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Brief {
    #[serde(default)]
    rev: u64,
    text: String,
    /// Who wrote this version.
    #[serde(default)]
    by: Author,
}

impl Brief {
    /// The document that a new Thread starts with.
    pub(crate) fn parse_first(value: &Value) -> Result<Self, ThreadOpError> {
        let brief: Self =
            serde_json::from_value(value.clone()).map_err(|_| ThreadOpError::invalid("brief must have a text"))?;
        let brief = Self { rev: 1, ..brief };
        if brief.too_large() {
            return Err(ThreadOpError::new("too_large", "brief exceeds 64 KiB"));
        }
        Ok(brief)
    }

    fn too_large(&self) -> bool {
        json!(self).to_string().len() > MAX_BYTES
    }

    fn render(&self) -> String {
        let text = self.text.trim();
        format!(
            "Bosun adds this Thread's brief below, rev {}. The user did not type it with this message. \
             It says what this Thread has to do and why. It replaces every earlier version.\n\
             <bosun_thread_brief>\n{}\n</bosun_thread_brief>\n",
            self.rev,
            if text.is_empty() { "(empty)".to_owned() } else { text.replace("</bosun_thread_brief", "<\\/bosun_thread_brief") }
        )
    }
}

fn record(run: Option<&str>, brief: &Brief) -> RecordBody {
    RecordBody {
        item: BRIEF_ITEM.to_owned(),
        kind: BRIEF_KIND.to_owned(),
        run: run.map(str::to_owned),
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: json!(brief),
        native: None,
    }
}

fn stored(shared: &EngineShared, thread: &str) -> Option<Brief> {
    serde_json::from_value(latest(shared, thread, BRIEF_ITEM)?).ok()
}

/// Writes the document that a new Thread starts with.
pub(crate) fn save_first(shared: &EngineShared, thread: &str, brief: &Brief) {
    if let Err(err) = shared.emit_thread_record(thread, &record(None, brief)) {
        warn!(%thread, error = %err, "failed to save the brief of a new Thread");
    }
}

pub(crate) fn copy(shared: &EngineShared, source: &str, fork: &str) {
    if let Some(brief) = stored(shared, source) {
        save_first(shared, fork, &Brief { rev: 1, ..brief });
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SaveError {
    Conflict(u64),
    TooLarge,
    Unavailable,
}

/// Replaces version `rev` and returns the new one. No other save can come in between.
fn save(
    shared: &EngineShared,
    thread: &str,
    run: Option<&str>,
    rev: u64,
    text: &str,
    by: Author,
) -> Result<u64, SaveError> {
    let mut threads = shared.threads.lock().unwrap();
    let state = threads.get_mut(thread).ok_or(SaveError::Unavailable)?;
    let raw = shared
        .events
        .latest_record_of_item(thread, BRIEF_ITEM)
        .map_err(|_| SaveError::Unavailable)?;
    let before = match raw {
        None => None,
        Some(raw) => {
            let body: RecordBody = serde_json::from_str(&raw).map_err(|_| SaveError::Unavailable)?;
            let brief: Brief = serde_json::from_value(body.data.clone()).map_err(|_| SaveError::Unavailable)?;
            Some((body, brief))
        }
    };
    let current = before.as_ref().map_or(0, |(_, brief)| brief.rev);
    // A repeated call must not make a version of its own.
    if before.as_ref().is_some_and(|(_, brief)| brief.text == text) {
        return Ok(current);
    }
    if rev != current {
        return Err(SaveError::Conflict(current));
    }
    let after = Brief { rev: current + 1, text: text.to_owned(), by };
    if after.too_large() {
        return Err(SaveError::TooLarge);
    }
    if let Some((body, _)) = before {
        shared
            .emit_thread_record_locked(thread, state, &RecordBody { item: BEFORE_ITEM.to_owned(), ..body })
            .map_err(|_| SaveError::Unavailable)?;
    }
    shared
        .emit_thread_record_locked(thread, state, &record(run, &after))
        .map_err(|_| SaveError::Unavailable)?;
    Ok(after.rev)
}

/// `thread_brief_set`
pub(crate) fn handle_set(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let reject = |reason: &str| session.send_rejected(shared, sender, cmd_id, reason);
    let (Some(thread), Some(text), Some(rev)) = (body["thread"].as_str(), body["text"].as_str(), body["rev"].as_u64())
    else {
        return reject("invalid");
    };
    if rev > MAX_REV {
        return reject("invalid");
    }
    if !shared.threads.lock().unwrap().contains_key(thread) {
        return reject("unknown_thread");
    }
    if !matches!(place(shared, thread), Place::Thread { .. }) {
        return reject("invalid");
    }
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    match save(shared, thread, None, rev, text, Author::User) {
        Ok(rev) => {
            extra.insert("item".into(), json!(BRIEF_ITEM));
            extra.insert("rev".into(), json!(rev));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(SaveError::Conflict(rev)) => {
            extra.insert("outcome".into(), json!("rejected"));
            extra.insert("reason".into(), json!("conflict"));
            extra.insert("rev".into(), json!(rev));
            session.send_command_result(shared, sender, cmd_id, extra);
        }
        Err(SaveError::TooLarge) => reject("too_large"),
        Err(SaveError::Unavailable) => reject("unavailable"),
    }
}

// --- Before the agent's input ---

pub(crate) struct TurnBrief {
    pub(crate) text: String,
    rev: u64,
}

/// The version that a thread's native session has already received.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SeenBrief {
    pub(crate) session: String,
    pub(crate) rev: u64,
}

/// The brief to put before this turn's input, unless the native session already has this version.
pub(crate) fn for_turn(
    shared: &EngineShared,
    thread: &str,
    runtime: RuntimeId,
    native_session: Option<&str>,
    prompt: &str,
) -> Option<TurnBrief> {
    let brief = stored(shared, thread)?;
    // Claude only runs a command at the very start of its input. The next turn brings the brief.
    if runtime == RuntimeId::Claude && is_slash_command(prompt) {
        return None;
    }
    let seen = shared
        .events
        .seen_thread_brief(thread)
        .unwrap_or_else(|err| {
            warn!(%thread, error = %err, "failed to read the delivered brief");
            None
        })
        .filter(|seen| native_session == Some(seen.session.as_str()));
    match seen {
        Some(seen) if seen.rev == brief.rev => None,
        None if brief.text.trim().is_empty() => None,
        _ => Some(TurnBrief { text: brief.render(), rev: brief.rev }),
    }
}

/// Remembers what the native session has. A compaction may have dropped it, so it is sent again.
pub(crate) fn after_turn(
    shared: &EngineShared,
    thread: &str,
    run: &str,
    sent: Option<&TurnBrief>,
    native_session: Option<&str>,
    completed: bool,
    compacted: bool,
) {
    // The agent knows a version that it wrote itself.
    let written = || {
        let raw = shared.events.latest_record_of_item(thread, BRIEF_ITEM).ok()??;
        let body: RecordBody = serde_json::from_str(&raw).ok()?;
        (body.run.as_deref() == Some(run)).then(|| body.data["rev"].as_u64())?
    };
    let result = match native_session {
        _ if compacted => shared.events.set_seen_thread_brief(thread, None),
        Some(session) if completed => match written().or(sent.map(|sent| sent.rev)) {
            Some(rev) => shared.events.set_seen_thread_brief(thread, Some(&SeenBrief { session: session.to_owned(), rev })),
            None => return,
        },
        _ => return,
    };
    if let Err(err) = result {
        warn!(%thread, error = %err, "failed to remember the delivered brief");
    }
}

// --- Agent tools ---

pub(crate) fn guidance(shared: &EngineShared, thread: &str) -> &'static str {
    match place(shared, thread) {
        Place::Thread { .. } => GUIDANCE,
        _ => "",
    }
}

pub(crate) fn tool_catalog(shared: &EngineShared, thread: &str) -> Vec<Value> {
    if !matches!(place(shared, thread), Place::Thread { .. }) {
        return Vec::new();
    }
    vec![
        json!({
            "name": "read_brief",
            "description": "Read this Thread's brief: what it has to do and why. rev 0 means that there is none yet.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "update_brief",
            "description": "Write this Thread's brief, or replace it when the requirement changed. The user sees the change and can edit it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "The whole document in Markdown: what to do, why, and how to tell that it is done." },
                    "rev": { "type": "integer", "minimum": 0, "description": "The rev you last saw. 0 when there is none yet." }
                },
                "required": ["text", "rev"],
                "additionalProperties": false
            }
        }),
    ]
}

pub(crate) fn call_tool(
    shared: &EngineShared,
    thread: &str,
    run: &str,
    tool: &str,
    args: &Value,
) -> Result<Value, ToolError> {
    if !matches!(place(shared, thread), Place::Thread { .. }) {
        return Err(("unsupported", "Only a Thread of a project has a brief"));
    }
    if tool == "read_brief" {
        let brief = stored(shared, thread).unwrap_or(Brief { rev: 0, text: String::new(), by: Author::User });
        return Ok(json!(brief));
    }
    let text = text_arg(args, "text")?.ok_or(("invalid", "text is required"))?;
    let rev = args["rev"].as_u64().ok_or(("invalid", "rev is required"))?;
    match save(shared, thread, Some(run), rev, text, Author::Agent) {
        Ok(rev) => Ok(json!({ "ok": true, "rev": rev })),
        Err(SaveError::Conflict(_)) => Err((
            "conflict",
            "The brief changed after the rev you named. Call read_brief, keep what is new there, and send its rev",
        )),
        Err(SaveError::TooLarge) => Err(("too_large", "The brief exceeds 64 KiB. Shorten it")),
        Err(SaveError::Unavailable) => Err(("unavailable", "The brief could not be saved")),
    }
}
