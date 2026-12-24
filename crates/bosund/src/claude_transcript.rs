//! The session files of Claude Code, and what a branch of one must hold (§5.2, "comparison v3").
//!
//! A branch is the copy that `forkSession` of the Agent SDK 0.3.332 writes: every row of the conversation
//! gets a new id, its links follow, and it names the row it comes from. Where `forkSession` leaves out
//! something that changes what the model is told, and for every kind of row that is not listed here, there
//! is no branch. The lists come from `forkSession` and from files that Claude Code 2.1.358 wrote.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, value::RawValue, Value};
use std::collections::{HashMap, HashSet};

use crate::crypto::sha256_parts;
use crate::native_fork::is_uuid;
use crate::service::uuid_v4;

/// The rows that the model is told again when the session goes on.
const CONVERSATION: [&str; 4] = ["user", "assistant", "system", "attachment"];
/// Rows about the whole session. A branch has the last one of each.
const SETTINGS: [&str; 2] = ["atis-latch", "tools-used"];
/// Rows that change nothing for the model. `mode`, `call-started`, `declined-call` and `last-prompt` are
/// only sometimes like that, see `is_known`.
const BOOKKEEPING: [&str; 13] = [
    // The names of the session. The branch has its own.
    "custom-title",
    "ai-title",
    "agent-name",
    // A log of the requests that were sent.
    "api-request",
    "api-request-blob",
    "api-request-route",
    "api-request-shape",
    // What the session cost so far.
    "cost-state",
    // Copies of edited files, for undoing the edits of the original.
    "file-history-snapshot",
    "file-history-delta",
    // Every turn of Bosun sets its own.
    "permission-mode",
    // The pull request in the status line.
    "pr-link",
    // A log of the messages that waited. The delivered ones are rows of the conversation too.
    "queue-operation",
];
/// What `forkSession` leaves out of a row: the name of the plan file, and two repetitions of links.
const DROPPED: [&str; 3] = ["slug", "sourceToolAssistantUUID", "summarizedTurnPromptUuids"];
/// It leaves these out as well, but no file was seen that shows what that does.
const UNPROVEN: [&str; 7] = [
    "teamName", "agentName", "sessionKind", "droppedPromptUuids", "sentAsUuid", "rowsAheadOfPutBack",
    "turnAttributionKey",
];
/// Where a row names other rows.
const LINKS: [&str; 9] = [
    "/parentUuid",
    "/logicalParentUuid",
    "/compactMetadata/preservedMessages/anchorUuid",
    "/compactMetadata/preservedMessages/uuids",
    "/compactMetadata/preservedMessages/allUuids",
    "/compactMetadata/preservedSegment/headUuid",
    "/compactMetadata/preservedSegment/anchorUuid",
    "/compactMetadata/preservedSegment/tailUuid",
    "/attachment/nameOnlyAnnouncements",
];

/// The whole file of a session.
pub(crate) struct Transcript {
    lines: Vec<String>,
    pub(crate) rows: Vec<Value>,
    pub(crate) digest: String,
}

