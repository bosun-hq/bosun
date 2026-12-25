//! `bosun sign-out`: stops the daemon and erases what ties this machine to its account.
//!
//! The marker file is written first, so an interrupted sign-out is finished by the next start of the
//! daemon or the next command. Project registrations, worktrees and scratch folders stay.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::config::{read_config, save_config, BosunPaths};
use crate::service::{self, FileLockGuard};

const MARKER: &str = "enrollment-wipe.json";
const RETRY: &str = "local sign-out did not complete. Retry 'bosun sign-out'.";
const PENDING: &str = "local sign-out is pending. Retry 'bosun sign-out'.";
const DAEMON_EXIT: Duration = Duration::from_secs(15);

const FILES: &[&str] = &[
    "identity",
    "machine-key.json",
    "handover-key.json",
    "relay-token",
    "github-token",
    "editor-machine-id",
    "terminal-access.json",
    "terminal-policy.json",
    "permission-policy.json",
    "mcp-rules.json",
    "machine-prefs.json",
    "artifacts.json",
    "usage-sources.json",
    "workspace-cleanup.json",
    "s3-storage.json",
    "app-ready.json",
    "bosund.pid",
    "bosund.sock",
    "pair.sock",
    "project-add.sock",
    "native-history.sock",
];
const DATABASES: &[&str] = &[
    "eventlog.sqlite",
    "queue.sqlite",
    "usage.sqlite",
    "tasks.sqlite",
    "automation.sqlite",
    "local-relay.db",
];
const DIRECTORIES: &[&str] = &["secrets", "attachments", "blobs", "direct-tls"];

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
    erase(paths).map_err(|_| PENDING.to_owned())
}

/// The daemon calls this once it holds its own lock.
pub fn finish_pending_as_daemon(paths: &BosunPaths) -> io::Result<()> {
    if wipe_pending(paths) { erase(paths) } else { Ok(()) }
}

/// Returns false when this machine had no account, which leaves everything in place.
pub fn sign_out(paths: &BosunPaths, enrolled: bool) -> Result<bool, String> {
    if fs::symlink_metadata(&paths.home).is_err() {
        return Ok(false);
    }
    let _operator = lock_operator(paths)?;
    if !wipe_pending(paths) {
        if !enrolled {
            return Ok(false);
        }
        write_marker(paths).map_err(|_| RETRY.to_owned())?;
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
        erase(paths).map_err(|_| RETRY.to_owned())?;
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

fn write_marker(paths: &BosunPaths) -> io::Result<()> {
    let staging = paths.home.join(format!("{MARKER}.tmp"));
    remove_file(&staging)?;
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&staging)?;
    file.write_all(b"{\"version\":1}\n")?;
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

/// Needs both locks. Every step can be repeated, and the marker goes last.
fn erase(paths: &BosunPaths) -> io::Result<()> {
    let mut files: Vec<PathBuf> = FILES.iter().map(|name| paths.home.join(name)).collect();
    for database in DATABASES {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            files.push(paths.home.join(format!("{database}{suffix}")));
        }
    }
    for entry in fs::read_dir(&paths.home)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("editor-") && name.ends_with(".sock") {
            files.push(entry.path());
        }
    }
    files.push(paths.daemon_log.clone());
    for file in &files {
        remove_file(file)?;
    }
    for name in DIRECTORIES {
        match fs::remove_dir_all(paths.home.join(name)) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err),
            _ => {}
        }
    }
    if let Ok(Some(mut config)) = read_config(paths) {
        config.account_id = None;
        config.relay = None;
        config.live_relay = None;
        save_config(paths, &config).map_err(io::Error::other)?;
    }
    sync_directory(&paths.home)?;
    remove_file(&paths.home.join(MARKER))?;
    sync_directory(&paths.home)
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

    const KEPT: &[&str] =
        &[".daemon.lock", ".operator.lock", "config.json", "logs", "projects.json", "scratch", "worktrees"];

    #[test]
    fn erases_the_enrollment_and_keeps_the_users_work() {
        let (_dir, paths) = enrolled();
        let before = load_or_create_identity(&paths).unwrap().device;
        assert_eq!(sign_out(&paths, true), Ok(true));
        assert_eq!(names(&paths), KEPT);
        assert!(read_config(&paths).unwrap().unwrap().account_id.is_none());
        // A device that its account revoked can only come back with a new key.
        assert_ne!(load_or_create_identity(&paths).unwrap().device, before);
    }

    #[test]
    fn a_machine_without_an_account_is_left_alone() {
        let (_dir, paths) = enrolled();
        assert_eq!(sign_out(&paths, false), Ok(false));
        assert!(paths.identity.exists());
    }

    #[test]
    fn an_interrupted_sign_out_is_finished_later() {
        let (_dir, paths) = enrolled();
        write_marker(&paths).unwrap();
        fs::remove_file(&paths.identity).unwrap();
        {
            let _daemon = lock(&paths, "daemon").unwrap().unwrap();
            assert_eq!(finish_pending(&paths), Err(PENDING.to_owned()));
            assert!(paths.home.join("eventlog.sqlite").exists());
        }
        finish_pending(&paths).unwrap();
        assert_eq!(names(&paths), KEPT);
        finish_pending(&paths).unwrap();
    }

    #[test]
    fn only_one_operation_runs_at_a_time() {
        let (_dir, paths) = enrolled();
        let _operator = lock_operator(&paths).unwrap();
        assert!(sign_out(&paths, true).unwrap_err().contains("another Bosun operation"));
        assert!(paths.identity.exists());
    }
}
