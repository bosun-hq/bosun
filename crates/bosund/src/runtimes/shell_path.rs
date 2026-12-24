//! The account's login-shell `PATH`, matching `apps/bosund/src/login-shell-path.ts`. A daemon started
//! by launchd or systemd has a minimal `PATH` that finds neither the CLIs nor their tools.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::config::user_home;

/// Joins the absolute directories once each. An empty or relative entry would search the project.
pub fn absolute_search_path<I: IntoIterator<Item = String>>(dirs: I) -> String {
    let mut out: Vec<String> = Vec::new();
    for dir in dirs {
        if dir.starts_with('/') && !dir.contains('\0') && !out.contains(&dir) {
            out.push(dir);
        }
    }
    out.join(":")
}

fn split(path: &str) -> impl Iterator<Item = String> + '_ {
    path.split(':').map(str::to_owned)
}

/// Directories to search after `PATH`, like `defaultExtraDirs` in `apps/bosund/src/runtimes.ts`.
pub fn default_extra_dirs(home: &Path) -> Vec<PathBuf> {
    let from_env = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from);
    let mise = from_env("MISE_DATA_DIR").unwrap_or_else(|| {
        from_env("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local/share")).join("mise")
    });
    vec![
        home.join(".local/bin"),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
        mise.join("shims"),
        home.join(".bun/bin"),
        home.join(".npm-global/bin"),
        "/usr/bin".into(),
        "/bin".into(),
        "/snap/bin".into(),
    ]
}

/// Read once per daemon, and only when the daemon runs in the account's own home.
pub fn login_shell_path() -> Option<&'static str> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(probe_account).as_deref()
}

#[cfg(unix)]
fn probe_account() -> Option<String> {
    let account = crate::terminal::lookup_unix_account();
    if Path::new(&account.homedir) != user_home() {
        return None;
    }
    probe(&account.shell, &account.homedir, &account.username)
}

#[cfg(not(unix))]
fn probe_account() -> Option<String> {
    None
}

/// The inherited `PATH`, behind the login shell's directories.
pub fn with_login_shell_path(inherited: &str) -> String {
    match login_shell_path() {
        Some(login) => absolute_search_path(split(login).chain(split(inherited))),
        None => inherited.to_owned(),
    }
}

/// `PATH` for the commands that Codex runs.
pub fn command_search_path(inherited: &str) -> String {
    login_shell_path().map(str::to_owned).unwrap_or_else(|| {
        let extra = default_extra_dirs(&user_home());
        let extra = extra.iter().map(|dir| dir.to_string_lossy().into_owned());
        absolute_search_path(
            split(inherited).chain(extra).chain(split("/usr/bin:/bin:/usr/sbin:/sbin")),
        )
    })
}

#[cfg(unix)]
fn probe(shell: &str, home: &str, user: &str) -> Option<String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    const SCRIPT: &str = r#"printf '\000BOSUN_LOGIN_PATH\000%s\000' "$PATH""#;
    const FRAME: &[u8] = b"\0BOSUN_LOGIN_PATH\0";
    const MAX_OUTPUT: usize = 64 * 1024;
    const TIMEOUT: Duration = Duration::from_secs(2);

    if !shell.starts_with('/') || !home.starts_with('/') {
        return None;
    }
    let mut command = Command::new(shell);
    command
        .args(["-i", "-l", "-c", SCRIPT])
        .current_dir(home)
        .env_clear()
        .envs([
            ("HOME", home),
            ("USER", user),
            ("SHELL", shell),
            ("TERM", "xterm-256color"),
            ("LANG", "C"),
            ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
            ("PWD", home),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Its own session keeps an interactive shell from taking over a terminal, and lets the
    // timeout end what the profile started too.
    // SAFETY: setsid is async-signal-safe and the closure touches no memory.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut chunk = [0u8; 4096];
        while let Ok(n @ 1..) = stdout.read(&mut chunk) {
            output.extend_from_slice(&chunk[..n]);
            let framed = output
                .windows(FRAME.len())
                .position(|w| w == FRAME)
                .map(|at| &output[at + FRAME.len()..])
                .and_then(|rest| Some(&rest[..rest.iter().position(|&b| b == 0)?]));
            if let Some(path) = framed {
                let _ = tx.send(String::from_utf8(path.to_vec()).ok());
                return;
            }
            if output.len() > MAX_OUTPUT {
                return;
            }
        }
    });
    let path = rx.recv_timeout(TIMEOUT).ok().flatten();
    // SAFETY: the child leads its own group and is not reaped yet.
    unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    let _ = child.wait();
    path.map(|p| absolute_search_path(split(&p))).filter(|p| !p.is_empty())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture_shell(dir: &Path, body: &str) -> String {
        let shell = dir.join("fixture-shell");
        std::fs::write(&shell, body).unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();
        shell.to_string_lossy().into_owned()
    }

    #[test]
    fn reads_the_login_path_past_startup_output_and_drops_relative_entries() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_string_lossy().into_owned();
        let shell = fixture_shell(
            dir.path(),
            "#!/bin/sh\n[ \"$#\" -eq 4 ] && [ \"$1\" = -i ] && [ \"$2\" = -l ] && [ \"$3\" = -c ] || exit 1\n\
             echo 'startup output'\nexport PATH=\"$HOME/login bin:relative::/usr/bin:/usr/bin\"\n\
             exec /bin/sh -c \"$4\"\n",
        );
        assert_eq!(probe(&shell, &home, "u").unwrap(), format!("{home}/login bin:/usr/bin"));
    }

    #[test]
    fn gives_up_on_a_missing_or_stuck_shell() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_string_lossy().into_owned();
        assert_eq!(probe("/nonexistent/shell", &home, "u"), None);
        let shell = fixture_shell(dir.path(), "#!/bin/sh\nsleep 30\n");
        let started = std::time::Instant::now();
        assert_eq!(probe(&shell, &home, "u"), None);
        assert!(started.elapsed().as_secs() < 10);
    }
}
