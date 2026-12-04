use super::*;
use std::{
    io::{BufRead, BufReader},
    os::unix::{fs::PermissionsExt, net::UnixListener},
    thread::{self, JoinHandle},
};
use tempfile::{Builder, TempDir};

const CURRENT: &str = "dev_abcdefghijklmnopqrstuvwxyz";
const LEGACY: &str = "bcdefghijklmnopqrstuvwxyza";
const REMOTE: &str = "dev_bcdefghijklmnopqrstuvwxyza";

fn temp() -> TempDir {
    // Darwin limits Unix socket names to 103 bytes, including the path to the fixture.
    Builder::new().prefix("b740-").tempdir_in("/tmp").unwrap()
}

fn state(root: &Path, name: &str, id: &str, pid: u32) -> PathBuf {
    let path = root.join(name);
    fs::create_dir(&path).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(path.join("bosund.pid"), json!({ "pid": pid }).to_string()).unwrap();
    fs::write(path.join("editor-machine-id"), id).unwrap();
    fs::write(
        path.join("config.json"),
        json!({ "device": { "id": LEGACY } }).to_string(),
    )
    .unwrap();
    path
}

fn listen(state: &Path, pid: u32) -> UnixListener {
    UnixListener::bind(state.join(format!("editor-{pid}.sock"))).unwrap()
}

