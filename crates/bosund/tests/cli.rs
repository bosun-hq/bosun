//! The command line as a person meets it: the built program, its output and its exit status.
//! Counterpart of `apps/bosund/src/cli.test.ts`.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Home {
    dir: tempfile::TempDir,
}

struct Output {
    code: Option<i32>,
    out: String,
    err: String,
}

impl Home {
    fn new() -> Self {
        Self { dir: tempfile::tempdir().unwrap() }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().canonicalize().unwrap()
    }

    fn state(&self) -> PathBuf {
        self.path().join(".bosun")
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_bosund"));
        command
            .args(args)
            .env_clear()
            .env("HOME", self.path())
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", "/bin/sh")
            .current_dir(self.path())
            .stdin(Stdio::null());
        command
    }

    fn run(&self, args: &[&str]) -> Output {
        let output = self.command(args).output().unwrap();
        Output {
            code: output.status.code(),
            out: String::from_utf8(output.stdout).unwrap(),
            err: String::from_utf8(output.stderr).unwrap(),
        }
    }

    fn daemon(&self) -> Daemon {
        let child = self
            .command(&["daemon"])
            .env("BOSUN_DISABLE_LOCAL_RELAY", "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let daemon = Daemon(child);
        let deadline = Instant::now() + Duration::from_secs(20);
        while !self.state().join("bosund.sock").exists() {
            assert!(Instant::now() < deadline, "the daemon did not start");
            std::thread::sleep(Duration::from_millis(50));
        }
        daemon
    }
}

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn mistakes_in_the_command_line_exit_with_2() {
    let home = Home::new();
    let none = home.run(&[]);
    assert_eq!(none.code, Some(2));
    assert!(none.out.contains("Usage: bosund") && none.out.contains("BOSUN_HOME"));
    assert_eq!(home.run(&["help"]).code, Some(0));
    assert_eq!(home.run(&["nonsense"]).code, Some(2));
    let relative = home.run(&["service", "install", "--bin", "bosun"]);
    assert_eq!(relative.code, Some(2));
    assert_eq!(relative.err, "bosun: --bin must be an absolute path\nRun 'bosun help' for usage.\n");
    assert!(!home.state().exists());

    // Installed as `bosun`, the usage lines say so.
    let link = home.path().join("bosun");
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_bosund"), &link).unwrap();
    let named = Command::new(&link).args(["project", "--help"]).output().unwrap();
    assert!(String::from_utf8(named.stdout).unwrap().contains("Usage: bosun project"));
}

#[cfg(target_os = "linux")]
#[test]
fn an_invitation_can_start_with_a_dash() {
    let joined = Home::new().run(&["join", "--invite", "-bcdefghijklmnopqrstuA", "--relay", "ws://127.0.0.1:1"]);
    assert_eq!(joined.code, Some(1), "{}", joined.err);
    assert!(joined.out.contains("Pairing relay: ws://127.0.0.1:1"), "{}", joined.out);
}

#[test]
fn service_dry_run_prints_the_unit_and_changes_nothing() {
    let home = Home::new();
    let result = home.run(&["service", "install", "--dry-run", "--bin", "/opt/bosun/bin/bosun"]);
    assert_eq!(result.code, Some(0), "{}", result.err);
    let mac = cfg!(target_os = "macos");
    let variable = |path: PathBuf| {
        let path = path.display();
        if mac { format!("<key>BOSUN_HOME</key>\n    <string>{path}</string>\n") } else { format!("Environment=BOSUN_HOME={path}\n") }
    };
    let (unit, expected) = if mac {
        let unit = home.path().join("Library/LaunchAgents/dev.bosun.bosund.plist");
        let step = format!(r#"#   ["launchctl","bootstrap","gui/{}","{}"]"#, unsafe { libc::getuid() }, unit.display());
        let start = "    <string>/opt/bosun/bin/bosun</string>\n    <string>daemon</string>\n";
        (unit, ["<?xml version=\"1.0\"".to_owned(), start.to_owned(), step])
    } else {
        (home.path().join(".config/systemd/user/bosund.service"), [
            "[Unit]\n".to_owned(),
            "ExecStart=:/opt/bosun/bin/bosun daemon\n".to_owned(),
            r#"#   ["systemctl","--user","enable","--now","--","bosund.service"]"#.to_owned(),
        ])
    };
    assert!(result.out.starts_with(&format!("# {}\n{}", unit.display(), expected[0])), "{}", result.out);
    for text in [&expected[1], &expected[2], &variable(home.state())] {
        assert!(result.out.contains(text.as_str()), "{text} in {}", result.out);
    }
    assert_eq!(fs::read_dir(home.path()).unwrap().count(), 0);

    // Staging never takes this shell's BOSUN_HOME.
    for (args, expected) in [
        (vec!["service", "install", "--dry-run", "--staging"], home.path().join(".bosun-staging")),
        (vec!["service", "install", "--dry-run", "--staging", "--home", "/srv/staging"], "/srv/staging".into()),
    ] {
        let output = home.command(&args).env("BOSUN_HOME", home.state()).output().unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        if unsafe { libc::getuid() } == 0 {
            let err = String::from_utf8(output.stderr).unwrap();
            assert!(err.contains("run headless service management as the intended non-root user"));
        } else {
            assert!(text.contains(&variable(expected)), "{text}");
        }
    }
}

#[test]
fn service_status_exits_with_3_when_nothing_runs() {
    let home = Home::new();
    let result = home.run(&["service", "status"]);
    assert_eq!(result.code, Some(3), "{}", result.err);
    assert!(result.out.ends_with(": not installed\n"), "{}", result.out);
    let result = home.run(&["service", "uninstall"]);
    assert!(result.out.starts_with("not installed (") || result.err.contains("without sudo"));
}

#[test]
fn projects_are_registered_once_and_unsafe_directories_are_refused() {
    let home = Home::new();
    let site = home.path().join("My Site");
    fs::create_dir(&site).unwrap();
    let added = home.run(&["project", "add", "My Site", "--id", "prj_site"]);
    assert_eq!((added.code, added.out.as_str()), (Some(0), "registered prj_site\n"), "{}", added.err);
    assert_eq!(home.run(&["project", "add", "My Site"]).out, "registered prj_site\n");
    let list = home.run(&["project", "list"]).out;
    assert_eq!(list.split_whitespace().collect::<Vec<_>>(), ["prj_site", "~/My", "Site"]);
    for (path, reason) in [
        ("missing", "path does not exist"),
        (".", "home directory, and its ancestors cannot be projects"),
        (".bosun", "a project cannot overlap Bosun's state directory"),
    ] {
        let refused = home.run(&["project", "add", path]);
        assert_eq!(refused.code, Some(1));
        assert!(refused.err.starts_with("bosun: ") && refused.err.contains(reason), "{}", refused.err);
    }
    let other = home.path().join("other");
    fs::create_dir(&other).unwrap();
    let taken = home.run(&["project", "add", "other", "--id", "prj_site"]);
    assert_eq!(taken.code, Some(1));
    assert!(taken.err.contains("project id is unavailable for this directory"));
}

#[test]
fn identity_shows_public_keys_and_a_join_request_pins_the_account() {
    let home = Home::new();
    let shown = home.run(&["identity", "show", "--json"]);
    let info: serde_json::Value = serde_json::from_str(&shown.out).unwrap();
    assert_eq!(info["keyFile"], "~/.bosun/identity");
    assert!(info["account"].is_null());
    let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";
    assert_eq!(home.run(&["identity", "join-request", "--account", "nope"]).code, Some(2));
    let request = home.run(&["identity", "join-request", "--account", account]);
    let request: serde_json::Value = serde_json::from_str(&request.out).unwrap();
    assert_eq!(request["device"], info["device"]);
    assert_eq!(request["sign"], info["sign"]);
    let other = home.run(&["identity", "join-request", "--account", "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    assert_eq!(other.code, Some(2));
    assert!(other.err.contains(&format!("already pinned to {account}")));
}

#[test]
fn logs_prints_the_tail_and_follows_a_rotated_file() {
    let home = Home::new();
    let missing = home.run(&["logs"]);
    assert_eq!((missing.code, missing.out.as_str()), (Some(0), ""));
    assert_eq!(missing.err, "no daemon log yet (~/.bosun/logs/bosund.log)\n");
    assert_eq!(home.run(&["logs", "-f"]).code, Some(1));

    let log = home.state().join("logs/bosund.log");
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    fs::write(&log, "one\ntwo\nthree\n").unwrap();
    assert_eq!(home.run(&["logs", "-n", "2"]).out, "two\nthree\n");

    let mut child = home.command(&["logs", "-f", "-n", "1"]).stdout(Stdio::piped()).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    assert_eq!(lines.next().unwrap().unwrap(), "three");
    fs::OpenOptions::new().append(true).open(&log).unwrap().write_all(b"four\n").unwrap();
    assert_eq!(lines.next().unwrap().unwrap(), "four");
    fs::write(&log, "new\n").unwrap();
    assert_eq!(lines.next().unwrap().unwrap(), "new");
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn terminal_commands_change_the_local_policy() {
    let home = Home::new();
    assert_eq!(home.run(&["terminal", "policy", "disabled"]).out, "终端策略：disabled\n");
    assert_eq!(home.run(&["terminal", "list"]).out, "尚未授权任何项目终端\n");
    let policy = fs::read_to_string(home.state().join("terminal-policy.json")).unwrap();
    assert!(policy.contains(r#""localOverride":"disabled""#), "{policy}");
    let refused = home.run(&["terminal", "allow", "prj_x", "--device", "nope"]);
    assert_eq!(refused.code, Some(2));
    let unpaired = home.run(&["terminal", "allow", "prj_x"]);
    assert_eq!((unpaired.code, unpaired.err.as_str()), (Some(1), "bosun: 请先配对此机器\n"));
}

#[test]
fn a_running_daemon_shows_in_status_and_sign_out_stops_it_and_keeps_the_conversations() {
    let home = Home::new();
    let account = "acc_3uxtsdietc2wdvs2p3s27sleh3";
    assert_eq!(home.run(&["identity", "join-request", "--account", account]).code, Some(0));
    let mut daemon = home.daemon();
    let status = home.run(&["status"]).out;
    assert!(status.contains(&format!("daemon    running (pid {})\n", daemon.0.id())), "{status}");
    assert!(status.contains("0 threads, 0 records (wal)\n"), "{status}");
    assert!(status.contains("RUNTIME           VERSION       LOGIN"), "{status}");
    let checked = home.run(&["local-state", "show"]);
    assert_eq!(checked.code, Some(0), "{}", checked.out);
    assert!(checked.out.contains("eventlog.sqlite: ok\n"));
    let busy = home.run(&["local-state", "recover", "--into", "copy"]);
    assert_eq!((busy.code, home.path().join("copy").exists()), (Some(1), false));

    let signed_out = home.run(&["sign-out"]);
    assert_eq!(signed_out.code, Some(0));
    assert!(signed_out.out.starts_with("Signed out. The conversations of this machine are still in "), "{}", signed_out.out);
    assert!(daemon.0.wait().unwrap().success());
    assert!(home.state().join("identity").exists());
    assert!(home.state().join("eventlog.sqlite").exists());
    let again = home.run(&["sign-out"]);
    assert_eq!((again.code, again.out.as_str()), (Some(0), "This machine is not signed in to an account.\n"));

    let unconfirmed = home.run(&["sign-out", "--erase-conversations"]);
    assert_eq!(unconfirmed.code, Some(2));
    assert!(home.state().join("eventlog.sqlite").exists());
    let erased = home.run(&["sign-out", "--erase-conversations", "--yes"]);
    assert_eq!((erased.code, erased.out.as_str()), (Some(0), "Signed out. The conversations of this machine were erased.\n"));
    assert!(!home.state().join("identity").exists());
    assert!(!home.state().join("eventlog.sqlite").exists());
    assert!(home.run(&["status"]).out.contains("daemon    not running\n"));
}

#[test]
fn artifact_commands_ask_the_running_daemon() {
    let home = Home::new();
    let thread = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    assert_eq!(home.run(&["artifact", "push", "a.md", "--type", "pdf"]).code, Some(2));
    assert_eq!(home.run(&["artifact", "rm", "report"]).code, Some(2));
    let unnamed = home.run(&["artifact", "list"]);
    assert_eq!((unnamed.code, unnamed.err.as_str()), (Some(1), "bosun: invalid: BOSUN_THREAD_ID or --thread is required.\n"));
    let stopped = home.run(&["artifact", "list", "--thread", thread]);
    assert_eq!(stopped.code, Some(1));
    assert!(stopped.err.contains("Is it running?"), "{}", stopped.err);

    let _daemon = home.daemon();
    let list = home.command(&["artifact", "list"]).env("BOSUN_THREAD_ID", thread).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&list.stdout), "No artifacts.\n");
    let push = home.run(&["artifact", "push", "a.md", "--thread", thread]);
    assert_eq!((push.code, push.err.as_str()), (Some(1), "bosun: not_found: Thread is not available on this machine.\n"));
}

#[test]
fn a_state_directory_that_others_can_read_stops_every_command() {
    let home = Home::new();
    fs::create_dir(home.state()).unwrap();
    fs::set_permissions(home.state(), fs::Permissions::from_mode(0o755)).unwrap();
    for args in [&["daemon"][..], &["status"], &["project", "list"], &["identity", "show"]] {
        let refused = home.run(args);
        assert_eq!((refused.code, refused.out.as_str()), (Some(1), ""), "{args:?}");
        assert!(refused.err.starts_with("bosun: unsafe BOSUN_HOME directory: use a real directory"), "{}", refused.err);
    }
    assert_eq!(fs::metadata(home.state()).unwrap().permissions().mode() & 0o777, 0o755);
    assert_eq!(fs::read_dir(home.state()).unwrap().count(), 0);
}
