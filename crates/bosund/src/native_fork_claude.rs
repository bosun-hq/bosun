//! Branches a Claude Code session that was started outside Bosun, matching
//! `apps/bosund/src/adapters/claude/native-fork.ts`.
//!
//! What the branch holds is in `claude_transcript.rs`.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::account_store::NativeImport;
use crate::claude_transcript::Transcript;
use crate::config::user_home;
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
                && read(file)?.continues(session, &source, &fork.source, &attempt.marker)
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
        let text = source.copy(&fork.source, &session, &marker)?;
        Transcript::parse(&text)?.continues(&session, &source, &fork.source, &marker).then_some(())?;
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
        let source = read(file)?;
        let is_import = source.rows.len() == self.lines && source.digest == self.digest && self.is_place_of(&source);
        (is_import && source.can_branch(&self.source)).then_some(source)
    }

    /// Whether the session was started here. Claude Code may have gone into directories below since.
    fn is_place_of(&self, source: &Transcript) -> bool {
        let rows = source.conversation();
        rows.first().is_some_and(|row| row["cwd"] == json!(self.cwd))
            && rows.iter().all(|row| row["cwd"].as_str().is_some_and(|cwd| Path::new(cwd).starts_with(&self.cwd)))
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

/// The whole file of a session. `None` too when the file is not the one that was listed any more, or changes
/// meanwhile.
fn read(found: &Found) -> Option<Transcript> {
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
    Transcript::parse(std::str::from_utf8(&bytes).ok()?)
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
