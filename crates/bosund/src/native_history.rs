//! Codex and Claude Code conversations that were started outside Bosun: finding their files and reading
//! what the person and the agent said.

use chrono::DateTime;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use crate::config::user_home;
use crate::protocol::RuntimeId;

const MAX_FILES: usize = 50;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 32 * 1024;
const MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// A file that changed this recently may belong to a running session.
const QUIET_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Message {
    /// Line in the file, from 1.
    pub(crate) index: usize,
    pub(crate) from_user: bool,
    pub(crate) text: String,
    pub(crate) ts: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct Session {
    pub(crate) runtime: RuntimeId,
    pub(crate) id: String,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
    pub(crate) cwd: Option<PathBuf>,
    pub(crate) model: Option<String>,
    pub(crate) messages: Vec<Message>,
    lines: Vec<String>,
}

impl Session {
    pub(crate) fn len(&self) -> usize {
        self.lines.len()
    }

    /// Identifies the first `through` lines.
    pub(crate) fn digest(&self, through: usize) -> String {
        let mut hash = Sha256::new();
        for line in &self.lines[..through] {
            hash.update(line);
            hash.update(b"\n");
        }
        hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Counts {
    pub(crate) skipped: u64,
    pub(crate) errors: u64,
}

pub(crate) fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME").filter(|dir| !dir.is_empty()).map_or_else(|| user_home().join(".codex"), PathBuf::from)
}

pub(crate) fn claude_home() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| user_home().join(".claude"), PathBuf::from)
}

/// Reads the conversations of the last 30 days, the newest first. `visit` returns whether to go on.
pub(crate) fn read_all(now: i64, counts: &mut Counts, mut visit: impl FnMut(Session, &mut Counts) -> bool) {
    for (runtime, root, depth) in
        [(RuntimeId::Codex, codex_home().join("sessions"), 6), (RuntimeId::Claude, claude_home().join("projects"), 1)]
    {
        let mut files = Vec::new();
        list(runtime, &root, depth, &mut files, counts);
        files.retain(|(_, changed, size)| {
            let read = (now - MAX_AGE_MS..=now - QUIET_MS).contains(changed) && *size <= MAX_FILE_BYTES;
            counts.skipped += u64::from(!read);
            read
        });
        files.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        counts.skipped += files.len().saturating_sub(MAX_FILES) as u64;
        files.truncate(MAX_FILES);
        let mut seen = HashSet::new();
        for (path, changed, size) in files {
            let text = match read(&path, changed, size) {
                Ok(Some(text)) => text,
                Ok(None) => {
                    counts.skipped += 1;
                    continue;
                }
                Err(_) => {
                    counts.errors += 1;
                    continue;
                }
            };
            match parse(runtime, &text, changed) {
                Err(()) => counts.errors += 1,
                Ok(Some(session)) if seen.insert(session.id.clone()) => {
                    if !visit(session, counts) {
                        return;
                    }
                }
                Ok(_) => counts.skipped += 1,
            }
        }
    }
}

fn changed_at(meta: &fs::Metadata) -> i64 {
    meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000
}

fn list(runtime: RuntimeId, dir: &Path, depth: usize, found: &mut Vec<(PathBuf, i64, u64)>, counts: &mut Counts) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => {
            counts.errors += u64::from(err.kind() != std::io::ErrorKind::NotFound);
            return;
        }
    };
    for entry in entries.flatten() {
        let (path, name) = (entry.path(), entry.file_name());
        let name = name.to_string_lossy();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() && depth > 0 {
            list(runtime, &path, depth - 1, found, counts);
        } else if meta.is_file()
            && name.ends_with(".jsonl")
            && (if runtime == RuntimeId::Codex { name.starts_with("rollout-") } else { depth == 0 })
        {
            found.push((path, changed_at(&meta), meta.len()));
        }
    }
}

/// `None` when the file is not the one that was listed any more, or changed meanwhile.
fn read(path: &Path, changed: i64, size: u64) -> std::io::Result<Option<String>> {
    let mut file: File = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let same = |meta: fs::Metadata| meta.is_file() && meta.len() == size && changed_at(&meta) == changed;
    if !same(file.metadata()?) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    (&mut file).take(size + 1).read_to_end(&mut bytes)?;
    if !same(file.metadata()?) || bytes.len() as u64 != size {
        return Ok(None);
    }
    String::from_utf8(bytes).map(Some).map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))
}

fn time(value: &Value) -> i64 {
    let parsed = value.as_str().and_then(|text| DateTime::parse_from_rfc3339(text).ok());
    parsed.map_or(0, |at| at.timestamp_millis().max(0))
}

fn text_parts(content: &Value, kind: &str, separator: &str) -> Option<String> {
    let parts = content.as_array()?.iter().filter(|part| part["type"] == kind);
    Some(parts.filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join(separator))
}

fn field(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    (!text.is_empty() && text.len() <= max && !text.chars().any(char::is_control)).then(|| text.to_owned())
}

