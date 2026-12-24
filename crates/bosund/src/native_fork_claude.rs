//! Branches a Claude Code session that was started outside Bosun, matching
//! `apps/bosund/src/adapters/claude/native-fork.ts`.
//!
//! The branch is the copy that `forkSession` of the Agent SDK 0.3.332 writes: every row gets a new id, its
//! links follow, and it names the row it comes from. Rows of any other kind than `user` and `assistant` are
//! not proven to survive that copy (§5.2, "comparison v2"), so a session with them is not branched.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, value::RawValue, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::account_store::NativeImport;
use crate::config::user_home;
use crate::crypto::sha256_parts;
use crate::native_fork::is_uuid;
use crate::native_history::claude_home;
use crate::protocol::RuntimeId;
use crate::runtimes::claude::terminal::none_runs;
use crate::runtimes::discovery::find_runtime_binary;
use crate::service::uuid_v4;
use crate::thread_move::RemoveFile;
use crate::usage_history::read_local_active_accounts_from_disk_filtered;

const MAX_FILES: usize = 50;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// A file that changed this recently may belong to a running session.
const QUIET: Duration = Duration::from_secs(10 * 60);
const MAX_CLOCK_SKEW: Duration = Duration::from_secs(60);
/// What `forkSession` leaves out of every row.
const DROPPED: [&str; 10] = [
    "teamName", "agentName", "sessionKind", "slug", "sourceToolAssistantUUID", "summarizedTurnPromptUuids",
    "droppedPromptUuids", "sentAsUuid", "rowsAheadOfPutBack", "turnAttributionKey",
];

/// A branch of a Claude Code session, and how far that got.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Fork {
    source: String,
    cwd: PathBuf,
    lines: usize,
    digest: String,
    state: PathBuf,
    account: Option<String>,
    /// Set before the copy is written, which finds it again after a crash.
    #[serde(default)]
    attempt: Option<Attempt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Attempt {
    /// The title of the copy.
    marker: String,
    before: Vec<String>,
}

/// Claude Code on this machine.
pub(crate) struct Local {
    state: PathBuf,
    executable: PathBuf,
}

impl Local {
    pub(crate) fn find() -> Option<Self> {
        let executable = find_runtime_binary(RuntimeId::Claude, &user_home())?;
        Some(Self { state: std::path::absolute(claude_home()).ok()?, executable })
    }
}

fn account() -> Option<String> {
    read_local_active_accounts_from_disk_filtered(Some(&[RuntimeId::Claude])).remove(&RuntimeId::Claude)
}

/// Checks that the session can be branched. The branch is made by the first turn.
pub(crate) async fn prepare(import: &NativeImport, cwd: &Path) -> Option<String> {
    let local = Local::find()?;
    let fork = Fork {
        source: import.session.clone(),
        cwd: cwd.to_path_buf(),
        lines: import.through,
        digest: import.digest.clone(),
        state: local.state.clone(),
        account: account(),
        attempt: None,
    };
    let (_, files) = scan(&fork)?;
    fork.verify(&local, files.get(&fork.source)?).await?;
    serde_json::to_string(&fork).ok()
}

pub(crate) async fn branch(fork: &mut Fork, local: &Local, save: &impl Fn(&Fork) -> Option<()>) -> Option<String> {
    let (directory, files) = scan(fork)?;
    let file = files.get(&fork.source)?;
    let source = fork.verify(local, file).await?;
    let session = if let Some(attempt) = &fork.attempt {
        let mut found = Vec::new();
        for (session, file) in &files {
            if *session != fork.source
                && !attempt.before.contains(session)
                && continues(&Transcript::read(file)?.rows, session, &source.rows, &fork.source, &attempt.marker)
            {
                found.push(session);
            }
        }
        let [session] = found[..] else { return None };
        session.clone()
    } else {
        // After a crash the copy must be among the files that are looked at.
        (files.len() < MAX_FILES).then_some(())?;
        let marker = format!("Bosun fork {}", uuid_v4());
        fork.attempt = Some(Attempt { marker: marker.clone(), before: files.keys().cloned().collect() });
        save(fork)?;
        let session = uuid_v4();
        (!files.contains_key(&session)).then_some(())?;
        let text = copy(&source, &fork.source, &session, &marker)?;
        continues(&Transcript::parse(&text)?.rows, &session, &source.rows, &fork.source, &marker).then_some(())?;
        let staged = stage(&directory, &text)?;
        fork.verify(local, file).await?;
        staged.publish(&session)?;
        session
    };
    fork.verify(local, file).await?;
    Some(session)
}

