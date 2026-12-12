use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{ErrorKind, Read, Seek, Write},
    os::{fd::AsRawFd, unix::fs::PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const CLIENT: &str = "dev.bosun.client.staging";
const DAEMON: &str = "dev.bosun.bosund.staging";
const LOCAL_TAKEOVER: &str = "local-app-takeover";
const HELPER_REPLY_MAX_BYTES: usize = 4096;

pub fn home() -> Result<PathBuf, String> {
    let path = env::var_os("HOME").map(PathBuf::from).ok_or("unavailable")?;
    if !path.is_absolute() || unsafe { libc::getuid() } == 0 {
        return Err("unavailable".into());
    }
    Ok(path)
}

fn output(cmd: &mut Command, code: &str) -> Result<Output, String> {
    let result = cmd.stdin(Stdio::null()).output().map_err(|_| code.to_owned())?;
    if !result.status.success() {
        return Err(code.into());
    }
    Ok(result)
}

fn verify(path: &Path, identifier: &str, team: &str, bundle: bool) -> Result<(), String> {
    let requirement = format!(
        "anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{team}\" \
        and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
        and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    );
    let mut cmd = Command::new("/usr/bin/codesign");
    cmd.args(["--verify", "--strict"]);
    if bundle { cmd.arg("--deep"); }
    output(cmd.arg(format!("-R={requirement}")).arg("--").arg(path), "signature_invalid")?;
    Ok(())
}

fn bundled_helper(exe: &Path) -> Result<(&Path, PathBuf), String> {
    let contents = exe.parent()
        .filter(|dir| dir.ends_with("Contents/MacOS"))
        .and_then(Path::parent)
        .ok_or("bundle_missing")?;
    let bin = contents.join("Helpers/bosund");
    let metadata = fs::symlink_metadata(&bin).map_err(|_| "bundle_missing")?;
    if !metadata.is_file() || bin.canonicalize().map_err(|_| "bundle_missing")? != bin {
        return Err("signature_invalid".into());
    }
    Ok((contents, bin))
}

fn verified_bundle() -> Result<(PathBuf, Value, String), String> {
    if !bosun_credentials::STAGING_STORAGE { return Err("unsupported".into()); }
    if env::consts::ARCH != "aarch64" { return Err("wrong_architecture".into()); }
    let exe = env::current_exe().and_then(|path| path.canonicalize()).map_err(|_| "bundle_missing")?;
    let (contents, bin) = bundled_helper(&exe)?;
    let app = contents.parent().ok_or("bundle_missing")?;
    let shown = output(Command::new("/usr/bin/codesign").args(["--display", "--verbose=4", "--"]).arg(app), "signature_invalid")?;
    let display = String::from_utf8_lossy(&shown.stderr);
    let team = display.lines().find_map(|line| line.strip_prefix("TeamIdentifier=")).ok_or("signature_invalid")?;
    if team.len() != 10 || !team.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()) {
        return Err("signature_invalid".into());
    }
    verify(app, CLIENT, team, true)?;
    let plist = output(Command::new("/usr/bin/plutil").args(["-convert", "json", "-o", "-", "--"])
        .arg(contents.join("Info.plist")), "build_mismatch")?;
    let fields = serde_json::from_slice(&plist.stdout).map_err(|_| "build_mismatch")?;
    Ok((bin, fields, team.to_owned()))
}

fn with_verified_helper<T>(
    source: &Path,
    expected_digest: &str,
    verify_copy: impl FnOnce(&Path) -> Result<(), String>,
    action: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let directory = tempfile::Builder::new().prefix("bosun-staging-helper-").tempdir().map_err(|_| "unavailable")?;
    let copy = directory.path().join("bosund");
    fs::copy(source, &copy).map_err(|_| "bundle_missing")?;
    fs::set_permissions(&copy, fs::Permissions::from_mode(0o700)).map_err(|_| "unavailable")?;
    let mut file = fs::File::open(&copy).map_err(|_| "build_mismatch")?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 32_768];
    loop {
        let n = file.read(&mut buffer).map_err(|_| "build_mismatch")?;
        if n == 0 { break; }
        digest.update(&buffer[..n]);
    }
    if format!("{:x}", digest.finalize()) != expected_digest {
        return Err("build_mismatch".into());
    }
    verify_copy(&copy)?;
    action(&copy)
}