impl Transcript {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let lines: Vec<String> = text.split('\n').filter(|line| !line.trim().is_empty()).map(str::to_owned).collect();
        let row = |line: &String| serde_json::from_str(line).ok().filter(|row: &Value| row["type"].is_string());
        let rows = lines.iter().map(row).collect::<Option<Vec<Value>>>()?;
        let parts: Vec<&[u8]> = lines.iter().flat_map(|line| [line.as_bytes(), b"\n"]).collect();
        let digest = sha256_parts(&parts).iter().map(|byte| format!("{byte:02x}")).collect();
        Some(Self { lines, rows, digest })
    }

    pub(crate) fn conversation(&self) -> Vec<&Value> {
        self.rows.iter().filter(|row| is_conversation(row)).collect()
    }

    /// Whether all of this session can be told again by a branch.
    pub(crate) fn can_branch(&self, session: &str) -> bool {
        self.expected(session).is_some()
    }

    /// The conversation without what a branch changes. `None` when a branch would lose something.
    fn expected(&self, session: &str) -> Option<Vec<Value>> {
        let answered: HashSet<&str> = self
            .rows
            .iter()
            .filter_map(|row| row["message"]["content"].as_array())
            .flatten()
            .filter_map(|part| part["tool_use_id"].as_str().filter(|_| part["type"] == "tool_result"))
            .collect();
        let is_answered = |call: &Value| call.as_str().is_some_and(|call| answered.contains(call));
        let is_known = |row: &Value| match row["type"].as_str().unwrap_or_default() {
            // Others change the instructions of the model.
            "mode" => row["mode"] == "normal",
            // Claude Code makes up what the conversation says about a call that got no result.
            "call-started" => is_answered(&row["toolUseId"]),
            "declined-call" => is_answered(&row["call"]["id"]),
            "atis-latch" => is_setting(row, "atis", session) && row["atis"].is_string(),
            "tools-used" => {
                let is_name = |tool: &Value| tool.as_str().is_some_and(|tool| !tool.is_empty());
                is_setting(row, "tools", session) && row["tools"].as_array().is_some_and(|tools| tools.iter().all(is_name))
            }
            "last-prompt" => true,
            kind => CONVERSATION.contains(&kind) || BOOKKEEPING.contains(&kind),
        };
        (self.rows.iter().all(is_known) && self.ends_at_its_end()).then_some(())?;
        normalize(&self.conversation(), session, None).filter(|rows| !rows.is_empty())
    }

    /// `last-prompt` says where the conversation goes on. After a rewind that is an earlier row, but a branch
    /// always goes on at the last one.
    fn ends_at_its_end(&self) -> bool {
        let Some(at) = self.rows.iter().rposition(|row| row["type"] == "last-prompt") else { return true };
        let leaf = &self.rows[at]["leafUuid"];
        let place = self.rows[..at].iter().position(|row| is_conversation(row) && row["uuid"] == *leaf);
        place.is_none_or(|place| !self.rows[place + 1..at].iter().any(is_message))
    }

    /// The lines that a branch repeats from the settings of this session.
    fn settings(&self, destination: &str) -> Option<Vec<String>> {
        let last = |kind: &&str| self.rows.iter().rposition(|row| row["type"] == **kind);
        let line = |at: usize| {
            let mut fields: Fields = serde_json::from_str(&self.lines[at]).ok()?;
            fields.set("sessionId", &destination)?;
            Some(fields.line())
        };
        SETTINGS.iter().filter_map(last).map(line).collect()
    }

    /// Writes what `forkSession` writes for this session.
    pub(crate) fn copy(&self, session: &str, destination: &str, marker: &str) -> Option<String> {
        let rows: Vec<_> = self.lines.iter().zip(&self.rows).filter(|(_, row)| is_conversation(row)).collect();
        let ids: HashMap<&str, String> =
            rows.iter().map(|(_, row)| Some((row["uuid"].as_str()?, uuid_v4()))).collect::<Option<_>>()?;
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut text = String::new();
        for (at, (line, row)) in rows.iter().enumerate() {
            let mut fields: Fields = serde_json::from_str(line).ok()?;
            fields.0.retain(|(key, _)| !DROPPED.contains(&key.as_str()));
            for link in LINKS.iter().filter_map(|path| Some((path.split('/').nth(1)?, row.pointer(path)?))) {
                fields.relink(link.0, link.1, &ids)?;
            }
            fields.set("uuid", ids.get(row["uuid"].as_str()?)?)?;
            fields.set("sessionId", &destination)?;
            if at + 1 == rows.len() {
                fields.set("timestamp", &now)?;
            }
            fields.set("isSidechain", &false)?;
            if row["type"] == "assistant" {
                fields.set("requestSessionId", &requested_by(row, session))?;
            }
            fields.set("forkedFrom", &ForkedFrom { session_id: session, message_uuid: &row["uuid"] })?;
            text.push_str(&fields.line());
        }
        text.extend(self.settings(destination)?);
        let title = Title {
            r#type: "custom-title", session_id: destination, custom_title: marker, uuid: uuid_v4(), timestamp: &now,
        };
        text.push_str(&serde_json::to_string(&title).ok()?);
        text.push('\n');
        Some(text)
    }

    /// Whether this is the conversation of `source` and nothing else, under the title `marker`.
    pub(crate) fn continues(&self, session: &str, source: &Self, origin: &str, marker: &str) -> bool {
        let Some((title, rows)) = self.rows.split_last() else { return false };
        let is_title = title["uuid"].as_str().is_some_and(is_uuid)
            && is_time(&title["timestamp"])
            && *title
                == json!({
                    "type": "custom-title", "sessionId": session, "customTitle": marker,
                    "uuid": title["uuid"], "timestamp": title["timestamp"],
                });
        let (Some(expected), Some(settings)) = (source.expected(origin), source.settings(session)) else { return false };
        let settings: Vec<Value> = settings.iter().filter_map(|line| serde_json::from_str(line).ok()).collect();
        let is_branch = is_title && is_uuid(session) && session != origin && rows.len() == expected.len() + settings.len();
        is_branch && {
            let (rows, rest) = rows.split_at(expected.len());
            let rows: Vec<&Value> = rows.iter().collect();
            rest == settings && normalize(&rows, session, Some((&source.conversation(), origin))) == Some(expected)
        }
    }
}