impl Fork {
    /// The source, when it is exactly the conversation that was imported and nobody works in it.
    async fn verify(&self, local: &Local, file: &Found) -> Option<Transcript> {
        (local.state == self.state && account() == self.account).then_some(())?;
        (file.changed <= SystemTime::now() - QUIET).then_some(())?;
        none_runs(&local.executable).await.then_some(())?;
        let source = Transcript::read(file)?;
        let is_import = source.rows.len() == self.lines
            && source.digest == self.digest
            && !source.rows.is_empty()
            && source.rows.iter().all(|row| row["cwd"] == json!(self.cwd));
        (is_import && normalize(&source.rows, &self.source, None).is_some()).then_some(source)
    }
}

struct Found {
    path: PathBuf,
    changed: SystemTime,
}

/// The recent sessions in the directory of the conversation. `None` when that can't be told completely.
fn scan(fork: &Fork) -> Option<(PathBuf, HashMap<String, Found>)> {
    (fs::canonicalize(&fork.cwd).ok()? == fork.cwd).then_some(())?;
    let projects = fs::canonicalize(&fork.state).ok()?.join("projects");
    own_directory(&projects)?;
    let directory = projects.join(project_key(&fork.cwd)?);
    let identity = own_directory(&directory)?;
    let now = SystemTime::now();
    let mut files = HashMap::new();
    for entry in fs::read_dir(&directory).ok()? {
        let path = entry.ok()?.path();
        if path.extension().is_none_or(|kind| kind != "jsonl") {
            continue;
        }
        let session = path.file_stem()?.to_str().filter(|id| is_uuid(id))?.to_owned();
        let meta = fs::symlink_metadata(&path).ok().filter(fs::Metadata::is_file)?;
        let changed = meta.modified().ok()?;
        if changed < now - MAX_AGE {
            continue;
        }
        let is_usable = files.len() < MAX_FILES && changed <= now + MAX_CLOCK_SKEW && meta.len() <= MAX_FILE_BYTES;
        is_usable.then(|| files.insert(session, Found { path, changed }))?;
    }
    (own_directory(&directory)? == identity).then_some((directory, files))
}

/// Identifies a directory that nobody else can change.
fn own_directory(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    let is_own = meta.is_dir() && meta.uid() == unsafe { libc::getuid() } && meta.mode() & 0o022 == 0;
    is_own.then(|| (meta.dev(), meta.ino()))
}

/// The name of Claude Code's directory for `cwd`. It counts in UTF-16, like JavaScript.
fn project_key(cwd: &Path) -> Option<String> {
    let units: Vec<u16> = cwd.to_str()?.encode_utf16().collect();
    let plain = |unit: &u16| u8::try_from(*unit).ok().filter(u8::is_ascii_alphanumeric).map_or('-', char::from);
    let mut key: String = units.iter().map(plain).collect();
    if key.len() > 200 {
        let hash = units.iter().fold(0i32, |hash, unit| hash.wrapping_mul(31).wrapping_add(i32::from(*unit)));
        key.truncate(200);
        key.push('-');
        key.push_str(&base36(hash.unsigned_abs()));
    }
    Some(key)
}

fn base36(mut number: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(number % 36, 36).unwrap_or('0'));
        number /= 36;
        if number == 0 {
            return digits.iter().rev().collect();
        }
    }
}

/// The whole file of a session.
struct Transcript {
    lines: Vec<String>,
    rows: Vec<Value>,
    digest: String,
}