fn serve(listener: UnixListener, statuses: &[u16]) -> JoinHandle<Vec<(String, String)>> {
    let statuses = statuses.to_vec();
    thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let mut requests = Vec::new();
        for status in statuses {
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("expected a local connection: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut request = String::new();
            assert_ne!(reader.read_line(&mut request).unwrap(), 0);
            let mut body_length = 0;
            loop {
                let mut header = String::new();
                assert_ne!(reader.read_line(&mut header).unwrap(), 0);
                if header == "\r\n" {
                    break;
                }
                if let Some(length) = header.strip_prefix("Content-Length: ") {
                    body_length = length.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; body_length];
            reader.read_exact(&mut body).unwrap();
            requests.push((request, String::from_utf8(body).unwrap()));
            write!(
                stream,
                "HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        }
        requests
    })
}

#[test]
fn verified_custom_home_dispatches_only_current_and_legacy_ids() {
    let root = temp();
    let pid = std::process::id();
    let default = state(root.path(), ".bosun", REMOTE, pid);
    let custom = state(root.path(), "custom state", CURRENT, pid);
    let default_listener = listen(&default, pid);
    let server = serve(listen(&custom, pid), &[204, 204, 204]);
    let chosen = preferred_home(
        Some(custom.clone()),
        || Ok(Some(default)),
        Some(root.path()),
    )
    .unwrap();
    assert_eq!(chosen, custom);
    let daemon = resolve(&chosen).unwrap().unwrap();
    assert_eq!(daemon.machine_id, CURRENT);
    assert_eq!(daemon.legacy_machine_id.as_deref(), Some(LEGACY));
    assert_eq!(
        daemon.open(&json!({ "machineId": REMOTE, "path": "/fixture/project" })),
        Err("EDITOR_WRONG_MACHINE".into())
    );
    for id in [CURRENT, LEGACY] {
        daemon.open(&json!({ "machineId": id, "editor": "reveal", "root": "/fixture/project", "path": "/fixture/project" })).unwrap();
    }
    let requests = server.join().unwrap();
    default_listener.set_nonblocking(true).unwrap();
    assert_eq!(
        default_listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    assert_eq!(
        requests[0],
        (
            format!("GET /identity?machineId={CURRENT}&legacyMachineId={LEGACY} HTTP/1.1\r\n"),
            String::new()
        )
    );
    assert_eq!(requests[1].0, "POST /open HTTP/1.1\r\n");
    assert_eq!(
        serde_json::from_str::<Value>(&requests[2].1).unwrap()["machineId"],
        LEGACY
    );
}

#[test]
fn older_daemon_must_confirm_both_ids_without_receiving_any_path() {
    let root = temp();
    let pid = std::process::id();
    let home = state(root.path(), ".bosun", CURRENT, pid);
    let server = serve(listen(&home, pid), &[405, 400, 400]);
    assert!(resolve(&home).unwrap().is_some());
    let requests = server.join().unwrap();
    for ((request, body), id) in requests[1..].iter().zip([CURRENT, LEGACY]) {
        assert_eq!(request, "POST /open HTTP/1.1\r\n");
        assert_eq!(
            serde_json::from_str::<Value>(body).unwrap(),
            json!({ "machineId": id })
        );
    }
    fs::remove_file(home.join(format!("editor-{pid}.sock"))).unwrap();
    let server = serve(listen(&home, pid), &[405, 403]);
    assert!(resolve(&home).is_err());
    server.join().unwrap();
}

#[test]
fn stale_socket_wrong_peer_pid_and_mismatched_id_do_not_identify_the_host() {
    let root = temp();
    let pid = std::process::id();
    let stale = state(root.path(), "stale", CURRENT, pid);
    drop(listen(&stale, pid));
    assert!(resolve(&stale).unwrap().is_none());

    let wrong_pid = pid + 1;
    let wrong_peer = state(root.path(), "wrong peer", CURRENT, wrong_pid);
    let _listener = listen(&wrong_peer, wrong_pid);
    assert!(resolve(&wrong_peer).unwrap().is_none());

    let mismatch = state(root.path(), "mismatch", REMOTE, pid);
    let server = serve(listen(&mismatch, pid), &[403]);
    assert!(resolve(&mismatch).is_err());
    assert!(server.join().unwrap()[0].0.contains(REMOTE));
}

#[test]
fn invalid_explicit_home_never_falls_back_to_the_default() {
    let root = temp();
    for path in [PathBuf::from("relative"), root.path().join("../invalid")] {
        assert!(
            preferred_home(
                Some(path),
                || panic!("explicit home must win"),
                Some(root.path())
            )
            .is_none()
        );
    }
    assert_eq!(
        preferred_home(None, || Ok(None), Some(root.path())),
        Some(root.path().join(".bosun"))
    );
}

#[cfg(target_os = "macos")]
#[test]
fn staging_resolves_the_installed_custom_socket_with_production_also_present() {
    use bosun_credentials::staging_daemon_home;

    let root = temp();
    let home = root.path().canonicalize().unwrap();
    let pid = std::process::id();
    let production = state(&home, ".bosun", REMOTE, pid);
    let staging = state(&home, "custom staging", CURRENT, pid);
    let agents = home.join("Library/LaunchAgents");
    fs::create_dir_all(&agents).unwrap();
    let plist = agents.join("dev.bosun.bosund.staging.plist");
    fs::write(&plist, format!(
        "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict>\
        <key>Label</key><string>dev.bosun.bosund.staging</string>\
        <key>EnvironmentVariables</key><dict><key>BOSUN_STAGING_LOCAL</key><string>1</string>\
        <key>BOSUN_HOME</key><string>{}</string></dict></dict></plist>",
        staging.display()
    )).unwrap();
    fs::set_permissions(&plist, fs::Permissions::from_mode(0o600)).unwrap();
    let production_listener = listen(&production, pid);
    let server = serve(listen(&staging, pid), &[204]);
    let selected = staging_daemon_home(None, &home).unwrap();
    assert_eq!(selected, staging);
    assert_eq!(resolve(&selected).unwrap().unwrap().machine_id, CURRENT);
    assert_eq!(
        staging_daemon_home(Some(home.join("explicit staging")), &home),
        Some(home.join("explicit staging"))
    );
    assert!(staging_daemon_home(Some(production), &home).is_none());
    assert!(staging_daemon_home(Some(PathBuf::from("relative")), &home).is_none());
    fs::set_permissions(&plist, fs::Permissions::from_mode(0o666)).unwrap();
    assert!(staging_daemon_home(None, &home).is_none());
    server.join().unwrap();
    production_listener.set_nonblocking(true).unwrap();
    assert_eq!(production_listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
}

#[test]
fn a_signed_remote_id_in_config_is_never_an_accepted_legacy_alias() {
    let root = temp();
    let pid = std::process::id();
    let home = state(root.path(), ".bosun", CURRENT, pid);
    fs::write(
        home.join("config.json"),
        json!({ "device": { "id": REMOTE } }).to_string(),
    )
    .unwrap();
    let server = serve(listen(&home, pid), &[204]);
    let daemon = resolve(&home).unwrap().unwrap();
    assert!(daemon.legacy_machine_id.is_none());
    assert_eq!(
        daemon.open(&json!({ "machineId": REMOTE })),
        Err("EDITOR_WRONG_MACHINE".into())
    );
    assert_eq!(
        server.join().unwrap()[0].0,
        format!("GET /identity?machineId={CURRENT} HTTP/1.1\r\n")
    );
}

#[cfg(target_os = "macos")]
#[test]
fn dangling_launch_agent_ancestor_blocks_default_state_selection() {
    use std::os::unix::fs::symlink;

    let root = temp();
    let home = root.path();
    let lookup = || {
        preferred_home(
            None,
            || launch_agent_home_with(home, |_| Some(113)),
            Some(home),
        )
    };
    assert_eq!(lookup(), Some(home.join(".bosun")));

    symlink("missing", home.join("Library")).unwrap();
    assert_eq!(lookup(), None);

    // Once the alias resolves, a missing LaunchAgents directory is again a valid absence.
    fs::create_dir(home.join("missing")).unwrap();
    assert_eq!(lookup(), Some(home.join(".bosun")));
}

#[cfg(target_os = "macos")]
#[test]
fn empty_writable_launch_agents_allows_the_hand_run_default_daemon_only_when_no_job_exists() {
    let root = temp();
    let home = root.path();
    let pid = std::process::id();
    let default = state(home, ".bosun", CURRENT, pid);
    let agents = home.join("Library/LaunchAgents");
    fs::create_dir_all(&agents).unwrap();
    fs::set_permissions(&agents, fs::Permissions::from_mode(0o770)).unwrap();

    let mut checked = Vec::new();
    let selected = preferred_home(
        None,
        || {
            launch_agent_home_with(home, |target| {
                checked.push(target.to_owned());
                Some(113)
            })
        },
        Some(home),
    )
    .unwrap();
    assert_eq!(selected, default);
    assert_eq!(
        checked,
        ["gui", "user"].map(|domain| format!("{domain}/{}/{LAUNCH_AGENT_LABEL}", uid()))
    );
    let server = serve(listen(&default, pid), &[204]);
    assert_eq!(resolve(&selected).unwrap().unwrap().machine_id, CURRENT);
    server.join().unwrap();

    for inconclusive in [Some(0), Some(1), None] {
        let lookup = || {
            launch_agent_home_with(home, |target| {
                if target.starts_with("gui/") {
                    Some(113)
                } else {
                    inconclusive
                }
            })
        };
        assert_eq!(preferred_home(None, lookup, Some(home)), None);
    }
    assert_eq!(
        preferred_home(
            None,
            || launch_agent_home_with(home, |_| Some(0)),
            Some(home)
        ),
        None
    );
}

#[cfg(target_os = "macos")]
#[test]
fn installed_launch_agent_resolves_custom_paths_escaped_in_xml_and_binary_plists() {
    use std::process::Command;

    let root = temp();
    let pid = std::process::id();
    let _default = state(root.path(), ".bosun", REMOTE, pid);
    let custom = state(root.path(), "State & Data", CURRENT, pid);
    let agents = root.path().join("Library/LaunchAgents");
    fs::create_dir_all(&agents).unwrap();
    let plist = agents.join("dev.bosun.bosund.plist");
    assert_eq!(launch_agent_home_with(root.path(), |_| Some(113)), Ok(None));
    fs::write(
        &plist,
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>dev.bosun.bosund</string>
  <key>EnvironmentVariables</key><dict><key>BOSUN_HOME</key><string>{}</string></dict>
</dict></plist>"#,
            custom.display().to_string().replace('&', "&amp;"),
        ),
    )
    .unwrap();
    let lookup = || {
        launch_agent_home_with(root.path(), |_| {
            panic!("plist exists, no job lookup needed")
        })
    };
    assert_eq!(lookup(), Ok(Some(custom.clone())));

    assert!(
        Command::new("/usr/bin/plutil")
            .args(["-convert", "binary1", "--"])
            .arg(&plist)
            .status()
            .unwrap()
            .success()
    );
    let server = serve(listen(&custom, pid), &[204]);
    let selected = preferred_home(None, lookup, Some(root.path())).unwrap();
    assert_eq!(resolve(&selected).unwrap().unwrap().machine_id, CURRENT);
    server.join().unwrap();

    fs::set_permissions(&agents, fs::Permissions::from_mode(0o770)).unwrap();
    assert!(lookup().is_err());
    assert_eq!(preferred_home(None, lookup, Some(root.path())), None);
    fs::set_permissions(&agents, fs::Permissions::from_mode(0o700)).unwrap();

    let contents = fs::read(&plist).unwrap();
    fs::remove_file(&plist).unwrap();
    let elsewhere = root.path().join("symlink-target");
    fs::write(&elsewhere, contents).unwrap();
    std::os::unix::fs::symlink(elsewhere, &plist).unwrap();
    assert!(lookup().is_err());
    assert_eq!(preferred_home(None, lookup, Some(root.path())), None);
}