fn is_conversation(row: &Value) -> bool {
    row["type"].as_str().is_some_and(|kind| CONVERSATION.contains(&kind))
}

fn is_message(row: &Value) -> bool {
    row["type"] == "user" || row["type"] == "assistant"
}

/// Whether the row holds `key` for this session and nothing else.
fn is_setting(row: &Value, key: &str, session: &str) -> bool {
    row["sessionId"] == session && row.as_object().is_some_and(|row| row.len() == 3 && row.contains_key(key))
}

/// The session whose request an assistant row comes from.
fn requested_by(row: &Value, session: &str) -> Value {
    let known = [&row["requestSessionId"], &row["forkedFrom"]["sessionId"]].into_iter().find(|id| !id.is_null());
    known.cloned().unwrap_or_else(|| json!(session))
}

fn is_time(value: &Value) -> bool {
    value.as_str().is_some_and(|at| DateTime::parse_from_rfc3339(at).is_ok())
}

fn is_id(value: &Value) -> bool {
    value.as_str().is_some_and(is_uuid)
}

fn is_well_formed(row: &Value, session: &str) -> bool {
    let is_kind = match row["type"].as_str().unwrap_or_default() {
        "attachment" => row["attachment"]["type"].is_string(),
        // `forkSession` marks the first one as handled, and moves a link in the second one.
        "system" => row["subtype"].as_str().is_some_and(|kind| !["model_refusal_fallback", "voice_call_talk"].contains(&kind)),
        kind => row["message"]["role"] == kind,
    };
    let is_new_kind = UNPROVEN.iter().any(|key| row.get(key).is_some()) || !row["compactMetadata"]["runningTurnSends"].is_null();
    is_kind && !is_new_kind && row["sessionId"] == session && is_time(&row["timestamp"])
}

