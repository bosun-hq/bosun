//! `bosun service install|uninstall|status`: one unit per user and channel, changed as a transaction.
//!
//! A unit is only replaced or removed when its ownership footer matches its text. A failed change
//! puts the previous unit and its enablement back. Mirrors `apps/bosund/src/service.ts`.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::config::{read_config, BosunPaths};
use crate::home_check::check_home;
use crate::service::{
    current_uid, is_valid_staging_relay, managed_footer, parse_launchctl_disabled, parse_launchctl_print,
    render_launchd_plist, render_managed_launchd_plist, render_managed_systemd_unit, service_path,
    try_private_file_lock, uuid_v4,
    LaunchdPlistSpec, ServicePlatform, ServiceStatus, SystemdUnitSpec, DEFAULT_STAGING_RELAY_URL,
    LAUNCHD_LABEL, STAGING_LAUNCHD_LABEL, STAGING_SYSTEMD_UNIT, SYSTEMD_UNIT,
};

type Result<T> = std::result::Result<T, String>;

const STEP_TIMEOUT: Duration = Duration::from_secs(30);
/// launchd kills a job that has not ended after 20 seconds.
const LAUNCHD_STOP_TIME: Duration = if cfg!(test) { Duration::from_millis(200) } else { Duration::from_secs(30) };
const LAUNCHD_RETRY_TIME: Duration = if cfg!(test) { Duration::from_millis(200) } else { Duration::from_secs(10) };
const LAUNCHD_PAUSE: Duration = if cfg!(test) { Duration::from_millis(2) } else { Duration::from_millis(200) };
/// What launchctl exits with: ESRCH, EIO (also while an earlier job of that name still ends), EINPROGRESS, EALREADY.
const BOOT_NO_JOB: i32 = 3;
const BOOT_IO_ERROR: i32 = 5;
const BOOT_IN_PROGRESS: i32 = 36;
const BOOT_ALREADY: i32 = 37;

#[derive(Debug, Clone, Default)]
pub struct ExecResult {
    /// `None` when the program did not start or was stopped at its time limit.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl ExecResult {
    fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

#[derive(Debug, Clone, Default)]
pub struct ExecOptions {
    pub timeout: Option<Duration>,
    pub stdin: Option<Vec<u8>>,
    pub env: Vec<(String, String)>,
}

pub type Runner = Arc<dyn Fn(&[String], &ExecOptions) -> ExecResult + Send + Sync>;

/// Runs one argv without a shell. Stdin is empty unless given.
pub fn run_argv(argv: &[String], options: &ExecOptions) -> ExecResult {
    let mut command = Command::new(&argv[0]);
    command
        .args(&argv[1..])
        .envs(options.env.iter().map(|(k, v)| (k, v)))
        .stdin(if options.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            return ExecResult { stderr: format!("{}: {err}", argv[0]), ..Default::default() };
        }
    };
    if let (Some(mut pipe), Some(bytes)) = (child.stdin.take(), options.stdin.clone()) {
        std::thread::spawn(move || {
            let _ = pipe.write_all(&bytes);
        });
    }
    fn collect(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<String> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            let _ = tx.send(String::from_utf8_lossy(&bytes).into_owned());
        });
        rx
    }
    let stdout = collect(child.stdout.take());
    let stderr = collect(child.stderr.take());
    let deadline = Instant::now() + options.timeout.unwrap_or(STEP_TIMEOUT);
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    // A background child can keep a pipe open after the command itself has ended.
    let text = |rx: std::sync::mpsc::Receiver<String>| {
        rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
    };
    ExecResult { code, stdout: text(stdout), stderr: text(stderr) }
}

#[derive(Debug, Clone)]
pub struct SystemUnitDirectory {
    pub path: PathBuf,
    pub owner_uid: u32,
}

impl Default for SystemUnitDirectory {
    fn default() -> Self {
        Self { path: PathBuf::from("/etc/systemd/system"), owner_uid: 0 }
    }
}

#[derive(Clone)]
pub struct ServiceContext {
    pub platform: ServicePlatform,
    pub paths: BosunPaths,
    pub user_home: PathBuf,
    pub env: HashMap<String, String>,
    /// argv that starts the daemon, for example `["/usr/local/bin/bosun", "daemon"]`.
    pub program: Vec<String>,
    pub uid: u32,
    pub staging: bool,
    pub headless: bool,
    pub system_units: Option<SystemUnitDirectory>,
    pub run: Runner,
}

