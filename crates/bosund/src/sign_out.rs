//! `bosun sign-out`: stops the daemon and removes what ties this machine to its account. The machine's
//! conversations stay and can be used without an account (`kept_threads`). Only `--erase-conversations`
//! deletes them too.
//!
//! The marker file is written first, so an interrupted sign-out is finished by the next start of the
//! daemon or the next command. It names what was asked for: one that says nothing never erases.
//! Project registrations, worktrees and scratch folders always stay.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};

use crate::config::{read_config, save_config, BosunPaths};
use crate::identity_ext::DeviceList;
use crate::service::{self, is_account_id, FileLockGuard};

const MARKER: &str = "enrollment-wipe.json";
const RETRY: &str = "local sign-out did not complete. Retry 'bosun sign-out'.";
const PENDING: &str = "local sign-out is pending. Retry 'bosun sign-out'.";
const DAEMON_EXIT: Duration = Duration::from_secs(15);

/// Credentials of the account, what the account set here, and files of a daemon that is gone.
const ACCOUNT_FILES: &[&str] = &[
    "relay-token",
    "terminal-access.json",
    "s3-storage.json",
    "app-ready.json",
    "bosund.pid",
    "bosund.sock",
    "pair.sock",
    "project-add.sock",
    "native-history.sock",
];
/// The key of this device. An account that removed the device only takes it back with a new one.
const DEVICE_FILES: &[&str] = &["identity", "machine-key.json", "editor-machine-id"];
/// What else goes when the conversations are erased.
const OTHER_FILES: &[&str] = &[
    "github-token",
    "terminal-policy.json",
    "permission-policy.json",
    "mcp-rules.json",
    "machine-prefs.json",
    "artifacts.json",
    "usage-sources.json",
    "workspace-cleanup.json",
];
const DATABASES: &[&str] = &[
    "eventlog.sqlite",
    "queue.sqlite",
    "usage.sqlite",
    "tasks.sqlite",
    "automation.sqlite",
    "commands.sqlite",
    LOCAL_RELAY,
];
const LOCAL_RELAY: &str = "local-relay.db";
/// Credentials that were handed to agents, and the certificate for direct connections.
const ACCOUNT_DIRECTORIES: &[&str] = &["secrets", "direct-tls"];
const DIRECTORIES: &[&str] = &["attachments", "blobs"];

/// In `local_relay_state`: the account relay said that this device is no longer in the account.
pub(crate) const REFUSED: &str = "account_refused_device";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignOut {
    /// The conversations stay on this machine.
    Keep,
    /// The conversations are deleted from this machine.
    Erase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Request {
    mode: SignOut,
    new_device: bool,
}

pub fn wipe_pending(paths: &BosunPaths) -> bool {
    fs::symlink_metadata(paths.home.join(MARKER)).is_ok()
}

fn lock(paths: &BosunPaths, name: &str) -> Result<Option<FileLockGuard>, String> {
    service::try_private_file_lock(&paths.home.join(format!(".{name}.lock"))).map_err(|err| err.to_string())
}

/// Held by one command at a time while it changes this machine's enrollment.
pub fn lock_operator(paths: &BosunPaths) -> Result<FileLockGuard, String> {
    lock(paths, "operator")?.ok_or_else(|| "another Bosun operation is using this enrollment".to_owned())
}

/// Finishes an interrupted sign-out before a command reads the enrollment.
pub fn finish_pending(paths: &BosunPaths) -> Result<(), String> {
    if !wipe_pending(paths) {
        return Ok(());
    }
    let _operator = lock_operator(paths)?;
    let Some(_daemon) = lock(paths, "daemon")? else {
        return Err(PENDING.into());
    };
    finish(paths).map_err(|_| PENDING.to_owned())
}

/// The daemon calls this once it holds its own lock.
pub fn finish_pending_as_daemon(paths: &BosunPaths) -> io::Result<()> {
    if wipe_pending(paths) { finish(paths) } else { Ok(()) }
}

fn local_relay(paths: &BosunPaths) -> Option<Connection> {
    let path = paths.home.join(LOCAL_RELAY);
    path.is_file().then(|| Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).ok()).flatten()
}

fn state(db: &Connection, key: &str) -> Option<String> {
    let sql = "SELECT v FROM local_relay_state WHERE k = ?1";
    db.query_row(sql, [key], |row| row.get(0)).optional().ok().flatten()
}