/// `None` for a file without a conversation and for a session of Bosun itself.
fn parse(runtime: RuntimeId, text: &str, updated_at: i64) -> Result<Option<Session>, ()> {
    let mut session = Session {
        runtime,
        id: String::new(),
        created_at: 0,
        updated_at,
        cwd: None,
        model: None,
        messages: Vec::new(),
        lines: text.split('\n').filter(|line| !line.trim().is_empty()).map(str::to_owned).collect(),
    };
    for index in 0..session.lines.len() {
        let record: Value = serde_json::from_str(&session.lines[index]).map_err(|_| ())?;
        let ts = time(&record["timestamp"]);
        let message = if runtime == RuntimeId::Claude {
            let kind = record["type"].as_str().unwrap_or_default();
            let message = &record["message"];
            let spoken = matches!(kind, "user" | "assistant") && message["role"] == kind;
            let hidden = ["isSidechain", "isMeta", "isCompactSummary"].iter().any(|flag| record[*flag] == true);
            if !spoken || hidden {
                continue;
            }
            if record["entrypoint"] == "bosun" {
                return Ok(None);
            }
            let id = field(&record["sessionId"], 128).ok_or(())?;
            if session.id.is_empty() {
                session.id = id;
            } else if session.id != id {
                continue;
            }
            session.cwd = session.cwd.take().or_else(|| field(&record["cwd"], 4096).map(PathBuf::from));
            session.model = session.model.take().or_else(|| field(&message["model"], 256));
            let content = &message["content"];
            let text = content.as_str().map(str::to_owned).or_else(|| text_parts(content, "text", "\n"));
            (kind == "user", text)
        } else {
            let payload = &record["payload"];
            if record["type"] == "session_meta" && session.id.is_empty() {
                if payload["originator"] == "Bosun" {
                    return Ok(None);
                }
                session.id = field(&payload["id"], 128).ok_or(())?;
                session.cwd = field(&payload["cwd"], 4096).map(PathBuf::from);
                let started = time(&payload["timestamp"]);
                session.created_at = if started > 0 { started } else { ts };
            }
            if session.id.is_empty() {
                continue;
            }
            if record["type"] == "turn_context" {
                session.model = session.model.take().or_else(|| field(&payload["model"], 256));
            }
            // Raw request items also have injected context and repeat the messages.
            if record["type"] != "event_msg" {
                continue;
            }
            match (payload["type"].as_str(), payload["item"]["type"].as_str()) {
                (Some("user_message"), _) => (true, payload["message"].as_str().map(str::to_owned)),
                (Some("agent_message"), _) => (false, payload["message"].as_str().map(str::to_owned)),
                (Some("item_completed"), Some("UserMessage")) => (true, text_parts(&payload["item"]["content"], "text", "")),
                (Some("item_completed"), Some("AgentMessage")) => (false, text_parts(&payload["item"]["content"], "Text", "")),
                _ => continue,
            }
        };
        if session.created_at == 0 {
            session.created_at = ts;
        }
        let (from_user, text) = message;
        if let Some(text) = text.filter(|text| !text.is_empty() && text.len() <= MAX_MESSAGE_BYTES) {
            session.messages.push(Message { index: index + 1, from_user, text, ts });
        }
    }
    session.cwd = session.cwd.filter(|cwd| cwd.is_absolute());
    Ok((!session.id.is_empty() && !session.messages.is_empty()).then_some(session))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../../apps/bosund/src/native-history/fixtures/codex-0.172.0.jsonl");

    #[test]
    fn a_codex_file_gives_only_what_was_said() {
        let session = parse(RuntimeId::Codex, FIXTURE, 5).unwrap().unwrap();
        assert_eq!((session.id.as_str(), session.model.as_deref()), ("fixture-session", Some("fixture-model")));
        assert_eq!(session.cwd.as_deref(), Some(Path::new("/fixture/project")));
        let said: Vec<_> = session.messages.iter().map(|m| (m.index, m.from_user, m.text.as_str())).collect();
        assert_eq!(said.len(), 2);
        assert!(said[0].1 && said[0].2.starts_with("Show the "));
        assert_eq!(said[1], (7, false, "Fixture summary."));
        assert_ne!(session.digest(3), session.digest(4));
    }

    #[test]
    fn a_claude_file_gives_only_what_was_said_in_the_main_conversation() {
        let line = |extra: &str, role: &str, content: &str| {
            format!(
                r#"{{"type":"{role}","sessionId":"s1","cwd":"/work","timestamp":"2026-11-23T00:00:01Z",{extra}"message":{{"role":"{role}","model":"m","content":{content}}}}}"#
            )
        };
        let text = [
            r#"{"type":"summary","summary":"x"}"#.to_owned(),
            line("", "user", r#""hello""#),
            line(r#""isSidechain":true,"#, "user", r#""inner""#),
            line("", "assistant", r#"[{"type":"text","text":"a"},{"type":"tool_use"},{"type":"text","text":"b"}]"#),
        ]
        .join("\n");
        let session = parse(RuntimeId::Claude, &text, 5).unwrap().unwrap();
        let said: Vec<_> = session.messages.iter().map(|m| (m.index, m.text.as_str())).collect();
        assert_eq!(said, [(2, "hello"), (4, "a\nb")]);
        let own = text.replace(r#""type":"user","#, r#""type":"user","entrypoint":"bosun","#);
        assert!(parse(RuntimeId::Claude, &own, 5).unwrap().is_none());
        assert!(parse(RuntimeId::Claude, "{", 5).is_err());
    }
    #[test]
    fn a_real_claude_file_gives_what_was_said_and_the_pin_of_its_branch() {
        let text = include_str!("../tests/fixtures/claude-2.1.358/compacted.jsonl");
        let session = parse(RuntimeId::Claude, text, 5).unwrap().unwrap();
        let said: Vec<_> = session.messages.iter().map(|m| (m.index, m.from_user, m.text.as_str())).collect();
        assert_eq!(said, [
            (6, true, "one fish"), (21, false, "Reply to: one fish"),
            (30, true, "two fish"), (32, false, "Reply to: two fish"),
            (35, true, "three fish"), (37, false, "Reply to: three fish"),
            (53, true, "four fish"), (68, false, "Reply to: four fish"),
        ]);
        assert_eq!(session.cwd.as_deref(), Some(Path::new("/fixture/project")));
        let transcript = crate::claude_transcript::Transcript::parse(text).unwrap();
        assert_eq!((session.len(), session.digest(session.len())), (transcript.rows.len(), transcript.digest));
    }
}