pub fn service_platform() -> Option<ServicePlatform> {
    if cfg!(target_os = "macos") {
        Some(ServicePlatform::Launchd)
    } else if cfg!(target_os = "linux") {
        Some(ServicePlatform::Systemd)
    } else {
        None
    }
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn lexists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn io_error(path: &Path, err: std::io::Error) -> String {
    format!("{}: {err}", path.display())
}

impl ServiceContext {
    fn env(&self, key: &str) -> Option<String> {
        self.env.get(key).filter(|value| !value.is_empty()).cloned()
    }

    fn label(&self) -> &'static str {
        if self.staging { STAGING_LAUNCHD_LABEL } else { LAUNCHD_LABEL }
    }

    fn target(&self) -> String {
        format!("gui/{}/{}", self.uid, self.label())
    }

    fn systemd_unit(&self) -> String {
        if self.system_units.is_some() {
            return format!("bosund{}-{}.service", if self.staging { "-staging" } else { "" }, self.uid);
        }
        (if self.staging { STAGING_SYSTEMD_UNIT } else { SYSTEMD_UNIT }).to_owned()
    }

    pub fn unit_path(&self) -> PathBuf {
        if self.platform == ServicePlatform::Launchd {
            return self.user_home.join("Library/LaunchAgents").join(format!("{}.plist", self.label()));
        }
        if let Some(system) = &self.system_units {
            return system.path.join(self.systemd_unit());
        }
        self.env("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| self.user_home.join(".config"))
            .join("systemd/user")
            .join(self.systemd_unit())
    }

    fn without_system_units(&self) -> Self {
        Self { system_units: None, ..self.clone() }
    }

    fn with_system_units(&self, directory: SystemUnitDirectory) -> Self {
        Self { system_units: Some(directory), ..self.clone() }
    }

    fn systemctl(&self, change: bool, args: &[&str]) -> Vec<String> {
        let mut out = match (&self.system_units, change) {
            (None, _) => argv(&["systemctl", "--user"]),
            (Some(_), true) => argv(&["sudo", "--", "/usr/bin/systemctl"]),
            (Some(_), false) => argv(&["systemctl"]),
        };
        out.extend(argv(args));
        out
    }

    fn reload(&self) -> Vec<String> {
        self.systemctl(true, &["daemon-reload"])
    }

    fn exec(&self, argv: &[String]) -> ExecResult {
        (self.run)(argv, &ExecOptions { timeout: Some(STEP_TIMEOUT), ..Default::default() })
    }

    fn step(&self, argv: &[String]) -> Result<ExecResult> {
        let launchd = argv[0] == "launchctl";
        let mut result = self.exec(argv);
        if launchd && argv[1] == "bootout" && matches!(result.code, Some(0 | BOOT_IN_PROGRESS | BOOT_NO_JOB)) {
            self.wait_until_unloaded()?;
            return Ok(result);
        }
        let deadline = Instant::now() + LAUNCHD_RETRY_TIME;
        while launchd && argv[1] == "bootstrap" && matches!(result.code, Some(BOOT_IO_ERROR | BOOT_ALREADY)) && Instant::now() < deadline {
            std::thread::sleep(LAUNCHD_PAUSE);
            result = self.exec(argv);
        }
        if result.ok() {
            return Ok(result);
        }
        let text = if result.stderr.is_empty() { &result.stdout } else { &result.stderr };
        let message = text.trim().lines().next().unwrap_or("");
        let code = result.code.map_or("null".to_owned(), |code| code.to_string());
        Err(format!("{} failed (exit {code}): {message}", argv.join(" ")))
    }

    /// `launchctl bootout` returns while the job still ends, and a bootstrap before that fails.
    fn wait_until_unloaded(&self) -> Result<()> {
        let deadline = Instant::now() + LAUNCHD_STOP_TIME;
        while self.exec(&argv(&["launchctl", "print", &self.target()])).ok() {
            if Instant::now() >= deadline {
                return Err("the running background service did not stop".into());
            }
            std::thread::sleep(LAUNCHD_PAUSE);
        }
        Ok(())
    }

    fn steps(&self, steps: &[Vec<String>]) -> Result<()> {
        for argv in steps {
            self.step(argv)?;
        }
        Ok(())
    }

    fn require_separate_staging_home(&self) -> Result<()> {
        if self.staging && same_state_home(&self.paths.home, &self.user_home.join(".bosun")) {
            return Err("Staging bosund requires a staging state directory".into());
        }
        Ok(())
    }
}

fn same_state_home(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// The text of the unit, footer included.
pub fn render_unit(ctx: &ServiceContext) -> Result<String> {
    ctx.require_separate_staging_home()?;
    let unit_path = ctx.unit_path();
    let program = ctx.program.first().map(PathBuf::from).unwrap_or_default();
    if [&ctx.user_home, &ctx.paths.home, &unit_path, &program].iter().any(|path| !path.is_absolute()) {
        return Err("service paths must be absolute".into());
    }
    let mut extra_env = Vec::new();
    if let Some(host) = ctx.env("BOSUN_SSH_HOST") {
        extra_env.push(("BOSUN_SSH_HOST".to_owned(), host));
    }
    if ctx.env("BOSUN_DEV_PORTS").as_deref() == Some("1") {
        extra_env.push(("BOSUN_DEV_PORTS".to_owned(), "1".to_owned()));
    }
    let mut values = vec![display(&ctx.user_home), display(&ctx.paths.home), display(&unit_path)];
    values.push(service_path(&ctx.user_home));
    values.extend(ctx.program.iter().cloned());
    values.extend(extra_env.iter().map(|(_, value)| value.clone()));
    if values.iter().any(|value| value.bytes().any(|b| b < 0x20 || b == 0x7f)) {
        return Err("service paths, arguments and environment must be single-line text without control characters".into());
    }

    if ctx.platform == ServicePlatform::Launchd {
        let mut spec = LaunchdPlistSpec::new(
            ctx.label(),
            ctx.program.clone(),
            &ctx.user_home,
            &ctx.paths.home,
            &ctx.paths.daemon_log,
        );
        spec.extra_env = extra_env;
        if ctx.staging {
            let relay = ctx
                .env("BOSUN_ACCOUNT_URL")
                .or_else(|| ctx.env("BOSUN_RELAY_URL"))
                .unwrap_or_else(|| DEFAULT_STAGING_RELAY_URL.to_owned());
            let live = ctx.env("BOSUN_LIVE_RELAY_URL");
            is_valid_staging_relay(&relay, live.as_deref())?;
            spec.staging_local = true;
            spec.relay_url = Some(relay);
            spec.live_relay_url = live;
        }
        return Ok(render_managed_launchd_plist(&spec));
    }
    let mut spec =
        SystemdUnitSpec::new(ctx.program.clone(), &ctx.user_home, &ctx.paths.home, &ctx.paths.daemon_log);
    spec.extra_env = extra_env;
    spec.staging_local = ctx.staging;
    if ctx.system_units.is_some() {
        if ctx.uid == 0 || ctx.uid == u32::MAX {
            return Err("the Bosun system service requires a valid non-root uid".into());
        }
        spec.system_uid = Some(ctx.uid);
    }
    Ok(render_managed_systemd_unit(&spec))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Enabled {
    Yes,
    Runtime,
    No,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManagerState {
    active: bool,
    enabled: Enabled,
}

impl ManagerState {
    /// What a dry run assumes, so it lists every step that can be needed.
    const ASSUMED: Self = Self { active: true, enabled: Enabled::No };
}

pub fn install_steps(ctx: &ServiceContext, state: ManagerState) -> Vec<Vec<String>> {
    let mut steps = Vec::new();
    if ctx.platform == ServicePlatform::Launchd {
        if state.active {
            steps.push(argv(&["launchctl", "bootout", &ctx.target()]));
        }
        if state.enabled == Enabled::No {
            steps.push(argv(&["launchctl", "enable", &ctx.target()]));
        }
        steps.push(argv(&[
            "launchctl",
            "bootstrap",
            &format!("gui/{}", ctx.uid),
            &display(&ctx.unit_path()),
        ]));
        return steps;
    }
    let unit = ctx.systemd_unit();
    steps.push(ctx.reload());
    steps.push(if state.enabled == Enabled::Runtime && !ctx.headless {
        ctx.systemctl(true, &["enable", "--now", "--runtime", "--", &unit])
    } else {
        ctx.systemctl(true, &["enable", "--now", "--", &unit])
    });
    if state.active {
        steps.push(ctx.systemctl(true, &["restart", "--", &unit]));
    }
    steps
}

pub fn uninstall_steps(ctx: &ServiceContext, state: ManagerState) -> Vec<Vec<String>> {
    if ctx.platform == ServicePlatform::Launchd {
        return if state.active {
            vec![argv(&["launchctl", "bootout", &ctx.target()])]
        } else {
            Vec::new()
        };
    }
    let unit = ctx.systemd_unit();
    vec![if state.enabled == Enabled::Runtime {
        ctx.systemctl(true, &["disable", "--now", "--runtime", "--", &unit])
    } else {
        ctx.systemctl(true, &["disable", "--now", "--", &unit])
    }]
}

fn comment_steps(steps: &[Vec<String>]) -> String {
    steps
        .iter()
        .map(|argv| format!("#   {}", serde_json::to_string(argv).unwrap_or_default()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// What `service install --dry-run` prints. It changes nothing.
pub fn install_dry_run(ctx: &ServiceContext) -> Result<String> {
    let ctx = if ctx.headless { ctx.clone() } else { with_staging_relay(ctx, None)? };
    let mut out = format!("# {}\n{}", ctx.unit_path().display(), render_unit(&ctx)?);
    out.push_str(&format!(
        "# possible service-manager actions (based on current state):\n{}\n",
        comment_steps(&install_steps(&ctx, ManagerState::ASSUMED))
    ));
    if ctx.headless && ctx.system_units.is_none() {
        out.push_str("# Headless install enables loginctl lingering, or installs a system unit for this user if the user manager is unavailable.\n");
    }
    Ok(out)
}

pub fn uninstall_dry_run(ctx: &ServiceContext) -> String {
    let mut steps = uninstall_steps(ctx, ManagerState::ASSUMED);
    if ctx.platform == ServicePlatform::Systemd {
        steps.push(ctx.reload());
    }
    format!(
        "# would remove {}\n# would run if installed:\n{}\n",
        ctx.unit_path().display(),
        comment_steps(&steps)
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct UnitSnapshot {
    text: String,
    mode: u32,
}

fn unmanaged(file: &Path) -> String {
    format!("refusing to replace or remove an unmanaged or edited unit: {}", file.display())
}

fn unit_snapshot(ctx: &ServiceContext, file: &Path) -> Result<Option<UnitSnapshot>> {
    let meta = match fs::symlink_metadata(file) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(io_error(file, err)),
    };
    let owner = ctx.system_units.as_ref().map_or_else(current_uid, |system| system.owner_uid);
    if !meta.is_file()
        || meta.uid() != owner
        || (ctx.system_units.is_some() && (meta.mode() & 0o022 != 0 || meta.nlink() != 1))
    {
        return Err(unmanaged(file));
    }
    let text = fs::read_to_string(file).map_err(|err| io_error(file, err))?;
    Ok(Some(UnitSnapshot { text, mode: meta.mode() & 0o777 }))
}

fn assert_unchanged(ctx: &ServiceContext, file: &Path, expected: Option<&UnitSnapshot>) -> Result<()> {
    if unit_snapshot(ctx, file)?.as_ref() != expected {
        return Err(format!("the unit changed during the service operation: {}", file.display()));
    }
    Ok(())
}

pub(crate) fn xml_unescape(text: &str) -> String {
    [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&apos;", "'"), ("&amp;", "&")]
        .iter()
        .fold(text.to_owned(), |text, (from, to)| text.replace(from, to))
}

/// The first releases wrote the unit without an ownership footer and with other quoting. Such a unit
/// is Bosun's own when it is exactly what they wrote for this program and these directories. Its
/// PATH may be of another release, but not hold a directory that no release put there.
fn is_legacy_unit(ctx: &ServiceContext, text: &str) -> bool {
    let quote = |word: &str| {
        if !word.is_empty() && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b)) {
            return word.to_owned();
        }
        let escaped = word.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$");
        format!("\"{escaped}\"")
    };
    let launchd = ctx.platform == ServicePlatform::Launchd;
    let path = if launchd {
        text.split_once("    <key>PATH</key>\n    <string>")
            .and_then(|(_, rest)| rest.split_once("</string>"))
            .map(|(path, _)| xml_unescape(path))
    } else {
        text.lines()
            .find_map(|line| line.trim_start_matches("Environment=").trim_matches('"').strip_prefix("PATH="))
            .map(|path| path.replace("$$", "$").replace("%%", "%"))
    };
    let Some(path) = path else { return false };
    let mise = ctx.env("MISE_DATA_DIR").or_else(|| ctx.env("XDG_DATA_HOME").map(|data| format!("{data}/mise")));
    let known = service_path(&ctx.user_home);
    let known = |dir: &str| {
        known.split(':').any(|own| own == dir) || mise.as_ref().is_some_and(|mise| dir == format!("{mise}/shims"))
    };
    if !path.split(':').all(known) {
        return false;
    }
    let host = ctx.env("BOSUN_SSH_HOST");
    if launchd {
        let mut spec = LaunchdPlistSpec::new(
            ctx.label(),
            ctx.program.clone(),
            &ctx.user_home,
            &ctx.paths.home,
            &ctx.paths.daemon_log,
        );
        spec.path_env = Some(path);
        spec.extra_env = host.map(|host| ("BOSUN_SSH_HOST".to_owned(), host)).into_iter().collect();
        if ctx.staging {
            spec.extra_env.push(("BOSUN_STAGING_LOCAL".to_owned(), "1".to_owned()));
        }
        return text == render_launchd_plist(&spec);
    }
    if ctx.staging {
        return false; // Staging on Linux came after the footer.
    }
    let log = display(&ctx.paths.daemon_log);
    let mut env = vec![
        format!("PATH={path}"),
        format!("HOME={}", display(&ctx.user_home)),
        format!("BOSUN_HOME={}", display(&ctx.paths.home)),
        "DSH_TELEMETRY_DISABLED=1".to_owned(),
    ];
    env.extend(host.map(|host| format!("BOSUN_SSH_HOST={host}")));
    let env: String = env.iter().map(|line| format!("Environment={}\n", quote(line))).collect();
    let command = ctx.program.iter().map(|word| quote(word)).collect::<Vec<_>>().join(" ");
    text == format!(
        "[Unit]\nDescription=Bosun machine daemon\nAfter=network-online.target\nWants=network-online.target\n\n\
         [Service]\nType=simple\nExecStart={command}\n{env}Restart=always\nRestartSec=10\n\
         StandardOutput=append:{log}\nStandardError=append:{log}\n\n[Install]\nWantedBy=default.target\n"
    )
}

fn owned_unit(ctx: &ServiceContext, file: &Path) -> Result<Option<UnitSnapshot>> {
    let Some(snapshot) = unit_snapshot(ctx, file)? else {
        return Ok(None);
    };
    let text = &snapshot.text;
    let body_end = text.strip_suffix('\n').and_then(|t| t.rfind('\n')).map_or(0, |at| at + 1);
    let (body, footer) = text.split_at(body_end);
    let wrong_user = ctx.system_units.is_some() && !body.lines().any(|line| line == format!("User={}", ctx.uid));
    let footed = footer == managed_footer(ctx.platform, body);
    if wrong_user || !(footed || ctx.system_units.is_none() && is_legacy_unit(ctx, text)) {
        return Err(unmanaged(file));
    }
    if ctx.platform == ServicePlatform::Launchd
        && ctx.staging
        && text.contains("<key>BOSUN_STAGING_APP_MANAGED</key>")
    {
        return Err("manage this staging service in the Bosun Staging app".into());
    }
    Ok(Some(snapshot))
}

fn uses_state_home(ctx: &ServiceContext, unit: &str) -> bool {
    if is_legacy_unit(ctx, unit) {
        return true;
    }
    let mut spec = SystemdUnitSpec::new(Vec::new(), "/", &ctx.paths.home, "/");
    spec.path_env = Some(String::new());
    let rendered = if ctx.platform == ServicePlatform::Launchd {
        let mut plist = LaunchdPlistSpec::new("", Vec::new(), "/", &ctx.paths.home, "/");
        plist.path_env = Some(String::new());
        render_launchd_plist(&plist)
    } else {
        crate::service::render_systemd_unit(&spec)
    };
    // Take the BOSUN_HOME entry as the renderer writes it, so quoting cannot differ.
    let lines: Vec<&str> = rendered.lines().collect();
    if ctx.platform == ServicePlatform::Launchd {
        let at = lines.iter().position(|line| line.trim() == "<key>BOSUN_HOME</key>");
        return at.is_some_and(|at| unit.contains(&format!("{}\n{}\n", lines[at], lines[at + 1])));
    }
    lines
        .iter()
        .find(|line| line.starts_with("Environment=BOSUN_HOME=") || line.starts_with("Environment=\"BOSUN_HOME="))
        .is_some_and(|wanted| unit.lines().any(|line| line == *wanted))
}

const HOME_DIFFERS: &str =
    "BOSUN_HOME differs from the existing service. Rerun with the original state directory.";

fn plist_environment(ctx: &ServiceContext, text: &str, failure: &str) -> Result<serde_json::Value> {
    let parsed = (ctx.run)(
        &argv(&["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"]),
        &ExecOptions {
            timeout: Some(Duration::from_secs(5)),
            stdin: Some(text.as_bytes().to_vec()),
            ..Default::default()
        },
    );
    if !parsed.ok() {
        return Err(failure.to_owned());
    }
    let value: serde_json::Value = serde_json::from_str(&parsed.stdout).map_err(|_| failure.to_owned())?;
    Ok(value["EnvironmentVariables"].clone())
}

/// A staging LaunchAgent keeps the relay routes it already had, unless new ones are given.
fn with_staging_relay(ctx: &ServiceContext, previous: Option<&UnitSnapshot>) -> Result<ServiceContext> {
    if ctx.platform != ServicePlatform::Launchd || !ctx.staging {
        return Ok(ctx.clone());
    }
    ctx.require_separate_staging_home()?;
    let owned;
    let previous = match previous {
        Some(previous) => Some(previous),
        None => {
            owned = owned_unit(ctx, &ctx.unit_path())?;
            owned.as_ref()
        }
    };
    if previous.is_some_and(|unit| !uses_state_home(ctx, &unit.text)) {
        return Err(HOME_DIFFERS.into());
    }
    check_home(&ctx.paths, false).map_err(|err| err.to_string())?;
    let config = read_config(&ctx.paths).map_err(|err| err.to_string())?;
    let config_relay = config.as_ref().and_then(|c| c.relay.clone());
    let config_live = config.as_ref().and_then(|c| c.live_relay.clone());
    let mut relay =
        ctx.env("BOSUN_ACCOUNT_URL").or_else(|| ctx.env("BOSUN_RELAY_URL")).or_else(|| config_relay.clone());
    let mut live = ctx.env("BOSUN_LIVE_RELAY_URL").or_else(|| {
        if config_relay.is_none() || relay == config_relay { config_live } else { None }
    });
    if let Some(unit) = previous.filter(|_| relay.is_none() || live.is_none()) {
        let saved = plist_environment(ctx, &unit.text, "could not inspect the previous staging relay routes")?;
        if let Some(saved_relay) = saved["BOSUN_RELAY_URL"].as_str() {
            let relay = relay.get_or_insert_with(|| saved_relay.to_owned());
            if relay == saved_relay && live.is_none() {
                live = saved["BOSUN_LIVE_RELAY_URL"].as_str().map(str::to_owned);
            }
        }
    }
    let mut out = ctx.clone();
    out.env.remove("BOSUN_ACCOUNT_URL");
    for (key, value) in [("BOSUN_RELAY_URL", relay), ("BOSUN_LIVE_RELAY_URL", live)] {
        match value {
            Some(value) => out.env.insert(key.to_owned(), value),
            None => out.env.remove(key),
        };
    }
    Ok(out)
}

/// A staging daemon must not share the state directory of an installed production service.
fn check_staging_home(ctx: &ServiceContext) -> Result<()> {
    if !ctx.staging {
        return Ok(());
    }
    let shared = || Err("Staging bosund requires a staging state directory".to_owned());
    let production = ServiceContext { staging: false, ..ctx.clone() };
    if ctx.platform == ServicePlatform::Systemd {
        let system = ctx.system_units.clone().unwrap_or_default();
        for other in [production.without_system_units(), production.with_system_units(system)] {
            let existing = unit_snapshot(&other, &other.unit_path())?;
            if existing.is_some_and(|unit| uses_state_home(ctx, &unit.text)) {
                return shared();
            }
        }
        return Ok(());
    }
    if let Some(unit) = unit_snapshot(&production, &production.unit_path())? {
        let env = plist_environment(
            ctx,
            &unit.text,
            "could not inspect the production LaunchAgent state directory",
        )?;
        if env["BOSUN_HOME"].as_str().is_some_and(|home| same_state_home(&ctx.paths.home, Path::new(home))) {
            return shared();
        }
    }
    Ok(())
}

fn write_unit(ctx: &ServiceContext, file: &Path, unit: &UnitSnapshot, replace: bool) -> Result<()> {
    let parent = file.parent().unwrap_or(Path::new("/"));
    let mode = format!("{:o}", unit.mode);
    if ctx.system_units.is_some() {
        let prefix = display(&parent.join(".bosun-unit."));
        let allocated = ctx.step(&argv(&["sudo", "--", "/usr/bin/mktemp", "--", &format!("{prefix}XXXXXX")]))?;
        let stage = allocated.stdout.trim().to_owned();
        if !stage
            .strip_prefix(&prefix)
            .is_some_and(|rest| rest.len() == 6 && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return Err("could not determine the temporary system unit path".into());
        }
        // The text goes to a root-owned file over a pipe, so sudo never opens a path the user controls.
        let written = (ctx.run)(
            &argv(&["sudo", "--", "/usr/bin/tee", "--", &stage]),
            &ExecOptions {
                timeout: Some(STEP_TIMEOUT),
                stdin: Some(unit.text.as_bytes().to_vec()),
                ..Default::default()
            },
        );
        let placed = if written.ok() {
            ctx.steps(&[
                argv(&["sudo", "--", "/usr/bin/chmod", &mode, "--", &stage]),
                argv(&["sudo", "--", if replace { "/usr/bin/mv" } else { "/usr/bin/ln" }, "-T", "--", &stage, &display(file)]),
            ])
        } else {
            Err("sudo could not write the temporary system unit".to_owned())
        };
        ctx.step(&argv(&["sudo", "--", "/usr/bin/rm", "-f", "--", &stage]))?;
        return placed;
    }
    let pending = parent.join(format!(".bosun-unit-{}", uuid_v4()));
    let place = || -> std::io::Result<()> {
        let mut out = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&pending)?;
        out.write_all(unit.text.as_bytes())?;
        out.set_permissions(fs::Permissions::from_mode(unit.mode))?;
        out.sync_all()?;
        if replace {
            fs::rename(&pending, file)
        } else {
            fs::hard_link(&pending, file)
        }
    };
    let placed = place().map_err(|err| io_error(file, err));
    let _ = fs::remove_file(&pending);
    placed
}

fn remove_unit(ctx: &ServiceContext, file: &Path) -> Result<()> {
    if ctx.system_units.is_some() {
        return ctx.step(&argv(&["sudo", "--", "/usr/bin/rm", "-f", "--", &display(file)])).map(|_| ());
    }
    match fs::remove_file(file) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(io_error(file, err)),
        _ => Ok(()),
    }
}

/// One service operation at a time, also against the TypeScript command line.
fn with_unit_lock<T>(ctx: &ServiceContext, file: &Path, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    let lock = PathBuf::from(format!("{}.bosun-lock", file.display()));
    if ctx.platform == ServicePlatform::Launchd && ctx.staging {
        let guard = try_private_file_lock(&PathBuf::from(format!("{}.bosun-operation.lock", file.display())))
            .map_err(|err| err.to_string())?;
        if guard.is_none() {
            return Err("another operation holds the staging unit lock".into());
        }
        if lexists(&lock) {
            return Err("an older staging installer holds or left a unit lock".into());
        }
        return operation();
    }
    if ctx.system_units.is_some() {
        ctx.step(&argv(&["sudo", "--", "/usr/bin/mkdir", "-m", "0700", "--", &display(&lock)]))?;
        let result = operation();
        let released = ctx.step(&argv(&["sudo", "--", "/usr/bin/rmdir", "--", &display(&lock)]));
        let value = result?;
        released?;
        return Ok(value);
    }
    use std::os::unix::fs::DirBuilderExt;
    if let Err(err) = fs::DirBuilder::new().mode(0o700).create(&lock) {
        return Err(if err.kind() == std::io::ErrorKind::AlreadyExists {
            format!("another Bosun service operation holds {}", lock.display())
        } else {
            io_error(&lock, err)
        });
    }
    let result = operation();
    let _ = fs::remove_dir(&lock);
    result
}

fn loaded_from(loaded: Option<&str>, file: &Path) -> bool {
    loaded.is_some_and(|path| {
        Path::new(path) == file || file.canonicalize().is_ok_and(|real| Path::new(path) == real)
    })
}

fn manager_state(ctx: &ServiceContext, file: &Path, owned: bool) -> Result<ManagerState> {
    if ctx.platform == ServicePlatform::Launchd {
        let result = ctx.exec(&argv(&["launchctl", "print", &ctx.target()]));
        let active = result.ok();
        if !active && result.code != Some(113) {
            return Err("launchctl could not inspect the user's GUI service domain".into());
        }
        if active {
            let path = result.stdout.lines().find_map(|line| line.trim_start().strip_prefix("path = "));
            if !owned || !loaded_from(path, file) {
                return Err(format!(
                    "refusing to manage launchd service loaded from {}",
                    path.unwrap_or("an unknown unit")
                ));
            }
        }
        let disabled = ctx.exec(&argv(&["launchctl", "print-disabled", &format!("gui/{}", ctx.uid)]));
        if !disabled.ok() {
            return Err("launchctl could not inspect the user's disabled services".into());
        }
        return match parse_launchctl_disabled(&disabled.stdout, ctx.label()) {
            Some(true) => Ok(ManagerState { active, enabled: Enabled::No }),
            Some(false) => Ok(ManagerState { active, enabled: Enabled::Yes }),
            None => Err("ambiguous launchd disabled override".into()),
        };
    }
    let props = if ctx.system_units.is_some() {
        "--property=LoadState,FragmentPath,UnitFileState,ActiveState,DropInPaths,User"
    } else {
        "--property=LoadState,FragmentPath,UnitFileState,ActiveState"
    };
    let result = ctx.exec(&ctx.systemctl(false, &["show", props, "--", &ctx.systemd_unit()]));
    let fields: HashMap<&str, &str> = result.stdout.lines().filter_map(|line| line.split_once('=')).collect();
    let field = |name: &str| fields.get(name).copied().filter(|value| !value.is_empty());
    let active_state = field("ActiveState");
    if ctx.system_units.is_some() && field("DropInPaths").is_some() {
        return Err("refusing to manage a Bosun system service with systemd drop-in overrides".into());
    }
    if field("LoadState") == Some("not-found")
        && field("FragmentPath").is_none()
        && matches!(active_state, None | Some("inactive"))
    {
        return Ok(ManagerState { active: false, enabled: Enabled::No });
    }
    if !result.ok() || !fields.contains_key("LoadState") {
        return Err(if ctx.system_units.is_some() {
            "systemctl could not inspect the system service manager"
        } else {
            "systemctl could not inspect the user's service manager"
        }
        .into());
    }
    if !owned || !loaded_from(field("FragmentPath"), file) {
        return Err(format!(
            "refusing to manage systemd service loaded from {}",
            field("FragmentPath").unwrap_or("an unknown unit")
        ));
    }
    if ctx.system_units.is_some() && field("User") != Some(ctx.uid.to_string().as_str()) {
        return Err("refusing to manage a Bosun system service configured for a different user".into());
    }
    Ok(ManagerState {
        active: matches!(active_state, Some("active" | "activating" | "reloading")),
        enabled: match field("UnitFileState") {
            Some("enabled") => Enabled::Yes,
            Some("enabled-runtime") => Enabled::Runtime,
            _ => Enabled::No,
        },
    })
}

/// The service manager opens the log before the daemon can check its state directory.
fn prepare_logs(paths: &BosunPaths) -> Result<()> {
    paths.ensure_dirs().map_err(|err| err.to_string())?;
    let log = &paths.daemon_log;
    match OpenOptions::new().append(true).create_new(true).mode(0o600).open(log) {
        Err(err) if err.kind() != std::io::ErrorKind::AlreadyExists => return Err(io_error(log, err)),
        _ => {}
    }
    let meta = fs::symlink_metadata(log).map_err(|err| io_error(log, err))?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(format!("refusing to use an indirect daemon log: {}", log.display()));
    }
    Ok(())
}

fn restore_unit(
    ctx: &ServiceContext,
    file: &Path,
    previous: Option<&UnitSnapshot>,
    expected: Option<&UnitSnapshot>,
    state: ManagerState,
) -> Result<()> {
    assert_unchanged(ctx, file, expected)?;
    let unit = ctx.systemd_unit();
    if ctx.platform == ServicePlatform::Launchd {
        // A failed bootstrap can still leave a job registered.
        let _ = ctx.step(&argv(&["launchctl", "bootout", &ctx.target()]));
    } else if state.enabled == Enabled::No || (ctx.headless && state.enabled == Enabled::Runtime) {
        ctx.exec(&ctx.systemctl(true, &["disable", "--", &unit]));
    }
    assert_unchanged(ctx, file, expected)?;
    match previous {
        Some(previous) => write_unit(ctx, file, previous, expected.is_some())?,
        None => remove_unit(ctx, file)?,
    }
    if ctx.platform == ServicePlatform::Launchd {
        let mut started = Ok(());
        if state.active {
            let mut steps = Vec::new();
            if state.enabled == Enabled::No {
                steps.push(argv(&["launchctl", "enable", &ctx.target()]));
            }
            steps.push(argv(&["launchctl", "bootstrap", &format!("gui/{}", ctx.uid), &display(file)]));
            started = ctx.steps(&steps);
        }
        if state.enabled == Enabled::No {
            ctx.step(&argv(&["launchctl", "disable", &ctx.target()]))?;
        }
        return started;
    }
    ctx.step(&ctx.reload())?;
    match state.enabled {
        Enabled::Yes => ctx.step(&ctx.systemctl(true, &["enable", "--", &unit])).map(|_| ())?,
        Enabled::Runtime => ctx.step(&ctx.systemctl(true, &["enable", "--runtime", "--", &unit])).map(|_| ())?,
        Enabled::No => {}
    }
    let last = ctx.systemctl(true, &[if state.active { "restart" } else { "stop" }, "--", &unit]);
    match ctx.step(&last) {
        Err(err) if previous.is_some() => Err(err),
        _ => Ok(()),
    }
}

fn restored(
    ctx: &ServiceContext,
    file: &Path,
    previous: Option<&UnitSnapshot>,
    expected: Option<&UnitSnapshot>,
    state: ManagerState,
    failure: String,
) -> String {
    match restore_unit(ctx, file, previous, expected, state) {
        Ok(()) => failure,
        Err(rollback) => format!("{failure}; restoring the previous service also failed: {rollback}"),
    }
}

pub fn install_service(ctx: &ServiceContext) -> Result<PathBuf> {
    if ctx.system_units.is_none() {
        return install_at_location(ctx);
    }
    // Hold the user unit's lock too, so an ordinary install cannot run at the same time.
    let user = ctx.without_system_units();
    let user_file = user.unit_path();
    let directory = user_file.parent().unwrap_or(Path::new("/"));
    fs::create_dir_all(directory).map_err(|err| io_error(directory, err))?;
    with_unit_lock(&user, &user_file, || {
        if lexists(&user_file) {
            return Err("a Bosun user unit already exists; refusing to install a second service".into());
        }
        install_at_location(ctx)
    })
}

fn install_at_location(ctx: &ServiceContext) -> Result<PathBuf> {
    let file = ctx.unit_path();
    ctx.require_separate_staging_home()?;
    // Reject an invalid context before anything is created.
    render_unit(ctx)?;
    if ctx.system_units.is_none() {
        let directory = file.parent().unwrap_or(Path::new("/"));
        fs::create_dir_all(directory).map_err(|err| io_error(directory, err))?;
    }
    with_unit_lock(ctx, &file, || {
        check_staging_home(ctx)?;
        if ctx.platform == ServicePlatform::Systemd
            && ctx.system_units.is_none()
            && lexists(&ctx.with_system_units(SystemUnitDirectory::default()).unit_path())
        {
            return Err("a Bosun system unit already exists; use service install --headless".into());
        }
        let previous = owned_unit(ctx, &file)?;
        let previous = previous.as_ref();
        if previous.is_some_and(|unit| !uses_state_home(ctx, &unit.text)) {
            return Err(HOME_DIFFERS.into());
        }
        let text = render_unit(&with_staging_relay(ctx, previous)?)?;
        let state = manager_state(ctx, &file, previous.is_some())?;
        if ctx.system_units.is_none() {
            prepare_logs(&ctx.paths)?;
        }
        assert_unchanged(ctx, &file, previous)?;
        let pending = UnitSnapshot { text, mode: if ctx.system_units.is_some() { 0o644 } else { 0o600 } };
        write_unit(ctx, &file, &pending, previous.is_some())?;
        let start = || -> Result<()> {
            let steps = install_steps(ctx, state);
            if ctx.system_units.is_some() {
                // Check the manager's effective user and drop-ins before a system unit starts.
                ctx.steps(&steps[..1])?;
                manager_state(ctx, &file, true)?;
                assert_unchanged(ctx, &file, Some(&pending))?;
                ctx.steps(&steps[1..])?;
            } else {
                ctx.steps(&steps)?;
            }
            if ctx.headless && service_status(ctx).detail != "enabled, active" {
                return Err("the headless Bosun service did not become active and enabled for boot".into());
            }
            Ok(())
        };
        start().map_err(|failure| restored(ctx, &file, previous, Some(&pending), state, failure))
    })?;
    Ok(file)
}

/// Removes the service of a program that is gone, from within that service. The file goes first, because stopping the job
/// also ends this process. A service that another copy of the app installed since then stays.
pub fn remove_own_service(ctx: &ServiceContext) -> Result<bool> {
    let file = ctx.unit_path();
    if !lexists(&file) {
        return Ok(false);
    }
    let program = format!("<string>{}</string>", crate::service::xml_escape(&ctx.program[0]));
    let removed = with_unit_lock(ctx, &file, || {
        let ours = owned_unit(ctx, &file)?.is_some_and(|unit| unit.text.contains(&program));
        if ours {
            remove_unit(ctx, &file)?;
        }
        Ok(ours)
    })?;
    if removed {
        ctx.step(&argv(&["launchctl", "bootout", &ctx.target()]))?;
    }
    Ok(removed)
}

/// Returns the unit path and whether there was a unit to remove.
pub fn uninstall_service(ctx: &ServiceContext) -> Result<(PathBuf, bool)> {
    let file = ctx.unit_path();
    if !file.is_absolute() {
        return Err("service paths must be absolute".into());
    }
    if !file.parent().is_some_and(Path::exists) || (ctx.system_units.is_some() && !lexists(&file)) {
        return Ok((file, false));
    }
    let removed = with_unit_lock(ctx, &file, || {
        let Some(previous) = owned_unit(ctx, &file)? else {
            return Ok(false);
        };
        let state = manager_state(ctx, &file, true)?;
        assert_unchanged(ctx, &file, Some(&previous))?;
        let mut pending = Some(&previous);
        let mut remove = || -> Result<()> {
            ctx.steps(&uninstall_steps(ctx, state))?;
            assert_unchanged(ctx, &file, Some(&previous))?;
            remove_unit(ctx, &file)?;
            pending = None;
            if ctx.platform == ServicePlatform::Systemd {
                ctx.step(&ctx.reload())?;
            }
            Ok(())
        };
        match remove() {
            Ok(()) => Ok(true),
            Err(failure) => Err(restored(ctx, &file, Some(&previous), pending, state, failure)),
        }
    })?;
    Ok((file, removed))
}

/// Picks the Linux scope that starts at boot, without crossing between existing installs.
pub fn headless_context(
    ctx: &ServiceContext,
    install: bool,
    directory: SystemUnitDirectory,
) -> Result<ServiceContext> {
    if ctx.platform != ServicePlatform::Systemd {
        return Err("--headless is supported only on Linux".into());
    }
    if ctx.uid == 0 || ctx.uid == u32::MAX {
        return Err("run headless service management as the intended non-root user".into());
    }
    let runtime = format!("/run/user/{}", ctx.uid);
    let inner = ctx.run.clone();
    let user = ServiceContext {
        headless: true,
        // An SSH session may not have the addresses of the user's manager.
        run: Arc::new(move |argv, options| {
            if argv.len() > 1 && argv[0] == "systemctl" && argv[1] == "--user" {
                let mut options = options.clone();
                options.env.push(("XDG_RUNTIME_DIR".into(), runtime.clone()));
                options.env.push(("DBUS_SESSION_BUS_ADDRESS".into(), format!("unix:path={runtime}/bus")));
                return inner(argv, &options);
            }
            inner(argv, options)
        }),
        ..ctx.clone()
    };
    let inner = ctx.run.clone();
    let system = ServiceContext {
        headless: true,
        system_units: Some(directory),
        run: Arc::new(move |argv, options| {
            let result = inner(argv, options);
            let stderr = result.stderr.to_lowercase();
            // On a minimal host only root may reach the system manager's socket.
            if argv[0] == "systemctl"
                && !result.ok()
                && ["failed to connect to bus", "access denied", "not authorized"].iter().any(|s| stderr.contains(s))
            {
                let mut elevated = self::argv(&["sudo", "--", "/usr/bin/systemctl"]);
                elevated.extend_from_slice(&argv[1..]);
                return inner(&elevated, options);
            }
            result
        }),
        ..ctx.clone()
    };
    let has_user = lexists(&user.unit_path());
    if lexists(&system.unit_path()) {
        if has_user {
            return Err("both Bosun user and system units exist; remove the unwanted unit before continuing".into());
        }
        return Ok(system);
    }
    if !install {
        return Ok(user);
    }

    let uid = ctx.uid.to_string();
    let limit = |seconds| ExecOptions { timeout: Some(Duration::from_secs(seconds)), ..Default::default() };
    let linger = (ctx.run)(&argv(&["loginctl", "show-user", &uid, "--property=Linger", "--value"]), &limit(10));
    let mut persistent = linger.ok() && linger.stdout.trim() == "yes";
    if !persistent {
        let result = (ctx.run)(&argv(&["loginctl", "--no-ask-password", "enable-linger", &uid]), &limit(10));
        persistent = result.ok();
        let stderr = result.stderr.to_lowercase();
        // Running the command as root does not help when there is no login manager at all.
        if !persistent
            && result.code.is_some()
            && ["access denied", "not authorized", "authentication", "permission"].iter().any(|s| stderr.contains(s))
        {
            persistent =
                (ctx.run)(&argv(&["sudo", "--", "/usr/bin/loginctl", "enable-linger", &uid]), &limit(30)).ok();
        }
    }
    if persistent {
        for attempt in 0..10 {
            let show = argv(&["systemctl", "--user", "show", "--property=Version", "--value"]);
            if (user.run)(&show, &limit(1)).ok() {
                return Ok(user);
            }
            if attempt < 9 {
                std::thread::sleep(Duration::from_millis(150));
            }
        }
    }
    if has_user {
        return Err("the existing Bosun user unit cannot be made boot-persistent; repair its systemd user manager before retrying".into());
    }
    if !(system.run)(&argv(&["systemctl", "show", "--property=Version", "--value"]), &limit(10)).ok() {
        return Err("no usable systemd manager is available for the headless Bosun service".into());
    }
    Ok(system)
}

/// Lets a plain status find the system unit of a headless install, without asking for sudo.
pub fn status_context(ctx: &ServiceContext) -> ServiceContext {
    if ctx.platform == ServicePlatform::Systemd && ctx.uid != 0 {
        let system = ctx.with_system_units(SystemUnitDirectory::default());
        if system.unit_path().exists() {
            return system;
        }
    }
    ctx.clone()
}

pub fn service_status(ctx: &ServiceContext) -> ServiceStatus {
    let unit_file = ctx.unit_path();
    let installed = unit_file.exists();
    if ctx.platform == ServicePlatform::Launchd {
        let job = ctx.exec(&argv(&["launchctl", "print", &ctx.target()]));
        let loaded = job.ok();
        let (state, pid) =
            if loaded { parse_launchctl_print(&job.stdout) } else { ("not loaded".to_owned(), None) };
        let disabled = ctx.exec(&argv(&["launchctl", "print-disabled", &format!("gui/{}", ctx.uid)]));
        return ServiceStatus {
            platform: ctx.platform,
            unit_file,
            installed,
            loaded,
            running: state == "running",
            pid,
            disabled: disabled.ok() && parse_launchctl_disabled(&disabled.stdout, ctx.label()) == Some(true),
            detail: state,
        };
    }
    let unit = ctx.systemd_unit();
    let ask = |verb: &str| ctx.exec(&ctx.systemctl(false, &[verb, &unit])).stdout.trim().to_owned();
    let (enabled, active) = (ask("is-enabled"), ask("is-active"));
    let known = |text: &str| if text.is_empty() { "unknown".to_owned() } else { text.to_owned() };
    ServiceStatus {
        platform: ctx.platform,
        unit_file,
        installed,
        loaded: enabled == "enabled" || enabled == "enabled-runtime",
        running: active == "active",
        pid: None,
        disabled: enabled == "disabled" || enabled == "masked",
        detail: format!("{}, {}", known(&enabled), known(&active)),
    }
}

/// One line for `bosun status` and `bosun service status`.
pub fn describe(status: &ServiceStatus) -> String {
    let platform = match status.platform {
        ServicePlatform::Launchd => "launchd",
        ServicePlatform::Systemd => "systemd",
    };
    if !status.installed && !status.loaded {
        return format!("{platform}: not installed");
    }
    let installed = if status.installed { "installed" } else { "unit file missing" };
    let loaded = if status.loaded { "loaded" } else { "not loaded" };
    let running = match (status.running, status.pid) {
        (true, Some(pid)) => format!("running (pid {pid})"),
        (true, None) => "running".to_owned(),
        _ => format!("not running ({})", status.detail),
    };
    format!("{platform}: {installed}, {loaded}, {running}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    type Calls = Arc<Mutex<Vec<Vec<String>>>>;

    struct Fixture {
        root: tempfile::TempDir,
        calls: Calls,
    }

    fn reply(code: i32, stdout: &str, stderr: &str) -> ExecResult {
        ExecResult { code: Some(code), stdout: stdout.into(), stderr: stderr.into() }
    }

    impl Fixture {
        fn new() -> Self {
            Self { root: tempfile::tempdir().unwrap(), calls: Calls::default() }
        }

        /// Answers by the first three words of the argv, like the TypeScript fixture.
        fn runner(&self, responses: &[(&str, ExecResult)]) -> Runner {
            let calls = self.calls.clone();
            let responses: HashMap<String, ExecResult> =
                responses.iter().map(|(key, value)| ((*key).to_owned(), value.clone())).collect();
            let stopped = Mutex::new(false);
            Arc::new(move |argv, _| {
                calls.lock().unwrap().push(argv.to_vec());
                let key = argv.iter().take(3).cloned().collect::<Vec<_>>().join(" ");
                let mut stopped = stopped.lock().unwrap();
                match &*argv[1] {
                    "bootout" => *stopped = true,
                    "bootstrap" => *stopped = false,
                    "print" if *stopped => return reply(113, "", ""),
                    _ => {}
                }
                responses.get(&key).cloned().unwrap_or_else(|| {
                    if key.starts_with("launchctl print ") {
                        reply(113, "", "")
                    } else if key == "systemctl --user show" {
                        reply(0, "LoadState=not-found\n", "")
                    } else {
                        reply(0, "", "")
                    }
                })
            })
        }

        fn ctx(&self, platform: ServicePlatform) -> ServiceContext {
            let root = self.root.path().canonicalize().unwrap();
            ServiceContext {
                platform,
                paths: BosunPaths::new(root.join("bosun home")),
                user_home: root.join("home"),
                env: HashMap::new(),
                program: argv(&["/opt/bosun/bin/bosun", "daemon"]),
                uid: 501,
                staging: false,
                headless: false,
                system_units: None,
                run: self.runner(&[]),
            }
        }

        fn take(&self) -> Vec<Vec<String>> {
            std::mem::take(&mut self.calls.lock().unwrap())
        }
    }

    fn loaded(file: &Path, enabled: &str) -> ExecResult {
        reply(
            0,
            &format!(
                "LoadState=loaded\nFragmentPath={}\nUnitFileState={enabled}\nActiveState=active\n",
                file.display()
            ),
            "",
        )
    }

    fn systemd_query() -> Vec<String> {
        argv(&[
            "systemctl",
            "--user",
            "show",
            "--property=LoadState,FragmentPath,UnitFileState,ActiveState",
            "--",
            "bosund.service",
        ])
    }

    #[test]
    fn systemd_install_and_uninstall_run_the_exact_steps() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        let file = install_service(&c).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), render_unit(&c).unwrap());
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&c.paths.daemon_log).unwrap().mode() & 0o777, 0o600);
        let reload = argv(&["systemctl", "--user", "daemon-reload"]);
        assert_eq!(
            f.take(),
            [
                systemd_query(),
                reload.clone(),
                argv(&["systemctl", "--user", "enable", "--now", "--", "bosund.service"]),
            ]
        );

        c.run = f.runner(&[("systemctl --user show", loaded(&file, "enabled"))]);
        assert_eq!(uninstall_service(&c).unwrap(), (file.clone(), true));
        assert_eq!(
            f.take(),
            [
                systemd_query(),
                argv(&["systemctl", "--user", "disable", "--now", "--", "bosund.service"]),
                reload,
            ]
        );
        assert_eq!(uninstall_service(&c).unwrap(), (file.clone(), false));
        assert!(f.take().is_empty());
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 0);
    }

    #[test]
    fn launchd_install_and_uninstall_run_the_exact_steps() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Launchd);
        let file = install_service(&c).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), render_unit(&c).unwrap());
        let query = argv(&["launchctl", "print", "gui/501/dev.bosun.bosund"]);
        let disabled = argv(&["launchctl", "print-disabled", "gui/501"]);
        assert_eq!(
            f.take(),
            [
                query.clone(),
                disabled.clone(),
                argv(&["launchctl", "bootstrap", "gui/501", &display(&file)]),
            ]
        );
        let print = reply(0, &format!("path = {}\n", file.display()), "");
        c.run = f.runner(&[("launchctl print gui/501/dev.bosun.bosund", print)]);
        assert_eq!(uninstall_service(&c).unwrap(), (file.clone(), true));
        assert_eq!(
            f.take(),
            [query.clone(), disabled, argv(&["launchctl", "bootout", "gui/501/dev.bosun.bosund"]), query]
        );
        assert!(!file.exists());
    }

    #[test]
    fn a_deleted_app_removes_only_its_own_service() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Launchd);
        let file = install_service(&c).unwrap();
        f.take();
        c.program = argv(&["/opt/other/bosun", "daemon"]);
        assert!(!remove_own_service(&c).unwrap());
        assert!(file.exists() && f.take().is_empty());
        c.program = f.ctx(ServicePlatform::Launchd).program;
        assert!(remove_own_service(&c).unwrap());
        assert!(!file.exists());
        assert_eq!(f.take()[0], argv(&["launchctl", "bootout", "gui/501/dev.bosun.bosund"]));
        assert!(!remove_own_service(&c).unwrap());
    }

    #[test]
    fn a_failed_first_start_removes_the_new_unit() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Launchd);
        c.run = f.runner(&[("launchctl bootstrap gui/501", reply(5, "", "Bootstrap failed: 5"))]);
        assert!(install_service(&c).unwrap_err().contains("Bootstrap failed: 5"));
        assert!(!c.unit_path().exists());
        assert_eq!(
            f.take().iter().rev().find(|step| step[1] != "print").unwrap(),
            &argv(&["launchctl", "bootout", "gui/501/dev.bosun.bosund"])
        );
    }

    /// As launchd does it: a job that was told to stop is there for a moment, and no other can start under its name.
    struct Launchd {
        file: PathBuf,
        /// The program of the job, and how many more looks find it once it was told to stop.
        job: Option<(String, Option<u32>)>,
        /// A program that launchd does not take.
        refuses: Option<&'static str>,
        refused: u32,
    }

    impl Launchd {
        fn run(&mut self, argv: &[String]) -> ExecResult {
            if let Some((_, Some(left))) = &mut self.job {
                *left -= 1;
                if *left == 0 {
                    self.job = None;
                }
            }
            match (&*argv[1], &mut self.job) {
                ("print", Some(_)) => reply(0, &format!("path = {}\n", self.file.display()), ""),
                ("print", None) => reply(113, "", ""),
                ("bootout", Some((_, stops))) => {
                    *stops = Some(5);
                    reply(BOOT_IN_PROGRESS, "", "Boot-out failed: 36: Operation now in progress")
                }
                ("bootstrap", job) => {
                    let text = fs::read_to_string(&self.file).unwrap();
                    if job.is_some() || self.refuses.is_some_and(|program| text.contains(program)) {
                        self.refused += 1;
                        return reply(BOOT_IO_ERROR, "", "Bootstrap failed: 5: Input/output error");
                    }
                    *job = Some((text, None));
                    reply(0, "", "")
                }
                _ => reply(0, "", ""),
            }
        }
    }

    #[test]
    fn an_update_waits_until_launchd_let_go_of_the_running_service() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Launchd);
        let launchd = Arc::new(Mutex::new(Launchd { file: c.unit_path(), job: None, refuses: None, refused: 0 }));
        let manager = launchd.clone();
        c.run = Arc::new(move |argv, _| manager.lock().unwrap().run(argv));
        let runs = |program: &str| {
            let launchd = launchd.lock().unwrap();
            launchd.job.as_ref().is_some_and(|(text, stops)| stops.is_none() && text.contains(program))
        };
        install_service(&c).unwrap();
        c.program = argv(&["/opt/next/bosun", "daemon"]);
        install_service(&c).unwrap();
        assert!(runs("/opt/next/bosun"));
        assert_eq!(launchd.lock().unwrap().refused, 0);

        // One that launchd does not take leaves the service before it running.
        launchd.lock().unwrap().refuses = Some("/opt/broken/bosun");
        c.program = argv(&["/opt/broken/bosun", "daemon"]);
        let failure = install_service(&c).unwrap_err();
        assert!(failure.contains("Bootstrap failed: 5") && !failure.contains("restoring"), "{failure}");
        assert!(runs("/opt/next/bosun"));

        c.program = argv(&["/opt/next/bosun", "daemon"]);
        uninstall_service(&c).unwrap();
        install_service(&c).unwrap();
        assert!(runs("/opt/next/bosun"));
    }

    #[test]
    fn a_failed_restart_puts_the_previous_unit_back_and_restarts_it() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        let file = install_service(&c).unwrap();
        let old = fs::read_to_string(&file).unwrap();
        c.program = argv(&["/opt/next/bosun", "daemon"]);
        let inner = f.runner(&[("systemctl --user show", loaded(&file, "enabled-runtime"))]);
        let restarts = Arc::new(Mutex::new(Vec::new()));
        let (seen, unit) = (restarts.clone(), file.clone());
        c.run = Arc::new(move |argv, options| {
            let result = inner(argv, options);
            if argv[2] != "restart" {
                return result;
            }
            let mut seen = seen.lock().unwrap();
            seen.push(fs::read_to_string(&unit).unwrap());
            if seen.len() == 1 { reply(1, "", "restart failed") } else { result }
        });
        f.take();
        assert!(install_service(&c).unwrap_err().ends_with("restart failed"));
        let restarts = restarts.lock().unwrap();
        assert_eq!(restarts.len(), 2);
        assert!(restarts[0].contains("/opt/next/bosun"));
        assert_eq!(restarts[1], old);
        assert_eq!(fs::read_to_string(&file).unwrap(), old);
        // Enablement that lasts only until reboot stays that way.
        assert!(f.take().contains(&argv(&[
            "systemctl", "--user", "enable", "--runtime", "--", "bosund.service"
        ])));
    }

    #[test]
    fn units_bosun_did_not_write_are_left_alone() {
        let f = Fixture::new();
        let c = f.ctx(ServicePlatform::Systemd);
        let file = c.unit_path();
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let edited = format!("{}# User edit\n", render_unit(&c).unwrap());
        for text in ["[Service]\nExecStart=/opt/other/service\n", &edited] {
            fs::write(&file, text).unwrap();
            assert!(install_service(&c).unwrap_err().contains("unmanaged or edited"));
            assert!(uninstall_service(&c).unwrap_err().contains("unmanaged or edited"));
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
        }
        fs::remove_file(&file).unwrap();
        let target = f.root.path().join("other");
        fs::write(&target, render_unit(&c).unwrap()).unwrap();
        std::os::unix::fs::symlink(&target, &file).unwrap();
        assert!(install_service(&c).unwrap_err().contains("unmanaged or edited"));
        assert!(f.take().is_empty());
    }

    /// Text of `renderSystemdUnit(ctx, true)` and `renderLaunchdPlist(ctx, true)` of `service.ts`.
    #[test]
    fn a_unit_from_before_the_footer_is_taken_over() {
        for platform in [ServicePlatform::Systemd, ServicePlatform::Launchd] {
            let f = Fixture::new();
            let mut c = f.ctx(platform);
            let home = display(&c.user_home);
            // The TypeScript PATH: another order than this daemon's, without ~/.cargo/bin.
            let path = format!("{home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/data/mise/shims:{home}/.bun/bin:{home}/.npm-global/bin:/usr/bin:/bin:/snap/bin:/usr/sbin:/sbin");
            c.env.insert("MISE_DATA_DIR".into(), "/data/mise".into());
            c.program[0] = "/opt/100% bosun/$x/bosun".into();
            let state = display(&c.paths.home);
            let old = if platform == ServicePlatform::Systemd {
                format!(
                    "[Unit]\nDescription=Bosun machine daemon\nAfter=network-online.target\nWants=network-online.target\n\n\
                     [Service]\nType=simple\nExecStart=\"/opt/100%% bosun/$$x/bosun\" daemon\n\
                     Environment=PATH={path}\nEnvironment=HOME={home}\nEnvironment=\"BOSUN_HOME={state}\"\n\
                     Environment=DSH_TELEMETRY_DISABLED=1\nRestart=always\nRestartSec=10\n\
                     StandardOutput=append:{state}/logs/bosund.log\nStandardError=append:{state}/logs/bosund.log\n\n\
                     [Install]\nWantedBy=default.target\n"
                )
            } else {
                let mut spec = LaunchdPlistSpec::new(
                    LAUNCHD_LABEL,
                    c.program.clone(),
                    &c.user_home,
                    &c.paths.home,
                    &c.paths.daemon_log,
                );
                spec.path_env = Some(path.clone());
                render_launchd_plist(&spec)
            };
            let file = c.unit_path();
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            for edited in [
                old.replace("/usr/bin:", "/usr/bin:/opt/mine:"),
                old.replace("10", "11"),
                old.replace("/bosun home", "/other"),
            ] {
                fs::write(&file, &edited).unwrap();
                assert!(install_service(&c).unwrap_err().contains("unmanaged or edited"), "{edited}");
                assert_eq!(fs::read_to_string(&file).unwrap(), edited);
            }
            fs::write(&file, &old).unwrap();
            // An option the first releases did not have can come with the same step.
            c.env.insert("BOSUN_DEV_PORTS".into(), "1".into());
            install_service(&c).unwrap();
            let new = fs::read_to_string(&file).unwrap();
            assert_eq!(new, render_unit(&c).unwrap());
            assert!(new.contains("BOSUN_DEV_PORTS"));
            fs::write(&file, &old).unwrap();
            assert!(uninstall_service(&c).unwrap().1);
            assert!(!file.exists());
        }
    }

    #[test]
    fn a_unit_loaded_from_elsewhere_is_never_replaced() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        c.run = f.runner(&[(
            "systemctl --user show",
            reply(0, "LoadState=loaded\nFragmentPath=/other/bosund.service\n", ""),
        )]);
        assert!(install_service(&c).unwrap_err().contains("refusing to manage systemd service"));
        assert!(!c.unit_path().exists());
        assert_eq!(f.take(), [systemd_query()]);
    }

    #[test]
    fn an_upgrade_keeps_the_state_directory_and_the_lock_admits_one_operation() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        let file = install_service(&c).unwrap();
        let unit = fs::read_to_string(&file).unwrap();
        let original = c.paths.clone();
        c.paths = BosunPaths::new(f.root.path().join("another"));
        assert_eq!(install_service(&c).unwrap_err(), HOME_DIFFERS);
        assert_eq!(fs::read_to_string(&file).unwrap(), unit);

        c.paths = original;
        let lock = PathBuf::from(format!("{}.bosun-lock", file.display()));
        fs::create_dir(&lock).unwrap();
        assert!(install_service(&c).unwrap_err().contains("another Bosun service operation holds"));
        assert!(lock.exists());
    }

    #[test]
    fn the_installer_refuses_a_log_linked_to_a_state_file() {
        let f = Fixture::new();
        let c = f.ctx(ServicePlatform::Systemd);
        c.paths.ensure_dirs().unwrap();
        fs::write(&c.paths.config, "state").unwrap();
        fs::hard_link(&c.paths.config, &c.paths.daemon_log).unwrap();
        assert!(install_service(&c).unwrap_err().contains("refusing to use an indirect daemon log"));
        assert!(!c.unit_path().exists());
    }

    #[test]
    fn an_edit_made_while_the_manager_answers_survives() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        let file = install_service(&c).unwrap();
        let inner = f.runner(&[("systemctl --user show", loaded(&file, "enabled"))]);
        let unit = file.clone();
        c.run = Arc::new(move |argv, options| {
            fs::write(&unit, "manual edit").unwrap();
            inner(argv, options)
        });
        assert!(install_service(&c).unwrap_err().contains("the unit changed"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "manual edit");
    }

    #[test]
    fn linux_staging_has_its_own_unit_home_and_relay() {
        let f = Fixture::new();
        let production = f.ctx(ServicePlatform::Systemd);
        let production_file = install_service(&production).unwrap();
        let mut staging = ServiceContext { staging: true, ..production.clone() };
        staging.env.insert("BOSUN_RELAY_URL".into(), "wss://preview.example.test/ws".into());
        assert!(install_service(&staging).unwrap_err().contains("requires a staging state directory"));
        staging.paths = BosunPaths::new(staging.user_home.join(".bosun-staging"));
        let file = install_service(&staging).unwrap();
        assert_eq!(file, production_file.with_file_name("bosund-staging.service"));
        let unit = fs::read_to_string(&file).unwrap();
        assert!(unit.contains("Environment=BOSUN_STAGING_LOCAL=1\n"));
        assert!(unit.contains(&format!("BOSUN_RELAY_URL={DEFAULT_STAGING_RELAY_URL}\n")));
        assert!(!unit.contains("BOSUN_LIVE_RELAY_URL"));
    }

    #[test]
    fn a_staging_launch_agent_keeps_its_relay_routes() {
        let f = Fixture::new();
        let (account, live) = ("wss://preview.example.test/ws", "wss://preview.example.test:9443");
        let mut c = ServiceContext { staging: true, ..f.ctx(ServicePlatform::Launchd) };
        let plain = c.clone();
        c.env.insert("BOSUN_ACCOUNT_URL".into(), account.into());
        c.env.insert("BOSUN_LIVE_RELAY_URL".into(), live.into());
        let file = install_service(&c).unwrap();
        let first = fs::read_to_string(&file).unwrap();
        assert!(first.contains(account) && first.contains(live));
        let saved = serde_json::json!({ "EnvironmentVariables": {
            "BOSUN_RELAY_URL": account, "BOSUN_LIVE_RELAY_URL": live,
        }});
        let run = f.runner(&[("/usr/bin/plutil -convert json", reply(0, &saved.to_string(), ""))]);
        install_service(&ServiceContext { run: run.clone(), ..plain.clone() }).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), first);

        let other = "wss://other-preview.example.test/ws";
        let mut moved = ServiceContext { run, ..plain };
        moved.env.insert("BOSUN_ACCOUNT_URL".into(), other.into());
        install_service(&moved).unwrap();
        let replaced = fs::read_to_string(&file).unwrap();
        assert!(replaced.contains(other) && !replaced.contains(live));
    }

    #[test]
    fn headless_install_enables_lingering_and_reaches_the_user_manager_from_ssh() {
        let f = Fixture::new();
        let mut c = f.ctx(ServicePlatform::Systemd);
        let inner = f.runner(&[
            ("loginctl show-user 501", reply(0, "no\n", "")),
            ("systemctl --user is-enabled", reply(0, "enabled\n", "")),
            ("systemctl --user is-active", reply(0, "active\n", "")),
        ]);
        c.run = Arc::new(move |argv, options| {
            if argv[0] == "systemctl" && argv[1] == "--user" {
                assert!(options.env.contains(&("XDG_RUNTIME_DIR".into(), "/run/user/501".into())));
            }
            inner(argv, options)
        });
        let system = SystemUnitDirectory { path: f.root.path().join("system"), owner_uid: 0 };
        let selected = headless_context(&c, true, system.clone()).unwrap();
        assert_eq!(install_service(&selected).unwrap(), c.unit_path());
        let calls = f.take();
        assert!(calls.contains(&argv(&["loginctl", "--no-ask-password", "enable-linger", "501"])));
        assert!(calls.iter().all(|call| call[0] != "sudo"));

        // An installed user unit is not swapped for a system unit when lingering stops working.
        c.run = f.runner(&[
            ("loginctl show-user 501", reply(1, "", "")),
            ("loginctl --no-ask-password enable-linger", reply(1, "", "No login manager")),
        ]);
        let err = headless_context(&c, true, system).err().unwrap();
        assert!(err.contains("cannot be made boot-persistent"));
        assert!(f.take().iter().all(|call| call[0] != "sudo"));
    }

    #[test]
    fn headless_falls_back_to_a_system_unit_for_this_user() {
        let f = Fixture::new();
        let directory = SystemUnitDirectory { path: f.root.path().canonicalize().unwrap().join("systemd"), owner_uid: current_uid() };
        fs::create_dir(&directory.path).unwrap();
        let file = directory.path.join("bosund-501.service");
        let active = Arc::new(Mutex::new((false, false)));
        let (state, unit, calls) = (active.clone(), file.clone(), f.calls.clone());
        let mut c = f.ctx(ServicePlatform::Systemd);
        c.run = Arc::new(move |argv, options| {
            calls.lock().unwrap().push(argv.to_vec());
            let mut state = state.lock().unwrap();
            let last = argv.last().unwrap().clone();
            if argv[0] == "loginctl" {
                return ExecResult::default();
            }
            if argv[0] == "systemctl" {
                let text = match argv[1].as_str() {
                    "is-enabled" => (if state.0 { "enabled" } else { "disabled" }).to_owned(),
                    "is-active" => (if state.0 { "active" } else { "inactive" }).to_owned(),
                    _ if argv[2] == "--property=Version" => "255".to_owned(),
                    _ if !unit.exists() => "LoadState=not-found".to_owned(),
                    _ => format!(
                        "LoadState=loaded\nFragmentPath={}\nUnitFileState={}\nActiveState={}\nUser=501\nDropInPaths=",
                        unit.display(),
                        if state.0 { "enabled" } else { "disabled" },
                        if state.0 { "active" } else { "inactive" }
                    ),
                };
                return reply(0, &text, "");
            }
            assert_eq!(argv[..2], ["sudo", "--"]);
            assert!(argv[2].starts_with("/usr/bin/"));
            match argv[2].trim_start_matches("/usr/bin/") {
                "mkdir" => fs::create_dir(&last).unwrap(),
                "rmdir" => fs::remove_dir(&last).unwrap(),
                "mktemp" => {
                    let path = last.replace("XXXXXX", "a123bc");
                    fs::write(&path, "").unwrap();
                    return reply(0, &format!("{path}\n"), "");
                }
                "tee" => fs::write(&last, options.stdin.as_ref().unwrap()).unwrap(),
                "chmod" => {
                    let mode = u32::from_str_radix(&argv[3], 8).unwrap();
                    fs::set_permissions(&last, fs::Permissions::from_mode(mode)).unwrap();
                }
                "ln" => fs::hard_link(&argv[argv.len() - 2], &last).unwrap(),
                "mv" => fs::rename(&argv[argv.len() - 2], &last).unwrap(),
                "rm" => {
                    let _ = fs::remove_file(&last);
                }
                "systemctl" => match argv[3].as_str() {
                    "enable" => state.0 = true,
                    "disable" => state.0 = false,
                    "restart" if std::mem::take(&mut state.1) => return reply(1, "", "fixture restart failure"),
                    _ => {}
                },
                other => panic!("unexpected command {other}"),
            }
            reply(0, "", "")
        });
        let selected = headless_context(&c, true, directory.clone()).unwrap();
        assert_eq!(install_service(&selected).unwrap(), file);
        let unit = fs::read_to_string(&file).unwrap();
        assert!(unit.contains("\nUser=501\n") && unit.contains("\nWantedBy=multi-user.target\n"));
        assert!(service_status(&headless_context(&c, false, directory.clone()).unwrap()).running);

        active.lock().unwrap().1 = true;
        let next = ServiceContext { program: argv(&["/opt/new/bosun", "daemon"]), ..c.clone() };
        let upgraded = headless_context(&next, true, directory.clone()).unwrap();
        assert!(install_service(&upgraded).unwrap_err().ends_with("fixture restart failure"));
        assert_eq!(fs::read_to_string(&file).unwrap(), unit);

        let selected = headless_context(&c, false, directory.clone()).unwrap();
        assert_eq!(uninstall_service(&selected).unwrap(), (file, true));
        assert_eq!(fs::read_dir(&directory.path).unwrap().count(), 0);
    }

    #[test]
    fn a_unit_rejects_control_characters_and_forwards_only_the_known_variables() {
        let f = Fixture::new();
        for platform in [ServicePlatform::Launchd, ServicePlatform::Systemd] {
            let mut c = f.ctx(platform);
            c.env.insert("BOSUN_DEV_PORTS".into(), "true".into());
            c.env.insert("BOSUN_RELAY_TOKEN".into(), "fixture-private".into());
            let unit = render_unit(&c).unwrap();
            assert!(!unit.contains("BOSUN_DEV_PORTS") && !unit.contains("fixture-private"));
            c.env.insert("BOSUN_DEV_PORTS".into(), "1".into());
            assert!(render_unit(&c).unwrap().contains("BOSUN_DEV_PORTS"));
            c.program[0].push_str("\nEnvironment=X=1");
            assert!(render_unit(&c).unwrap_err().contains("without control characters"));
        }
    }

    #[test]
    fn the_runner_passes_stdin_and_stops_at_its_limit() {
        let input = "one\n\0另一行\n";
        let given = ExecOptions { stdin: Some(input.as_bytes().to_vec()), ..Default::default() };
        assert_eq!(run_argv(&argv(&["/bin/cat"]), &given).stdout, input);
        assert_eq!(run_argv(&argv(&["/bin/cat"]), &ExecOptions::default()).code, Some(0));
        let short = ExecOptions { timeout: Some(Duration::from_millis(50)), ..Default::default() };
        assert_eq!(run_argv(&argv(&["/bin/sleep", "20"]), &short).code, None);
        assert_eq!(run_argv(&argv(&["/no/such/program"]), &short).code, None);
    }
}
