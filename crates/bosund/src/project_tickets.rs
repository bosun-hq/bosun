//! Work that is written down for later. A ticket has no machine and no agent yet, so it is not a
//! Thread: a Thread belongs to one machine for good. The project's main chat holds one record for each,
//! and the person's device creates the Thread once the ticket is started.
use std::collections::BTreeMap;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::warn;

use crate::engine::{gen_id, EngineSession, EngineShared, ThreadRuntimeState};
use crate::identity_ext::DeviceInfo;
use crate::project_context::{place, text_arg, Place, ToolError, MAX_BYTES};
use crate::protocol::RecordBody;
use crate::store::StoreError;
use crate::thread_brief::Author;
use crate::thread_ops::ThreadOpError;

const TICKET_KIND: &str = "project_ticket";
const MAX_TITLE_CHARS: usize = 200;
/// Limit of all open tickets of a project, as JSON. They travel in one command when the main chat moves.
const MAX_OPEN_BYTES: usize = 256 * 1024;

pub(crate) const TICKET_TOOLS: [&str; 3] = ["add_ticket", "list_tickets", "close_ticket"];

/// Added to the guidance for a project's main chat.
pub(crate) const GUIDANCE: &str = "\
When the user wants something written down for later, call add_ticket and do not start it. list_tickets shows the open ones. \
When you hand one over, put its document into the subtask's prompt, then call close_ticket.\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Open,
    /// Started or deleted.
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    id: String,
    #[serde(default)]
    rev: u64,
    title: String,
    /// The document its Thread starts with.
    #[serde(default)]
    text: String,
    #[serde(default = "open")]
    state: State,
    #[serde(default)]
    by: Author,
    #[serde(rename = "createdAt")]
    created_at: i64,
    /// The Thread it was started as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread: Option<String>,
}

fn open() -> State {
    State::Open
}

pub(crate) fn is_ticket_id(id: &str) -> bool {
    id.strip_prefix("tkt_").is_some_and(|rest| {
        (8..=64).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    })
}

impl Ticket {
    fn is_valid(&self) -> bool {
        is_ticket_id(&self.id)
            && !self.title.trim().is_empty()
            && !self.title.contains('\n')
            && self.title.chars().count() <= MAX_TITLE_CHARS
    }

    fn size(&self) -> usize {
        json!(self).to_string().len()
    }
}

/// The open tickets that a main chat brings along from the machine it was on.
pub(crate) fn parse_moved(value: &Value) -> Result<Vec<Ticket>, ThreadOpError> {
    let tickets: Vec<Ticket> =
        serde_json::from_value(value.clone()).map_err(|_| ThreadOpError::invalid("tickets must have id and title"))?;
    if !tickets.iter().all(Ticket::is_valid) {
        return Err(ThreadOpError::invalid("invalid ticket"));
    }
    if tickets.iter().map(Ticket::size).sum::<usize>() > MAX_OPEN_BYTES {
        return Err(ThreadOpError::new("too_large", "tickets exceed 256 KiB"));
    }
    Ok(tickets)
}

pub(crate) fn save_moved(shared: &EngineShared, chat: &str, tickets: &[Ticket]) {
    for ticket in tickets {
        let ticket = Ticket { rev: 1, state: State::Open, thread: None, ..ticket.clone() };
        if let Err(err) = shared.emit_thread_record(chat, &record(&ticket)) {
            warn!(%chat, error = %err, "failed to save a ticket that came along");
        }
    }
}

fn record(ticket: &Ticket) -> RecordBody {
    RecordBody {
        item: format!("itm_{}", ticket.id),
        kind: TICKET_KIND.to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: json!(ticket),
        native: None,
    }
}

fn all(shared: &EngineShared, chat: &str) -> Result<BTreeMap<String, Ticket>, StoreError> {
    let tickets = shared.events.items_of_kind(chat, TICKET_KIND)?.into_iter().filter_map(|raw| {
        let body: RecordBody = serde_json::from_str(&raw).ok()?;
        let ticket: Ticket = serde_json::from_value(body.data).ok()?;
        Some((ticket.id.clone(), ticket))
    });
    Ok(tickets.collect())
}

