//! The PATH agents and tools run with (`apps/bosund/src/login-shell-path.ts`).
//!
//! launchd and systemd start the daemon with a fixed PATH, so `node`, `npx` or a CLI that a version manager puts on
//! the user's PATH would be missing. The login shell knows them; only its PATH is taken over.

use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::config::user_home;
use crate::service::tool_dirs;
use crate::terminal::unix_account;

const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
// The frame separates PATH from what startup files print.
const PRINT_PATH: &str = r#"printf '\000BOSUN_LOGIN_PATH\000%s\000' "$PATH""#;
const FRAME: &[u8] = b"\0BOSUN_LOGIN_PATH\0";
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_OUTPUT: usize = 64 * 1024;

/// PATH for the daemon: the login shell's directories, the inherited ones, then well-known tool directories.
/// Relative entries are dropped, since they would search a project for programs.
pub fn daemon_path(inherited: &OsStr) -> OsString {
    let home = user_home();
    let account = unix_account();
    // Another HOME must not read the operator's startup files.
    let login = (home == Path::new(&account.homedir))
        .then(|| probe(&account.shell, &account.homedir, &account.username, PROBE_TIMEOUT))
        .flatten()
        .unwrap_or_default();
    join([login.as_os_str(), inherited], &home)
}

/// PATH for one-shot commands, which must not wait for a shell.
pub fn command_path(inherited: &OsStr) -> OsString {
    join([inherited], &user_home())
}

fn join<const N: usize>(paths: [&OsStr; N], home: &Path) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let tools = tool_dirs(home).into_iter().map(PathBuf::from);
    for dir in paths.iter().flat_map(std::env::split_paths).chain(tools) {
        if dir.is_absolute() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| paths[0].to_owned())
}

fn probe(shell: &str, home: &str, user: &str, timeout: Duration) -> Option<OsString> {
    let mut child = Command::new(shell)
        .args(["-i", "-l", "-c", PRINT_PATH])
        .current_dir(home)
        .env_clear()
        .envs([
            ("HOME", home), ("USER", user), ("SHELL", shell), ("TERM", "xterm-256color"),
            ("LANG", "C"), ("PATH", SYSTEM_PATH), ("PWD", home),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // An interactive shell in the daemon's group could take over its terminal.
        .process_group(0)
        .spawn()
        .ok()?;
    let found = child.stdout.take().and_then(|out| read_framed(out, Instant::now() + timeout));
    // SAFETY: the child leads its own group and is not reaped yet, so the group id is still ours.
    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
    let _ = child.wait();
    found
}

/// Reads until the frame is complete. A startup file can leave a background process holding the pipe open.
fn read_framed(mut out: impl Read + AsRawFd, deadline: Instant) -> Option<OsString> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    while bytes.len() < MAX_OUTPUT {
        let left = deadline.checked_duration_since(Instant::now())?;
        let mut poll = libc::pollfd { fd: out.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: `poll` is one valid pollfd for a descriptor `out` owns.
        let ready = unsafe { libc::poll(&mut poll, 1, left.as_millis() as i32 + 1) };
        if ready == 0 {
            return None;
        }
        match out.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
        if let Some(start) = bytes.windows(FRAME.len()).position(|w| w == FRAME) {
            let rest = &bytes[start + FRAME.len()..];
            if let Some(end) = rest.iter().position(|b| *b == 0) {
                use std::os::unix::ffi::OsStringExt;
                return Some(OsString::from_vec(rest[..end].to_vec())).filter(|p| !p.is_empty());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn shell(dir: &Path, script: &str) -> String {
        let path = dir.join("shell");
        fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn reads_path_from_a_login_shell_whatever_its_startup_files_print() {
        let dir = tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let sh = shell(dir.path(), "echo welcome; [ -z \"$BOSUN_HOME\" ] || exit 1; PATH=/opt/mine:$PATH; eval \"$4\"; sleep 5 &");
        let started = Instant::now();
        let path = probe(&sh, home, "me", PROBE_TIMEOUT).unwrap();
        assert_eq!(path.to_str().unwrap(), format!("/opt/mine:{SYSTEM_PATH}"));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn gives_up_on_a_shell_that_hangs_or_says_nothing() {
        let dir = tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let started = Instant::now();
        assert_eq!(probe(&shell(dir.path(), "sleep 30"), home, "me", Duration::from_millis(200)), None);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(probe(&shell(dir.path(), "exit 1"), home, "me", PROBE_TIMEOUT), None);
        assert_eq!(probe("/nonexistent", home, "me", PROBE_TIMEOUT), None);
    }

    #[test]
    fn joins_without_duplicates_or_relative_entries() {
        let joined = join([OsStr::new("/a:.:/b"), OsStr::new("/b::/c")], Path::new("/h"));
        let text = joined.to_str().unwrap();
        assert!(text.starts_with("/a:/b:/c:"), "{text}");
        assert!(text.contains("/h/.local/bin"));
    }
}
