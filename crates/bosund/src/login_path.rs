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
use std::sync::{mpsc, LazyLock};
use std::time::{Duration, Instant};

use tokio::sync::watch;

use crate::config::user_home;
use crate::node_versions::node_tool_dirs;
use crate::service::tool_dirs;
use crate::terminal::unix_account;

const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
// The frame separates PATH from what startup files print.
const PRINT_PATH: &str = r#"printf '\000BOSUN_LOGIN_PATH\000%s\000' "$PATH""#;
const FRAME: &[u8] = b"\0BOSUN_LOGIN_PATH\0";
/// How long the start waits for the shell. A slower one goes on by itself for `PROBE_LIMIT`.
const START_WAIT: Duration = Duration::from_secs(2);
const PROBE_LIMIT: Duration = Duration::from_secs(60);
const VARIABLE_WAIT: Duration = Duration::from_secs(8);
const MAX_OUTPUT: usize = 64 * 1024;

/// PATH for the daemon: the login shell's directories, the inherited ones, then well-known tool directories.
/// Relative entries are dropped, since they would search a project for programs.
pub fn daemon_path(inherited: &OsStr) -> OsString {
    let home = user_home();
    let account = unix_account();
    // Another HOME must not read the operator's startup files.
    if home != Path::new(&account.homedir) {
        return join([inherited], &home);
    }
    let all = inherited.to_owned();
    let found = within(START_WAIT, &LATE, move || {
        let login = probe(&account.shell, &account.homedir, &account.username, PRINT_PATH, PROBE_LIMIT)?;
        Some(join([login.as_os_str(), &all], &home))
    });
    found.unwrap_or_else(|| join([inherited], &user_home()))
}

/// The PATH of a shell that took longer than the start waits. The environment can't change once threads run.
static LATE: LazyLock<watch::Sender<Option<OsString>>> = LazyLock::new(|| watch::Sender::new(None));

/// The PATH to find programs with, and to start them with.
pub(crate) fn current_path() -> Option<OsString> {
    LATE.borrow().clone().or_else(|| std::env::var_os("PATH"))
}

/// Changes when a slow shell has answered.
pub(crate) fn changes() -> watch::Receiver<Option<OsString>> {
    LATE.subscribe()
}

/// The answer of `find`. One that takes longer than `wait` goes to `late`.
fn within(
    wait: Duration,
    late: &'static watch::Sender<Option<OsString>>,
    find: impl FnOnce() -> Option<OsString> + Send + 'static,
) -> Option<OsString> {
    let (answer, answered) = mpsc::sync_channel(0);
    std::thread::spawn(move || {
        if let Some(path) = find() {
            // Fails once nobody waits any more.
            if let Err(mpsc::SendError(path)) = answer.send(path) {
                late.send_replace(Some(path));
            }
        }
    });
    answered.recv_timeout(wait).ok()
}

/// PATH for one-shot commands, which must not wait for a shell.
pub fn command_path(inherited: &OsStr) -> OsString {
    join([inherited], &user_home())
}

fn join<const N: usize>(paths: [&OsStr; N], home: &Path) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let tools = tool_dirs(home).into_iter().map(PathBuf::from).chain(node_tool_dirs(home));
    for dir in paths.iter().flat_map(std::env::split_paths).chain(tools) {
        if dir.is_absolute() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| paths[0].to_owned())
}

/// The first of `names` that the login shell sets. It is asked only when the person wants the value used.
pub(crate) fn shell_variable(names: &[&'static str]) -> Option<Vec<u8>> {
    use std::os::unix::ffi::OsStringExt;
    let account = unix_account();
    // Another HOME must not read the operator's startup files.
    if user_home() != Path::new(&account.homedir) {
        return None;
    }
    // The command line of a process is public, so it holds only the names.
    let print: String = names
        .iter()
        .map(|name| format!(r#"if [ -n "${name}" ]; then printf '\000BOSUN_LOGIN_PATH\000%s\000' "${name}"; exit; fi; "#))
        .collect();
    probe(&account.shell, &account.homedir, &account.username, &print, VARIABLE_WAIT).map(OsString::into_vec)
}

fn probe(shell: &str, home: &str, user: &str, print: &str, timeout: Duration) -> Option<OsString> {
    let mut child = Command::new(shell)
        .args(["-i", "-l", "-c", print])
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
    use tempfile::tempdir;

    fn shell(dir: &Path, script: &str) -> String {
        let path = dir.join("shell");
        crate::test_program::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn reads_path_from_a_login_shell_whatever_its_startup_files_print() {
        let dir = tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let sh = shell(dir.path(), "echo welcome; [ -z \"$BOSUN_HOME\" ] || exit 1; PATH=/opt/mine:$PATH; eval \"$4\"; sleep 5 &");
        let started = Instant::now();
        let path = probe(&sh, home, "me", PRINT_PATH, START_WAIT).unwrap();
        assert_eq!(path.to_str().unwrap(), format!("/opt/mine:{SYSTEM_PATH}"));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_shell_that_is_slower_than_the_start_is_heard_later() {
        static SLOW: LazyLock<watch::Sender<Option<OsString>>> = LazyLock::new(|| watch::Sender::new(None));
        assert_eq!(within(Duration::from_secs(5), &SLOW, || Some("/fast".into())).unwrap(), "/fast");
        let answer = || {
            std::thread::sleep(Duration::from_millis(300));
            Some("/slow".into())
        };
        assert_eq!(within(Duration::from_millis(20), &SLOW, answer), None);
        let deadline = Instant::now() + Duration::from_secs(5);
        while SLOW.borrow().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(SLOW.borrow().as_deref(), Some(OsStr::new("/slow")));
    }

    #[test]
    fn gives_up_on_a_shell_that_hangs_or_says_nothing() {
        let dir = tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let started = Instant::now();
        assert_eq!(probe(&shell(dir.path(), "sleep 30"), home, "me", PRINT_PATH, Duration::from_millis(200)), None);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(probe(&shell(dir.path(), "exit 1"), home, "me", PRINT_PATH, START_WAIT), None);
        assert_eq!(probe("/nonexistent", home, "me", PRINT_PATH, START_WAIT), None);
    }

    #[test]
    fn joins_without_duplicates_or_relative_entries() {
        let joined = join([OsStr::new("/a:.:/b"), OsStr::new("/b::/c")], Path::new("/h"));
        let text = joined.to_str().unwrap();
        assert!(text.starts_with("/a:/b:/c:"), "{text}");
        assert!(text.contains("/h/.local/bin"));
    }
}