fn run_verified_helper(
    bin: &Path,
    fields: &Value,
    team: &str,
    subcommand: &str,
    request: &Value,
    deadline: Option<Instant>,
) -> Result<String, String> {
    let bytes = serde_json::to_vec(request).map_err(|_| "invalid_request")?;
    let digest = fields.get("BosunHelperSHA256").and_then(Value::as_str).ok_or("build_mismatch")?;
    with_verified_helper(bin, digest, |copy| {
        let mut header = [0; 8];
        fs::File::open(copy).and_then(|mut file| file.read_exact(&mut header)).map_err(|_| "wrong_architecture")?;
        // The staging builder ships a thin 64-bit arm64 Mach-O executable.
        if header != [0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 1] {
            return Err("wrong_architecture".into());
        }
        verify(copy, DAEMON, team, false)
    }, |copy| {
        let mut command = Command::new(copy);
        command.arg(subcommand)
            .env_clear().env("HOME", home()?).env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdout(Stdio::piped()).stderr(Stdio::null());
        if let Some(deadline) = deadline {
            // Prepare the request before spawning. A child that never reads stdin cannot delay the deadline.
            let mut input = tempfile::tempfile().map_err(|_| "unavailable")?;
            input.write_all(&bytes).and_then(|()| input.rewind()).map_err(|_| "unavailable")?;
            if Instant::now() >= deadline { return Err("local_daemon_readiness_timeout".into()); }
            let child = command.stdin(input).spawn().map_err(|_| "bootstrap_failed")?;
            return wait_for_local_takeover(child, deadline.saturating_duration_since(Instant::now()));
        }
        let mut child = command.stdin(Stdio::piped()).spawn().map_err(|_| "bootstrap_failed")?;
        let written = child.stdin.take().ok_or("unavailable")?.write_all(&bytes);
        let result = child.wait_with_output().map_err(|_| "unavailable")?;
        if written.is_err() || !result.status.success() || result.stdout.len() > HELPER_REPLY_MAX_BYTES {
            return Err("unavailable".into());
        }
        String::from_utf8(result.stdout).map_err(|_| "unavailable".into())
    })
}