#[derive(Debug, PartialEq, Eq)]
enum SaveError {
    Conflict(u64),
    TooLarge,
    Unknown,
    Unavailable,
}

/// Changes one ticket and returns it. No other change can come in between.
fn save(
    shared: &EngineShared,
    chat: &str,
    change: impl FnOnce(&BTreeMap<String, Ticket>) -> Result<Ticket, SaveError>,
) -> Result<Ticket, SaveError> {
    let _ = shared.events.index_items(chat);
    let mut threads = shared.threads.lock().unwrap();
    let state = threads.get_mut(chat).filter(|state| state.is_project_chat()).ok_or(SaveError::Unavailable)?;
    let mut tickets = all(shared, chat).map_err(|_| SaveError::Unavailable)?;
    let mut after = change(&tickets)?;
    let before = tickets.remove(&after.id);
    let rev = before.as_ref().map_or(0, |before| before.rev);
    after.rev = rev;
    if before.as_ref() == Some(&after) {
        return Ok(after);
    }
    after.rev = rev + 1;
    if after.state == State::Open {
        let others = tickets.values().filter(|ticket| ticket.state == State::Open).map(Ticket::size).sum::<usize>();
        if after.size() > MAX_BYTES || others + after.size() > MAX_OPEN_BYTES {
            return Err(SaveError::TooLarge);
        }
    }
    shared.emit_thread_record_locked(chat, state, &record(&after)).map_err(|_| SaveError::Unavailable)?;
    Ok(after)
}

/// Closing wins over an edit made meanwhile, and closing twice changes nothing.
fn close(shared: &EngineShared, chat: &str, id: &str, thread: Option<&str>) -> Result<Ticket, SaveError> {
    save(shared, chat, |tickets| {
        let ticket = tickets.get(id).cloned().ok_or(SaveError::Unknown)?;
        if ticket.state == State::Closed {
            return Ok(ticket);
        }
        Ok(Ticket { state: State::Closed, text: String::new(), thread: thread.map(str::to_owned), ..ticket })
    })
}

/// `project_ticket_set` and `project_ticket_close`
pub(crate) fn handle(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let reject = |reason: &str| session.send_rejected(shared, sender, cmd_id, reason);
    let (Some(chat), Some(id)) = (body["thread"].as_str(), body["ticket"].as_str().filter(|id| is_ticket_id(id)))
    else {
        return reject("invalid");
    };
    let is_main_chat = shared.threads.lock().unwrap().get(chat).map(ThreadRuntimeState::is_project_chat);
    match is_main_chat {
        None => return reject("unknown_thread"),
        Some(false) => return reject("invalid"),
        Some(true) => {}
    }
    let saved = if body["op"] == "project_ticket_close" {
        close(shared, chat, id, body["startedAs"].as_str())
    } else {
        let (Some(rev), Some(title), Some(text)) = (body["rev"].as_u64(), body["title"].as_str(), body["text"].as_str())
        else {
            return reject("invalid");
        };
        let next = Ticket {
            id: id.to_owned(),
            rev,
            title: title.trim().to_owned(),
            text: text.to_owned(),
            state: State::Open,
            by: Author::User,
            created_at: Utc::now().timestamp_millis(),
            thread: None,
        };
        if !next.is_valid() {
            return reject("invalid");
        }
        save(shared, chat, |tickets| match tickets.get(id) {
            // Somebody started or deleted it meanwhile.
            Some(before) if before.state == State::Closed => Err(SaveError::Unknown),
            Some(before) if before.rev != rev => Err(SaveError::Conflict(before.rev)),
            Some(before) => Ok(Ticket { by: before.by, created_at: before.created_at, ..next }),
            None if rev != 0 => Err(SaveError::Conflict(0)),
            None => Ok(next),
        })
    };
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(chat));
    match saved {
        Ok(ticket) => {
            extra.insert("item".into(), json!(format!("itm_{id}")));
            extra.insert("rev".into(), json!(ticket.rev));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(SaveError::Conflict(rev)) => {
            extra.insert("outcome".into(), json!("rejected"));
            extra.insert("reason".into(), json!("conflict"));
            extra.insert("rev".into(), json!(rev));
            session.send_command_result(shared, sender, cmd_id, extra);
        }
        Err(SaveError::Unknown) => reject("unknown_item"),
        Err(SaveError::TooLarge) => reject("too_large"),
        Err(SaveError::Unavailable) => reject("unavailable"),
    }
}