/// The rows without what a branch changes, and with places instead of ids. `None` when a row has something
/// that no branch may have. `origin` is given for the rows of a branch.
fn normalize(rows: &[&Value], session: &str, origin: Option<(&[&Value], &str)>) -> Option<Vec<Value>> {
    let mut places: HashMap<&str, usize> = HashMap::new();
    for (at, row) in rows.iter().enumerate() {
        let id = row["uuid"].as_str().filter(|id| is_well_formed(row, session) && is_uuid(id))?;
        places.insert(id, at + 1).is_none().then_some(())?;
    }
    let normal = |(at, row): (usize, &&Value)| {
        let mut row = (*row).clone();
        for path in LINKS {
            match row.pointer_mut(path) {
                None | Some(Value::Null) => {}
                Some(Value::Array(links)) => {
                    for link in links {
                        *link = json!(places.get(link.as_str()?)?);
                    }
                }
                Some(link) => *link = json!(places.get(link.as_str()?)?),
            }
        }
        let fields = row.as_object_mut()?;
        let is_assistant = fields["type"] == "assistant";
        fields.remove("sessionId");
        fields.insert("uuid".to_owned(), json!(at + 1));
        if at + 1 == rows.len() {
            fields.remove("timestamp");
        }
        let forked_from = fields.remove("forkedFrom");
        let sidechain = fields.remove("isSidechain");
        let request = fields.remove("requestSessionId");
        (is_assistant || request.is_none()).then_some(())?;
        let is_expected = match origin {
            Some((source, session)) => {
                let prior = source[at];
                sidechain == Some(json!(false))
                    && forked_from == Some(json!({ "sessionId": session, "messageUuid": prior["uuid"] }))
                    && (!is_assistant || request == Some(requested_by(prior, session)))
            }
            None => {
                for key in DROPPED {
                    fields.remove(key);
                }
                let is_origin = |from: Value| {
                    from.as_object().is_some_and(|from| from.len() == 2) && is_id(&from["sessionId"]) && is_id(&from["messageUuid"])
                };
                forked_from.is_none_or(is_origin)
                    && sidechain.is_none_or(|value| value == false)
                    && request.is_none_or(|id| is_id(&id))
            }
        };
        // What was said may be anything.
        let names_a_row = row.as_object()?.iter().any(|(key, value)| key != "message" && names_any(value, &places));
        (is_expected && !names_a_row).then_some(row)
    };
    rows.iter().enumerate().map(normal).collect()
}

/// Whether a link is left that this comparison does not know.
fn names_any(value: &Value, places: &HashMap<&str, usize>) -> bool {
    match value {
        Value::String(text) => places.contains_key(text.as_str()),
        Value::Array(values) => values.iter().any(|value| names_any(value, places)),
        Value::Object(fields) => fields.values().any(|value| names_any(value, places)),
        _ => false,
    }
}

/// The fields of a row as they are written, in their order.
struct Fields(Vec<(String, Box<RawValue>)>);

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Reader;
        impl<'de> Visitor<'de> for Reader {
            type Value = Fields;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Fields, A::Error> {
                let mut fields = Vec::new();
                while let Some(field) = map.next_entry()? {
                    fields.push(field);
                }
                Ok(Fields(fields))
            }
        }
        deserializer.deserialize_map(Reader)
    }
}

// Claude Code looks for some fields as text, so the order of `forkSession` stays.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ForkedFrom<'a> {
    session_id: &'a str,
    message_uuid: &'a Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Title<'a> {
    r#type: &'a str,
    session_id: &'a str,
    custom_title: &'a str,
    uuid: String,
    timestamp: &'a str,
}

impl Fields {
    fn set(&mut self, key: &str, value: &impl Serialize) -> Option<()> {
        let value = serde_json::value::to_raw_value(value).ok()?;
        match self.0.iter_mut().find(|(name, _)| name == key) {
            Some((_, old)) => *old = value,
            None => self.0.push((key.to_owned(), value)),
        }
        Some(())
    }

    /// Puts the new ids in place of `links` inside of the field `key`.
    fn relink(&mut self, key: &str, links: &Value, ids: &HashMap<&str, String>) -> Option<()> {
        let (_, field) = self.0.iter_mut().find(|(name, _)| name == key)?;
        for link in links.as_array().map_or(std::slice::from_ref(links), Vec::as_slice) {
            let Some(old) = link.as_str() else { continue };
            let text = field.get().replace(&format!("\"{old}\""), &format!("\"{}\"", ids.get(old)?));
            *field = RawValue::from_string(text).ok()?;
        }
        Some(())
    }

    fn line(&self) -> String {
        let fields: Vec<String> = self.0.iter().map(|(key, value)| format!("{}:{}", json!(key), value.get())).collect();
        format!("{{{}}}\n", fields.join(","))
    }
}

#[cfg(test)]
#[path = "claude_transcript_tests.rs"]
mod tests;