/// The account this machine is signed in to. The account it uses on its own is none.
pub fn signed_in_account(paths: &BosunPaths) -> Option<String> {
    let config = read_config(paths).ok().flatten();
    let db = local_relay(paths);
    let of = |key| db.as_ref().and_then(|db| state(db, key)).filter(|account| is_account_id(account));
    let own = of("local_origin_account")
        .or_else(|| of("account").filter(|_| db.as_ref().and_then(|db| state(db, "local_mode")).as_deref() == Some("1")));
    of("local_attached_account")
        .or_else(|| config.and_then(|config| config.account_id))
        .or_else(|| of("account"))
        .filter(|account| own.as_ref() != Some(account))
}

/// Returns false when there was nothing to do: no account to leave, or nothing here to erase.
pub fn sign_out(paths: &BosunPaths, mode: SignOut) -> Result<bool, String> {
    if fs::symlink_metadata(&paths.home).is_err() {
        return Ok(false);
    }
    let _operator = lock_operator(paths)?;
    let pending = wipe_pending(paths);
    if !pending && mode == SignOut::Keep && signed_in_account(paths).is_none() {
        return Ok(false);
    }
    // Erasing can still be asked for after a sign-out that was cut off. The reverse is too late.
    if !pending || mode == SignOut::Erase {
        write_marker(paths, Request { mode, new_device: false }).map_err(|_| RETRY.to_owned())?;
    }
    let deadline = Instant::now() + DAEMON_EXIT;
    let mut stopped = None;
    let _daemon = loop {
        if let Some(guard) = lock(paths, "daemon")? {
            break guard;
        }
        // The service manager can start the next daemon before this loop sees the lock free.
        if let Some(pid) = daemon_pid(paths).filter(|pid| stopped != Some(*pid)) {
            #[cfg(unix)]
            let _ = service::signal_process(pid, libc::SIGTERM);
            stopped = Some(pid);
        }
        if Instant::now() >= deadline {
            return Err(RETRY.into());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    if wipe_pending(paths) {
        finish(paths).map_err(|_| RETRY.to_owned())?;
    }
    Ok(true)
}

/// The recorded daemon, only when the process is still the one that wrote the record.
fn daemon_pid(paths: &BosunPaths) -> Option<u32> {
    let record = service::read_pid_record(&paths.pid_file)?;
    let (exe, started) = service::current_process_identity(record.pid)?;
    (service::is_process_alive(record.pid)
        && service::read_process_uid(record.pid) == Some(service::current_uid())
        && exe == record.exe
        && started == record.started_at)
        .then_some(record.pid)
}

/// Credentials of an account that a running daemon has left. The daemon keeps its own files.
pub(crate) fn remove_account_credentials(paths: &BosunPaths) {
    for name in ["relay-token", "terminal-access.json", "s3-storage.json"] {
        if let Err(err) = remove_file(&paths.home.join(name)) {
            tracing::error!(name, error = %err, "failed to remove a credential of the account");
        }
    }
    if let Err(err) = crate::prs::remove_saved_keys(&paths.home) {
        tracing::error!(error = %err, "failed to remove the keys that runtimes are signed in with");
    }
}

/// A running daemon left the account and its device key has to go: the next start does that.
pub(crate) fn ask_for_new_device(paths: &BosunPaths) -> io::Result<()> {
    write_marker(paths, Request { mode: SignOut::Keep, new_device: true })
}

/// A marker of an older version only said that a sign-out was under way. It must not erase anything
/// that is still there.
fn read_marker(paths: &BosunPaths) -> Request {
    let marker = fs::read_to_string(paths.home.join(MARKER)).ok();
    let marker: Value = marker.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    Request {
        mode: if marker["mode"] == "erase" { SignOut::Erase } else { SignOut::Keep },
        new_device: marker["newDevice"] == true,
    }
}

fn write_marker(paths: &BosunPaths, request: Request) -> io::Result<()> {
    let staging = paths.home.join(format!("{MARKER}.tmp"));
    remove_file(&staging)?;
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&staging)?;
    let mode = if request.mode == SignOut::Erase { "erase" } else { "keep" };
    let marker = json!({ "version": 2, "mode": mode, "newDevice": request.new_device });
    file.write_all(format!("{marker}\n").as_bytes())?;
    file.sync_all()?;
    fs::rename(&staging, paths.home.join(MARKER))?;
    sync_directory(&paths.home)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

fn remove_directory(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

/// Needs both locks. Every step can be repeated, and the marker goes last.
fn finish(paths: &BosunPaths) -> io::Result<()> {
    let mut request = read_marker(paths);
    let erase = request.mode == SignOut::Erase;
    let mut own_account = None;
    if !erase {
        // Decided before anything is gone that the decision needs.
        if !request.new_device && needs_new_device(paths) {
            request.new_device = true;
            write_marker(paths, request)?;
        }
        own_account = leave_account(paths, request.new_device)?;
    }

    crate::prs::remove_saved_keys(&paths.home)?;
    let mut files: Vec<PathBuf> = ACCOUNT_FILES.iter().map(|name| paths.home.join(name)).collect();
    if erase || request.new_device {
        files.extend(DEVICE_FILES.iter().map(|name| paths.home.join(name)));
    }
    if erase {
        files.extend(OTHER_FILES.iter().map(|name| paths.home.join(name)));
        for database in DATABASES {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                files.push(paths.home.join(format!("{database}{suffix}")));
            }
        }
        files.push(paths.daemon_log.clone());
    }
    for entry in fs::read_dir(&paths.home)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("editor-") && name.ends_with(".sock") {
            files.push(entry.path());
        }
    }
    for file in &files {
        remove_file(file)?;
    }
    for name in ACCOUNT_DIRECTORIES.iter().chain(DIRECTORIES.iter().filter(|_| erase)) {
        remove_directory(&paths.home.join(name))?;
    }
    if let Ok(Some(mut config)) = read_config(paths) {
        config.account_id = own_account;
        config.relay = None;
        config.live_relay = None;
        save_config(paths, &config).map_err(io::Error::other)?;
    }
    sync_directory(&paths.home)?;
    remove_file(&paths.home.join(MARKER))?;
    sync_directory(&paths.home)
}

/// Whether the account removed this device, or an earlier version already deleted its key.
fn needs_new_device(paths: &BosunPaths) -> bool {
    fs::symlink_metadata(&paths.identity).is_err() || is_removed_by_account(paths)
}

/// Whether the account that this machine is in no longer takes its device.
pub fn is_removed_by_account(paths: &BosunPaths) -> bool {
    if fs::symlink_metadata(&paths.identity).is_err() {
        return false;
    }
    let (Some(db), Some(account)) = (local_relay(paths), signed_in_account(paths)) else {
        return false;
    };
    let device = crate::config::load_or_create_identity(paths).map(|identity| identity.device).unwrap_or_default();
    state(&db, REFUSED).as_deref() == Some(account.as_str()) || is_removed(&db, &account, &device)
}

/// Whether the last device list of the account that this machine saw no longer has the device.
fn is_removed(db: &Connection, account: &str, device: &str) -> bool {
    let entries = db
        .prepare("SELECT envelope FROM local_relay_devs WHERE account = ?1 ORDER BY seq")
        .and_then(|mut stmt| stmt.query_map([account], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>());
    let (Ok(entries), Ok(mut list)) = (entries, DeviceList::new(account)) else {
        return false;
    };
    for entry in entries {
        if serde_json::from_str(&entry).is_ok_and(|entry| list.append(&entry).is_ok()) {
            continue;
        }
        return false;
    }
    list.get(device).is_some_and(|device| device.revoked_seq.is_some())
}

/// Forgets the account and what it told this machine. Returns the account the machine uses on its own;
/// that one belongs to the device key, so a new key takes a new one.
fn leave_account(paths: &BosunPaths, new_device: bool) -> io::Result<Option<String>> {
    let path = paths.home.join(LOCAL_RELAY);
    if !path.is_file() {
        return Ok(None);
    }
    let left = signed_in_account(paths);
    let leave = || -> rusqlite::Result<Option<String>> {
        let mut db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let tx = db.transaction()?;
        let get = |key: &str| -> rusqlite::Result<Option<String>> {
            let sql = "SELECT v FROM local_relay_state WHERE k = ?1";
            tx.query_row(sql, [key], |row| row.get(0)).optional()
        };
        let is_local = get("local_mode")?.as_deref() == Some("1");
        let own = match get("local_origin_account")? {
            Some(own) => Some(own),
            None => get("account")?.filter(|account| is_local && left.as_ref() != Some(account)),
        };
        let own = own.filter(|account| !new_device && is_account_id(account));
        for key in ["local_attached_account", "pair_relay", "pair_checkpoint", REFUSED] {
            tx.execute("DELETE FROM local_relay_state WHERE k = ?1", [key])?;
        }
        match &own {
            Some(own) => {
                let sql = "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?1), ('local_mode', '1')";
                tx.execute(sql, [own])?;
            }
            None => {
                let sql = "DELETE FROM local_relay_state WHERE k IN ('account', 'local_origin_account', 'local_mode')";
                tx.execute(sql, [])?;
            }
        }
        if let Some(left) = &left {
            for table in ["devs", "grants", "discs", "mailbox"] {
                tx.execute(&format!("DELETE FROM local_relay_{table} WHERE account = ?1"), [left])?;
            }
        }
        tx.commit()?;
        Ok(own)
    };
    match leave() {
        Ok(own) => Ok(own),
        // The conversations are in the event store. This file is set aside, not deleted.
        Err(rusqlite::Error::SqliteFailure(err, _))
            if matches!(err.code, rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt) =>
        {
            let aside = format!("{LOCAL_RELAY}.damaged-{}", chrono::Utc::now().timestamp_millis());
            for suffix in ["-wal", "-shm"] {
                remove_file(&paths.home.join(format!("{LOCAL_RELAY}{suffix}")))?;
            }
            fs::rename(&path, paths.home.join(aside))?;
            Ok(None)
        }
        Err(err) => Err(io::Error::other(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{load_or_create_config, load_or_create_identity};

    fn enrolled() -> (tempfile::TempDir, BosunPaths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(dir.path().join(".bosun"));
        let identity = load_or_create_identity(&paths).unwrap();
        let mut config = load_or_create_config(&paths, &identity).unwrap();
        config.account_id = Some("acc_3uxtsdietc2wdvs2p3s27sleh3".into());
        save_config(&paths, &config).unwrap();
        for name in ["eventlog.sqlite", "eventlog.sqlite-wal", "terminal-policy.json", "editor-7.sock", "projects.json"] {
            fs::write(paths.home.join(name), "x").unwrap();
        }
        for name in ["secrets", "blobs", "worktrees/a", "scratch/b"] {
            fs::create_dir_all(paths.home.join(name)).unwrap();
        }
        (dir, paths)
    }

    fn names(paths: &BosunPaths) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&paths.home)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    const AFTER_ERASING: &[&str] =
        &[".daemon.lock", ".operator.lock", "config.json", "logs", "projects.json", "scratch", "worktrees"];
    const CONVERSATIONS: &[&str] = &["eventlog.sqlite", "eventlog.sqlite-wal", "blobs", "projects.json", "scratch", "worktrees"];

    fn assert_kept(paths: &BosunPaths) {
        let names = names(paths);
        for name in CONVERSATIONS {
            assert!(names.iter().any(|there| there == name), "{name} is gone: {names:?}");
        }
        assert!(!paths.home.join("secrets").exists() && !paths.home.join("relay-token").exists());
        assert!(!wipe_pending(paths));
    }

    #[test]
    fn signing_out_keeps_the_conversations() {
        let (_dir, paths) = enrolled();
        fs::write(paths.home.join("relay-token"), "token").unwrap();
        let before = load_or_create_identity(&paths).unwrap().device;
        assert_eq!(sign_out(&paths, SignOut::Keep), Ok(true));
        assert_kept(&paths);
        assert!(read_config(&paths).unwrap().unwrap().account_id.is_none());
        assert_eq!(load_or_create_identity(&paths).unwrap().device, before);
        assert_eq!(sign_out(&paths, SignOut::Keep), Ok(false), "there is no account any more");
    }

    #[test]
    fn erasing_takes_the_conversations_and_keeps_the_projects() {
        let (_dir, paths) = enrolled();
        let before = load_or_create_identity(&paths).unwrap().device;
        assert_eq!(sign_out(&paths, SignOut::Erase), Ok(true));
        assert_eq!(names(&paths), AFTER_ERASING);
        assert!(read_config(&paths).unwrap().unwrap().account_id.is_none());
        assert_ne!(load_or_create_identity(&paths).unwrap().device, before);
    }

    #[test]
    fn a_machine_without_an_account_is_left_alone() {
        let (_dir, paths) = enrolled();
        let mut config = read_config(&paths).unwrap().unwrap();
        config.account_id = None;
        save_config(&paths, &config).unwrap();
        assert_eq!(sign_out(&paths, SignOut::Keep), Ok(false));
        assert!(paths.identity.exists() && paths.home.join("secrets").exists());
    }

    #[test]
    fn an_interrupted_sign_out_is_finished_later_and_never_turns_into_erasing() {
        // The older marker was written by versions that erased everything, and may have got this far.
        for (marker, has_key) in [("{\"version\":1}\n", false), ("", true), ("{\"version\":2,\"mode\":\"keep\"}", true)] {
            let (_dir, paths) = enrolled();
            fs::write(paths.home.join(MARKER), marker).unwrap();
            let before = load_or_create_identity(&paths).unwrap().device;
            if !has_key {
                fs::remove_file(&paths.identity).unwrap();
            }
            {
                let _daemon = lock(&paths, "daemon").unwrap().unwrap();
                assert_eq!(finish_pending(&paths), Err(PENDING.to_owned()));
            }
            finish_pending(&paths).unwrap();
            assert_kept(&paths);
            assert_eq!(load_or_create_identity(&paths).unwrap().device == before, has_key);
            finish_pending(&paths).unwrap();
        }
    }

    #[test]
    fn an_interrupted_erasing_is_finished_later() {
        let (_dir, paths) = enrolled();
        write_marker(&paths, Request { mode: SignOut::Erase, new_device: false }).unwrap();
        fs::remove_file(&paths.identity).unwrap();
        // Asking for a plain sign-out now does not bring anything back.
        assert_eq!(sign_out(&paths, SignOut::Keep), Ok(true));
        assert_eq!(names(&paths), AFTER_ERASING);
    }

    #[test]
    fn only_one_operation_runs_at_a_time() {
        let (_dir, paths) = enrolled();
        let _operator = lock_operator(&paths).unwrap();
        assert!(sign_out(&paths, SignOut::Keep).unwrap_err().contains("another Bosun operation"));
        assert!(paths.identity.exists());
    }

    #[test]
    fn the_account_is_forgotten_and_the_machines_own_one_stays() {
        let own = "acc_3uxtsdietc2wdvs2p3s27sleh4";
        for refused in [false, true] {
            let (_dir, paths) = enrolled();
            let before = load_or_create_identity(&paths).unwrap().device;
            let account = signed_in_account(&paths).unwrap();
            let db = Connection::open(paths.home.join(LOCAL_RELAY)).unwrap();
            db.execute_batch(
                "CREATE TABLE local_relay_state (k TEXT PRIMARY KEY, v TEXT);
                 CREATE TABLE local_relay_devs (account TEXT, seq INTEGER, envelope TEXT);
                 CREATE TABLE local_relay_grants (account TEXT);
                 CREATE TABLE local_relay_discs (account TEXT);
                 CREATE TABLE local_relay_mailbox (account TEXT);",
            )
            .unwrap();
            let mut values = vec![("account", own), ("local_origin_account", own), ("local_mode", "1"), ("local_attached_account", &account)];
            if refused {
                values.push((REFUSED, &account));
            }
            for (key, value) in values {
                db.execute("INSERT INTO local_relay_state VALUES (?1, ?2)", [key, value]).unwrap();
            }
            db.execute("INSERT INTO local_relay_devs VALUES (?1, 1, 'x'), (?2, 1, 'y')", [&account, own]).unwrap();
            assert_eq!(signed_in_account(&paths), Some(account.clone()));

            assert_eq!(sign_out(&paths, SignOut::Keep), Ok(true));
            assert_eq!(signed_in_account(&paths), None);
            // A device that its account removed can only come back with a new key.
            assert_eq!(load_or_create_identity(&paths).unwrap().device != before, refused);
            assert_eq!(state(&db, "account").as_deref(), (!refused).then_some(own));
            assert_eq!(read_config(&paths).unwrap().unwrap().account_id.as_deref(), (!refused).then_some(own));
            let left: Vec<String> = db
                .prepare("SELECT account FROM local_relay_devs")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect();
            assert_eq!(left, [own]);
            assert_kept(&paths);
        }
    }
}