// --- Agent tools ---

pub(crate) fn tool_catalog(shared: &EngineShared, thread: &str) -> Vec<Value> {
    if place(shared, thread) != Place::MainChat {
        return Vec::new();
    }
    vec![
        json!({
            "name": "add_ticket",
            "description": "Write down work for later without starting it. The user sees it on the project page and can start it there.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "The goal in one line." },
                    "text": { "type": "string", "description": "Optional. A short Markdown document: what to do and why. Its Thread starts with it." }
                },
                "required": ["title"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_tickets",
            "description": "List the tickets of this project that were not started yet, oldest first.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "close_ticket",
            "description": "Take a ticket off the list because you handed it to a subtask, or because the user no longer wants it.",
            "inputSchema": {
                "type": "object",
                "properties": { "ticket": { "type": "string", "description": "Its id from list_tickets." } },
                "required": ["ticket"],
                "additionalProperties": false
            }
        }),
    ]
}

pub(crate) fn call_tool(shared: &EngineShared, thread: &str, tool: &str, args: &Value) -> Result<Value, ToolError> {
    if place(shared, thread) != Place::MainChat {
        return Err(("unsupported", "Only the project's main chat has tickets"));
    }
    let saved = match tool {
        "add_ticket" => {
            let title = text_arg(args, "title")?.ok_or(("invalid", "title is required"))?;
            let ticket = Ticket {
                id: gen_id("tkt"),
                rev: 0,
                title: title.to_owned(),
                text: text_arg(args, "text")?.unwrap_or_default().to_owned(),
                state: State::Open,
                by: Author::Agent,
                created_at: Utc::now().timestamp_millis(),
                thread: None,
            };
            if !ticket.is_valid() {
                return Err(("invalid", "The title must be one line of at most 200 characters"));
            }
            // A repeated call must not add the same ticket twice.
            save(shared, thread, |tickets| {
                let same = |known: &&Ticket| {
                    known.state == State::Open && known.title == ticket.title && known.text == ticket.text
                };
                Ok(tickets.values().find(same).cloned().unwrap_or(ticket))
            })
        }
        "close_ticket" => {
            let id = text_arg(args, "ticket")?.ok_or(("invalid", "ticket is required"))?;
            close(shared, thread, id, None)
        }
        _ => {
            let tickets = all(shared, thread).map_err(|_| ("unavailable", "The tickets cannot be read right now"))?;
            let mut tickets: Vec<_> = tickets.into_values().filter(|ticket| ticket.state == State::Open).collect();
            tickets.sort_by_key(|ticket| ticket.created_at);
            let tickets: Vec<_> =
                tickets.iter().map(|t| json!({ "ticket": t.id, "title": t.title, "text": t.text, "by": t.by })).collect();
            return Ok(json!({ "tickets": tickets }));
        }
    };
    match saved {
        Ok(ticket) => Ok(json!({ "ok": true, "ticket": ticket.id })),
        Err(SaveError::Unknown) => Err(("unknown_ticket", "There is no such ticket")),
        Err(SaveError::TooLarge) => Err(("too_large", "The project's open tickets would be too large. Shorten the text")),
        Err(_) => Err(("unavailable", "The ticket could not be saved")),
    }
}