impl Transcript {
    /// `None` too when the file is not the one that was listed any more, or changes meanwhile.
    fn read(found: &Found) -> Option<Self> {
        let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
        let mut file = OpenOptions::new().read(true).custom_flags(flags).open(&found.path).ok()?;
        let version = |meta: fs::Metadata| {
            (meta.dev(), meta.ino(), meta.len(), meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec())
        };
        let before = file.metadata().ok()?;
        let is_listed = before.is_file() && before.len() <= MAX_FILE_BYTES && before.modified().ok()? == found.changed;
        is_listed.then_some(())?;
        let (size, before) = (before.len(), version(before));
        let mut bytes = Vec::new();
        (&mut file).take(size + 1).read_to_end(&mut bytes).ok()?;
        let is_same = bytes.len() as u64 == size
            && version(file.metadata().ok()?) == before
            && version(fs::symlink_metadata(&found.path).ok()?) == before;
        is_same.then_some(())?;
        Self::parse(std::str::from_utf8(&bytes).ok()?)
    }

    fn parse(text: &str) -> Option<Self> {
        let lines: Vec<String> = text.split('\n').filter(|line| !line.trim().is_empty()).map(str::to_owned).collect();
        let row = |line: &String| serde_json::from_str(line).ok().filter(|row: &Value| row["type"].is_string());
        let rows = lines.iter().map(row).collect::<Option<Vec<Value>>>()?;
        let parts: Vec<&[u8]> = lines.iter().flat_map(|line| [line.as_bytes(), b"\n"]).collect();
        let digest = sha256_parts(&parts).iter().map(|byte| format!("{byte:02x}")).collect();
        Some(Self { lines, rows, digest })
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

    fn line(&self) -> String {
        let fields: Vec<String> = self.0.iter().map(|(key, value)| format!("{}:{}", json!(key), value.get())).collect();
        format!("{{{}}}\n", fields.join(","))
    }
}

/// Writes what `forkSession` writes for a session that only has `user` and `assistant` rows.
fn copy(source: &Transcript, session: &str, destination: &str, marker: &str) -> Option<String> {
    let ids: HashMap<&str, String> =
        source.rows.iter().map(|row| Some((row["uuid"].as_str()?, uuid_v4()))).collect::<Option<_>>()?;
    let link = |value: &Value| json!(value.as_str().and_then(|id| ids.get(id)));
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut text = String::new();
    for (at, (line, row)) in source.lines.iter().zip(&source.rows).enumerate() {
        let mut fields: Fields = serde_json::from_str(line).ok()?;
        fields.0.retain(|(key, _)| !DROPPED.contains(&key.as_str()));
        fields.set("uuid", &link(&row["uuid"]))?;
        fields.set("parentUuid", &link(&row["parentUuid"]))?;
        if !row["logicalParentUuid"].is_null() {
            fields.set("logicalParentUuid", &link(&row["logicalParentUuid"]))?;
        }
        fields.set("sessionId", &destination)?;
        if at + 1 == source.rows.len() {
            fields.set("timestamp", &now)?;
        }
        fields.set("isSidechain", &false)?;
        if row["type"] == "assistant" && row.get("requestSessionId").is_none() {
            fields.set("requestSessionId", &session)?;
        }
        fields.set("forkedFrom", &ForkedFrom { session_id: session, message_uuid: &row["uuid"] })?;
        text.push_str(&fields.line());
    }
    let title =
        Title { r#type: "custom-title", session_id: destination, custom_title: marker, uuid: uuid_v4(), timestamp: &now };
    text.push_str(&serde_json::to_string(&title).ok()?);
    text.push('\n');
    Some(text)
}

fn is_time(value: &Value) -> bool {
    value.as_str().is_some_and(|at| DateTime::parse_from_rfc3339(at).is_ok())
}

/// The rows without what a branch changes, and with places instead of ids. `None` when a row has something
/// that no branch may have. `origin` is given for the rows of a branch.
fn normalize(rows: &[Value], session: &str, origin: Option<(&[Value], &str)>) -> Option<Vec<Value>> {
    let mut places: HashMap<&str, usize> = HashMap::new();
    for (at, row) in rows.iter().enumerate() {
        let is_message = (row["type"] == "user" || row["type"] == "assistant")
            && row["message"].is_object()
            && row["message"]["role"] == row["type"]
            && row["sessionId"] == session
            && is_time(&row["timestamp"]);
        let id = row["uuid"].as_str().filter(|id| is_message && is_uuid(id))?;
        places.insert(id, at + 1).is_none().then_some(())?;
    }
    let normal = |(at, row): (usize, &Value)| {
        let mut row = row.as_object()?.clone();
        let is_assistant = row["type"] == "assistant";
        row.remove("sessionId");
        let forked_from = row.remove("forkedFrom");
        let sidechain = row.remove("isSidechain");
        let request = row.remove("requestSessionId");
        (is_assistant || request.is_none()).then_some(())?;
        let is_expected = match origin {
            Some((source, session)) => {
                let prior = &source[at];
                let requested = prior.get("requestSessionId").cloned().unwrap_or_else(|| json!(session));
                sidechain == Some(json!(false))
                    && forked_from == Some(json!({ "sessionId": session, "messageUuid": prior["uuid"] }))
                    && (!is_assistant || request == Some(requested))
            }
            None => {
                forked_from.is_none()
                    && sidechain.is_none_or(|value| value == false)
                    && request.is_none_or(|value| value.as_str().is_some_and(is_uuid))
            }
        };
        is_expected.then_some(())?;
        row.insert("uuid".to_owned(), json!(at + 1));
        if at + 1 == rows.len() {
            row.remove("timestamp");
        }
        for key in ["parentUuid", "logicalParentUuid"] {
            if let Some(link) = row.get_mut(key).filter(|link| !link.is_null()) {
                *link = json!(places.get(link.as_str()?)?);
            }
        }
        Some(Value::Object(row))
    };
    rows.iter().enumerate().map(normal).collect()
}

/// Whether `rows` are the source and nothing else, under the title `marker`.
fn continues(rows: &[Value], session: &str, source: &[Value], origin: &str, marker: &str) -> bool {
    let Some((title, rows)) = rows.split_last() else { return false };
    let is_title = title["uuid"].as_str().is_some_and(is_uuid)
        && is_time(&title["timestamp"])
        && *title
            == json!({
                "type": "custom-title", "sessionId": session, "customTitle": marker,
                "uuid": title["uuid"], "timestamp": title["timestamp"],
            });
    let is_branch = is_title && is_uuid(session) && session != origin && rows.len() == source.len();
    is_branch
        && normalize(source, origin, None)
            .is_some_and(|expected| normalize(rows, session, Some((source, origin))) == Some(expected))
}

/// The complete copy, not yet under a name that Claude Code reads.
struct Staged<'a> {
    directory: &'a Path,
    identity: (u64, u64),
    file: RemoveFile,
}

fn stage<'a>(directory: &'a Path, text: &str) -> Option<Staged<'a>> {
    (text.len() as u64 <= MAX_FILE_BYTES).then_some(())?;
    let identity = own_directory(directory)?;
    let staged = Staged { directory, identity, file: RemoveFile(directory.join(format!(".bosun-fork-{}", uuid_v4()))) };
    let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&staged.file.0).ok()?;
    file.write_all(text.as_bytes()).ok()?;
    file.sync_all().ok()?;
    Some(staged)
}

impl Staged<'_> {
    /// Never replaces another session.
    fn publish(self, session: &str) -> Option<()> {
        (own_directory(self.directory)? == self.identity).then_some(())?;
        fs::hard_link(&self.file.0, self.directory.join(format!("{session}.jsonl"))).ok()?;
        File::open(self.directory).ok()?.sync_all().ok()
    }
}

#[cfg(test)]
#[path = "native_fork_claude_tests.rs"]
mod tests;