fn wait_for_local_takeover(mut child: Child, timeout: Duration) -> Result<String, String> {
    let deadline = Instant::now() + timeout;
    let result = (|| {
        let mut stdout = child.stdout.take().ok_or("unavailable")?;
        let fd = stdout.as_raw_fd();
        // The child could stall or leave an inherited pipe open. Read without blocking.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err("unavailable".into());
        }
        let mut response = Vec::new();
        let mut buffer = [0; 1024];
        let mut eof = false;
        loop {
            if Instant::now() >= deadline {
                return Err("local_daemon_readiness_timeout".into());
            }
            if !eof {
                match stdout.read(&mut buffer) {
                    Ok(0) => eof = true,
                    Ok(n) if response.len() + n <= HELPER_REPLY_MAX_BYTES => {
                        response.extend_from_slice(&buffer[..n]);
                        continue;
                    }
                    Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                    _ => return Err("unavailable".into()),
                }
            }
            if let Some(status) = child.try_wait().map_err(|_| "unavailable")? {
                if !status.success() {
                    return Err("bootstrap_failed".into());
                }
                if eof {
                    return String::from_utf8(response).map_err(|_| "unavailable".into());
                }
            }
            thread::sleep(Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

fn pin_release_fields(request: &mut Map<String, Value>, fields: &Value, team: &str) -> Result<(), String> {
    for (key, field) in [
        ("commit", "BosunBuildCommit"),
        ("build", "BosunBuildNumber"),
        ("sha256", "BosunHelperSHA256"),
        ("relay", "BosunStagingAccountURL"),
    ] {
        request.insert(key.into(), fields.get(field).ok_or("build_mismatch")?.clone());
    }
    request.remove("live");
    if let Some(live) = fields.get("BosunStagingLiveRelayURL") {
        request.insert("live".into(), live.clone());
    }
    request.insert("teamId".into(), Value::String(team.to_owned()));
    Ok(())
}

pub fn request(json: String) -> Result<String, String> {
    if json.len() > 1024 { return Err("invalid_request".into()); }
    let mut request: Value = serde_json::from_str(&json).map_err(|_| "invalid_request")?;
    let object = request.as_object_mut().ok_or("invalid_request")?;
    let (bin, fields, team) = verified_bundle()?;
    pin_release_fields(object, &fields, &team)?;
    run_verified_helper(&bin, &fields, &team, "staging-app-service", &request, None)
}

pub fn start_local_daemon() -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(45);
    let (bin, fields, team) = verified_bundle()?;
    local_takeover(&fields, &team, |command, request| run_verified_helper(&bin, &fields, &team, command, request, Some(deadline)))
}

fn local_takeover(
    fields: &Value,
    team: &str,
    run: impl FnOnce(&str, &Value) -> Result<String, String>,
) -> Result<(), String> {
    let mut request = Map::new();
    request.insert("channel".into(), Value::String("staging".into()));
    pin_release_fields(&mut request, fields, team)?;
    let reply = run(LOCAL_TAKEOVER, &Value::Object(request))?;
    let reply: Value = serde_json::from_str(&reply).map_err(|_| "local_daemon_start_failed")?;
    if reply.get("channel").and_then(Value::as_str) != Some("staging") {
        return Err("local_daemon_start_failed".into());
    }
    match reply.get("state").and_then(Value::as_str) {
        Some("ready" | "newer_version_running") => Ok(()),
        Some("disabled") => Err("local_daemon_disabled".into()),
        Some("schema_too_new") => Err("local_daemon_schema_too_new".into()),
        Some("rolled_back") => Err("local_daemon_rolled_back".into()),
        Some("failed") => match reply.get("reason").and_then(Value::as_str) {
            Some(reason @ ("build_mismatch" | "signature_invalid" | "root_unsupported" |
                "foreign_installation" | "service_manager_unavailable" | "operation_in_progress" |
                "local_daemon_readiness_timeout" | "bootstrap_failed" | "local_daemon_job_loaded" |
                "local_daemon_state_locked" | "local_daemon_copy_failed" | "rollback_failed")) => Err(reason.into()),
            _ => Err("local_daemon_start_failed".into()),
        },
        _ => Err("local_daemon_start_failed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_only_the_staging_bundles_own_helper() {
        let fixture = tempfile::tempdir().unwrap();
        let contents = fixture.path().canonicalize().unwrap().join("Bosun Staging.app/Contents");
        let macos = contents.join("MacOS");
        fs::create_dir_all(&macos).unwrap();
        let app = macos.join("BosunStaging");
        fs::write(&app, b"app fixture").unwrap();
        let cli = macos.join("bosun");
        fs::write(&cli, b"standalone fixture").unwrap();
        assert_eq!(bundled_helper(&app), Err("bundle_missing".into()));

        let bin = contents.join("Helpers/bosund");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(cli, &bin).unwrap();
        assert_eq!(bundled_helper(&app), Err("signature_invalid".into()));
        fs::remove_file(&bin).unwrap();
        fs::write(&bin, b"bundled fixture").unwrap();
        assert_eq!(bundled_helper(&app).unwrap(), (contents.as_path(), bin));
    }

    #[test]
    fn local_takeover_is_staging_only_and_uses_the_verified_release_fields() {
        let commit = "a".repeat(40);
        let digest = "b".repeat(64);
        let team = "ABCDE12345";
        let relay = "wss://staging.example.test/ws";
        let live = "wss://staging.example.test:8443";
        let fields = serde_json::json!({
            "BosunBuildCommit": commit,
            "BosunBuildNumber": 8,
            "BosunHelperSHA256": digest,
            "BosunStagingAccountURL": relay,
            "BosunStagingLiveRelayURL": live,
        });
        let expected = serde_json::json!({
            "channel": "staging", "commit": commit, "build": 8, "sha256": digest,
            "relay": relay, "live": live, "teamId": team,
        });
        for (reply, result) in [
            (r#"{"channel":"staging","state":"ready"}"#, Ok(())),
            (r#"{"channel":"staging","state":"newer_version_running"}"#, Ok(())),
            (r#"{"channel":"staging","state":"disabled"}"#, Err("local_daemon_disabled".into())),
            (r#"{"channel":"staging","state":"schema_too_new"}"#, Err("local_daemon_schema_too_new".into())),
            (r#"{"channel":"staging","state":"rolled_back"}"#, Err("local_daemon_rolled_back".into())),
            (r#"{"channel":"staging","state":"failed"}"#, Err("local_daemon_start_failed".into())),
            (r#"{"channel":"production","state":"ready"}"#, Err("local_daemon_start_failed".into())),
        ] {
            assert_eq!(local_takeover(&fields, team, |command, request| {
                assert_eq!(command, "local-app-takeover");
                assert_eq!(request, &expected);
                Ok(reply.into())
            }), result);
        }
        assert_eq!(local_takeover(&Value::Null, team, |_, _| panic!("missing release metadata")), Err("build_mismatch".into()));
        let mut cloud = Map::from_iter([("teamId".into(), Value::String("CALLER1234".into()))]);
        pin_release_fields(&mut cloud, &fields, team).unwrap();
        assert_eq!(cloud["teamId"], Value::String(team.into()));

        for reason in ["bootstrap_failed", "local_daemon_job_loaded", "local_daemon_state_locked", "local_daemon_copy_failed", "rollback_failed"] {
            let reply = serde_json::json!({"channel": "staging", "state": "failed", "reason": reason}).to_string();
            assert_eq!(local_takeover(&fields, team, |_, _| Ok(reply)), Err(reason.into()));
        }
    }

    #[test]
    fn timed_helper_bounds_output_and_kills_and_reaps_a_stalled_producer() {
        let fixture = |script| Command::new("/bin/sh").args(["-c", script])
            .stdout(Stdio::piped()).spawn().unwrap();
        assert_eq!(wait_for_local_takeover(fixture("printf ready"), Duration::from_secs(2)), Ok("ready".into()));
        assert_eq!(wait_for_local_takeover(fixture("printf '%4097s' ''"), Duration::from_secs(2)), Err("unavailable".into()));

        let stalled = fixture("printf partial; exec /bin/sleep 60");
        let pid = stalled.id() as libc::pid_t;
        let started = Instant::now();
        assert_eq!(wait_for_local_takeover(stalled, Duration::from_millis(50)), Err("local_daemon_readiness_timeout".into()));
        assert!(started.elapsed() < Duration::from_secs(2));
        // An owned child that has already been reaped returns ECHILD.
        assert_eq!(unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) }, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
    }

    #[test]
    fn executes_the_verified_copy_after_the_bundle_path_changes() {
        let fixture = tempfile::tempdir().unwrap();
        let source = fixture.path().join("bosund");
        let original: &[u8] = b"synthetic signed helper";
        fs::write(&source, original).unwrap();
        let digest = format!("{:x}", Sha256::digest(original));

        let used = with_verified_helper(&source, &digest, |copy| {
            assert_ne!(copy, source.as_path());
            assert_eq!(fs::read(copy).unwrap().as_slice(), original);
            fs::write(&source, b"replacement").unwrap();
            Ok(())
        }, |copy| Ok(fs::read(copy).unwrap())).unwrap();

        assert_eq!(used.as_slice(), original);
        let result: Result<(), String> = with_verified_helper(
            &source, &digest, |_| panic!("verifying the wrong bytes"), |_| panic!("executing the wrong bytes"),
        );
        assert_eq!(result, Err("build_mismatch".into()));
    }
}
