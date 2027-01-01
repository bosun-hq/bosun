//! `bosund` CLI entrypoint: full drop-in native daemon and operational CLI surface.
//!
//! Helper commands (`version`, `__check-event-loop-watchdog`, `local-app-takeover`,
//! `staging-app-service`) bypass tracing initialization so stdout remains 100% pure.
//! All tracing logs write strictly to `stderr`.

use clap::{Parser, Subcommand};
use serde_json::json;
use std::env;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use bosund::config::{
    load_or_create_config, load_or_create_identity, read_config, save_config, user_home, BosunPaths,
};
use bosund::crypto::b64u;
use bosund::enroll::{self, Invitation, LoginOptions};
use bosund::engine::{run_daemon, DaemonRunOptions};
use bosund::files::validate_project_path;
use bosund::home_check::check_home;
use bosund::identity_ext::join_request;
use bosund::local_state;
use bosund::login_path;
use bosund::projects::ProjectRegistry;
use bosund::protocol::{QueueVia, RuntimeId};
use bosund::artifacts::PublishRequest;
use bosund::relay::{send_local_ipc, LocalIpcRequest};
use bosund::runtimes::agy::{fetch_agy_quota, AgyQuotaOutcome};
use bosund::runtimes::discovery::{
    discover_active_runtimes, find_runtime_binary, probe_cli_version, DiscoveredRuntime,
};
use bosund::service;
use bosund::service_manager::{self, ServiceContext, SystemUnitDirectory};
use bosund::sign_out::{self, SignOut};
use bosund::store::{EventStore, QueueStore, UsageStore};
use bosund::takeover;
use bosund::terminal::TerminalPolicyMode;
use bosund::terminal_access;

const ENVIRONMENT_HELP: &str = "\
Environment:
  BOSUN_HOME            State directory (default ~/.bosun)
  BOSUN_SSH_HOST        SSH name or alias advertised by the daemon (default system hostname)
  BOSUN_ACCOUNT_URL     Account socket for new enrollment (alias: BOSUN_RELAY_URL, default: config.json \"relay\")
  BOSUN_LIVE_RELAY_URL  Live relay origin for enrolled devices (default: config.json \"liveRelay\")
  BOSUN_RELAY_TOKEN     Relay token (else read from $BOSUN_HOME/relay-token, mode 0600)
  BOSUN_SHARED_TOKEN_RELAY  Set to 1 for a shared-token development relay
  BOSUN_GH_EXECUTABLE   GitHub CLI used for pull requests (default gh on PATH)";

type CommandResult = Result<ExitCode, Box<dyn std::error::Error>>;

/// A mistake in the command line itself: exit status 2 and a pointer to the help.
#[derive(Debug)]
struct UsageError(String);

impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for UsageError {}

fn usage(message: impl Into<String>) -> Box<dyn std::error::Error> {
    Box::new(UsageError(message.into()))
}

#[derive(Parser, Debug)]
#[command(
    name = "bosund",
    disable_version_flag = true,
    about = "Bosun machine daemon",
    after_help = ENVIRONMENT_HELP
)]
struct Cli {
    /// Override Bosun home directory (defaults to $BOSUN_HOME or ~/.bosun).
    #[arg(long, global = true)]
    home: Option<PathBuf>,

    /// Print version and exit.
    #[arg(short = 'V', long = "version")]
    version: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Run the bosund daemon (local relay broker, SQLite WAL stores, always-sendable queue, idle supervisor, IPC).
    #[command(visible_alias = "run")]
    Daemon {
        /// Optional WebSocket relay URL (overrides config.json).
        #[arg(long)]
        relay: Option<String>,
        /// Enable same-account trusted-machine auto-accept for incoming subtasks.
        #[arg(long)]
        trusted_auto_accept: bool,
    },
    /// Connect this machine to your Bosun account.
    ///
    /// Shows a QR code by default.
    Login {
        /// Sign in with your email in this terminal.
        #[arg(long)]
        headless: bool,
        /// Read a pairing code or invitation from standard input.
        #[arg(long, conflicts_with = "headless")]
        code: bool,
        /// Read a one-time ticket from standard input, for a machine that the account server made.
        #[arg(long, hide = true, conflicts_with_all = ["headless", "code"])]
        ticket: bool,
        /// Name of this machine for the approval.
        #[arg(long)]
        name: Option<String>,
        /// Account server, such as wss://example.com.
        #[arg(long)]
        relay: Option<String>,
        /// Succeed when this machine is already connected.
        #[arg(long)]
        if_needed: bool,
    },
    /// Pair this machine with the command or code that a Bosun client shows.
    #[command(group = clap::ArgGroup::new("invitation"))]
    Join {
        /// Show six pairing words only.
        #[arg(long, group = "invitation")]
        words: bool,
        /// Sign in with a browser, then approve on a signed-in device.
        #[arg(long, group = "invitation")]
        sign_in: bool,
        /// Invitation locator. Other programs and the shell history can see it.
        #[arg(long, group = "invitation", value_name = "LOCATOR", allow_hyphen_values = true)]
        invite: Option<String>,
        /// Read the invitation from standard input, without echo on a terminal.
        #[arg(long, group = "invitation")]
        invite_stdin: bool,
        /// Read the invitation from a regular file of yours with mode 0600.
        #[arg(long, group = "invitation", value_name = "PATH")]
        invite_file: Option<PathBuf>,
        /// Account server, such as wss://example.com.
        #[arg(long)]
        relay: Option<String>,
        /// Succeed when this machine is already paired.
        #[arg(long)]
        if_needed: bool,
    },
    /// Show this machine's device ID, daemon status, channel/home, and V1 runtimes.
    Status {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Install, remove, or inspect the launchd / systemd user service.
    Service {
        #[command(subcommand)]
        action: ServiceCommand,
    },
    /// Register, list, or remove local project directories.
    Project {
        #[command(subcommand)]
        action: ProjectCommand,
    },
    /// Print the last N lines of the daemon log file.
    Logs {
        /// Number of trailing log lines to print.
        #[arg(short = 'n', long = "lines", default_value_t = 50)]
        lines: usize,
        /// Keep printing what the daemon writes.
        #[arg(short, long)]
        follow: bool,
    },
    /// Set who may open terminals in this machine's projects.
    Terminal {
        #[command(subcommand)]
        action: TerminalCommand,
    },
    /// Check the local stores, or copy them out after a crash.
    LocalState {
        #[command(subcommand)]
        action: LocalStateCommand,
    },
    /// Inspect this machine's cryptographic identity.
    Identity {
        #[command(subcommand)]
        action: IdentityCommand,
    },
    /// Sign this machine out of its account. Its conversations stay on it.
    SignOut {
        /// Also delete this machine's conversations, settings and keys. This cannot be undone.
        #[arg(long)]
        erase_conversations: bool,
        /// Do not ask before erasing.
        #[arg(long, requires = "erase_conversations")]
        yes: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Probe installed V1 runtimes (`claude`, `codex`, `agy`) in parallel.
    Probe {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Query runtime quota windows (runs official `agy usage --json` with circuit breaker & cooldown).
    Quota {
        /// Target runtime: `agy`, `claude`, `codex`, or `all`.
        #[arg(long, default_value = "agy")]
        runtime: String,
        /// Treat as a manual user refresh (subject to 180s cooldown gate).
        #[arg(long)]
        manual: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Manage cross-machine subtasks & per-thread message queues.
    Task {
        #[command(subcommand)]
        action: TaskCommand,
    },
    /// Publish, list or delete a thread's artifacts.
    Artifact {
        #[command(subcommand)]
        action: ArtifactCommand,
    },
    /// Print version string (`bosun <VERSION>`).
    Version {
        /// Print it as JSON, with the commit it was built from.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
enum ArtifactCommand {
    /// Publish or update an internal E2E artifact in a thread.
    Push {
        /// A file or folder of the thread, or `-` for standard input.
        source: String,
        #[arg(long)]
        title: Option<String>,
        /// html, markdown, text or site.
        #[arg(long = "type")]
        kind: Option<String>,
        /// Artifact to update.
        #[arg(long)]
        id: Option<String>,
        /// Defaults to $BOSUN_THREAD_ID.
        #[arg(long)]
        thread: Option<String>,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// List artifacts published in a thread.
    List {
        /// Include deleted artifacts.
        #[arg(long)]
        all: bool,
        /// Defaults to $BOSUN_THREAD_ID.
        #[arg(long)]
        thread: Option<String>,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Mark a thread artifact as deleted.
    Rm {
        id: String,
        /// Defaults to $BOSUN_THREAD_ID.
        #[arg(long)]
        thread: Option<String>,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
enum ServiceCommand {
    /// Install and start the user service (launchd on macOS, systemd on Linux).
    Install {
        /// Absolute path of the executable to run (defaults to this one).
        #[arg(long)]
        bin: Option<PathBuf>,
        /// Print the unit and the service-manager actions without changing anything.
        #[arg(long)]
        dry_run: bool,
        /// Linux: start at boot without a login.
        #[arg(long)]
        headless: bool,
        /// Target the isolated staging service.
        #[arg(long)]
        staging: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Stop and uninstall the user service.
    Uninstall {
        /// Print what would be removed without changing anything.
        #[arg(long)]
        dry_run: bool,
        /// Linux: remove a headless install.
        #[arg(long)]
        headless: bool,
        /// Target the isolated staging service.
        #[arg(long)]
        staging: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Show whether the user service is installed and running (exit status 3 when it is not).
    Status {
        /// Linux: look at a headless install.
        #[arg(long)]
        headless: bool,
        /// Target the isolated staging service.
        #[arg(long)]
        staging: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
enum ProjectCommand {
    /// Register a local project directory.
    Add {
        /// Directory path to register.
        path: PathBuf,
        /// Project ID to use (`prj_*`), instead of one made from the directory name.
        #[arg(long)]
        id: Option<String>,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// List registered projects.
    List {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Remove a registered project by ID.
    Remove {
        /// Project ID (`prj_*`) to remove.
        id: String,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
enum IdentityCommand {
    /// Print this machine's device ID, public keys, and active account.
    Show {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Pin the account and print a JoinRequest for a development relay.
    JoinRequest {
        /// Account ID (`acc_*`).
        #[arg(long)]
        account: String,
    },
}

#[derive(Subcommand, Debug)]
enum TerminalCommand {
    /// 按项目 ID、名称或目录为一个客户端启用终端
    Allow(TerminalTarget),
    /// 撤销一个客户端的项目终端权限
    Deny(TerminalTarget),
    /// 设置本机终端访问策略，或恢复使用账号设置
    Policy { mode: TerminalPolicyArg },
    /// 查看项目终端授权
    List {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(clap::Args, Debug)]
struct TerminalTarget {
    /// 项目 ID、名称或目录
    project: String,
    /// 客户端的设备 ID
    #[arg(long)]
    device: Option<String>,
    /// 此账号唯一的客户端
    #[arg(long, conflicts_with = "device")]
    this_client: bool,
}

#[derive(clap::ValueEnum, Clone, Copy, Debug)]
enum TerminalPolicyArg {
    Account,
    Disabled,
    Inherit,
}

#[derive(Subcommand, Debug)]
enum LocalStateCommand {
    /// Check every local store; works while the daemon runs.
    Show,
    /// Copy the stores of a stopped daemon into a new directory, with their journals applied.
    Recover {
        /// Directory to create.
        #[arg(long)]
        into: PathBuf,
    },
}

#[derive(Subcommand, Debug)]
enum TaskCommand {
    /// List active subtasks and tracked threads.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Spawn a new subtask targeting `claude`, `codex`, or `agy`.
    Spawn {
        #[arg(long)]
        runtime: String,
        #[arg(long)]
        prompt: String,
        #[arg(long)]
        target: Option<String>,
        #[arg(long, default_value = "auto", value_parser = ["read_only", "approval_required", "auto_edit", "auto", "full_access"])]
        mode: String,
        #[arg(long)]
        parent: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Enqueue (or steer) a message into a thread's durable always-sendable queue.
    Send {
        #[arg(long)]
        thread: String,
        #[arg(long)]
        text: String,
        #[arg(long)]
        steer: bool,
    },
    /// Show status for a specific subtask.
    Status {
        #[arg(long)]
        task: String,
        #[arg(long)]
        json: bool,
    },
    /// Report live structured phase, current activity, artifacts, or a blocking question.
    Report {
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        phase: String,
        #[arg(long)]
        now: Option<String>,
        #[arg(long)]
        question: Option<String>,
        #[arg(long = "option")]
        options: Vec<String>,
        #[arg(long)]
        artifact: Option<String>,
        #[arg(long)]
        summary: Option<String>,
    },
    /// Read or update the shared orchestration plan for a parent thread.
    Plan {
        #[command(subcommand)]
        action: TaskPlanCommand,
    },
    /// Answer a Helper's blocking question and automatically wake its thread.
    Answer {
        #[arg(long)]
        task: String,
        #[arg(long = "question-id")]
        question_id: String,
        #[arg(long)]
        text: String,
        #[arg(long)]
        by: Option<String>,
    },
    /// Send a peer message directly to a sibling task on this or another machine.
    PeerSend {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
    },
    /// Cancel a running or waiting subtask.
    Cancel {
        #[arg(long)]
        task: String,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Wait until a subtask finishes or becomes blocked with an open question.
    Wait {
        #[arg(long)]
        task: String,
        #[arg(long = "timeout-secs", default_value_t = 300)]
        timeout_secs: u64,
    },
}

#[derive(Subcommand, Debug)]
enum TaskPlanCommand {
    /// Get the current shared plan for a parent thread.
    Get {
        #[arg(long)]
        thread: Option<String>,
    },
    /// Create or update the shared plan for a parent thread.
    Set {
        #[arg(long)]
        thread: Option<String>,
        #[arg(long)]
        title: String,
        #[arg(long, default_value = "")]
        summary: String,
        #[arg(long)]
        markdown: Option<String>,
        #[arg(long = "step")]
        steps: Vec<String>,
        #[arg(long = "expected-revision")]
        expected_revision: Option<u64>,
        #[arg(long)]
        by: Option<String>,
    },
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = env::args().collect();

    // Fast-path internal & version entrypoints BEFORE clap and WITHOUT tracing initialization,
    // guaranteeing zero log leakage on stdout.
    if let Some(first) = raw_args.get(1).map(String::as_str) {
        match first {
            "version" | "--version" | "-V" if raw_args.len() == 2 => {
                println!("bosun {}", bosund::VERSION);
                return ExitCode::SUCCESS;
            }
            "__check-event-loop-watchdog" => {
                return run_event_loop_watchdog_check();
            }
            "local-app-takeover" => {
                return run_local_app_takeover_cli();
            }
            "staging-app-service" => {
                return run_staging_app_service_cli();
            }
            _ => {}
        }
    }

    let cli = Cli::parse();
    if cli.version {
        println!("bosun {}", bosund::VERSION);
        return ExitCode::SUCCESS;
    }

    let Some(command) = cli.command else {
        let _ = <Cli as clap::CommandFactory>::command().bin_name(command_name(&raw_args[0])).print_help();
        return ExitCode::from(2);
    };

    if let Commands::Version { json } = command {
        if json {
            println!("{}", json!({ "version": bosund::VERSION, "commit": bosund::BUILD_COMMIT }));
        } else {
            println!("bosun {}", bosund::VERSION);
        }
        return ExitCode::SUCCESS;
    }

    // Initialize tracing strictly to stderr. For interactive/JSON CLI subcommands, default to
    // `warn` unless RUST_LOG is explicitly configured so stdout stays pure and stderr stays clean.
    let default_level = if matches!(command, Commands::Daemon { .. }) {
        "info"
    } else {
        "warn"
    };
    init_stderr_tracing(default_level);

    // Before any other thread starts: the runtimes and tools this process launches inherit it.
    let inherited = env::var_os("PATH").unwrap_or_default();
    env::set_var(
        "PATH",
        if matches!(command, Commands::Daemon { .. }) {
            login_path::daemon_path(&inherited)
        } else {
            login_path::command_path(&inherited)
        },
    );

    let home = cli.home.clone();
    let paths = match resolve_paths(cli.home) {
        Ok(paths) => paths,
        Err(err) => {
            eprintln!("bosun: {err}");
            return ExitCode::FAILURE;
        }
    };
    let checked = match command {
        // These read no keys, or check the home themselves.
        Commands::Logs { .. } | Commands::Service { .. } | Commands::LocalState { .. } | Commands::SignOut { .. } => Ok(()),
        _ => check_home(&paths, matches!(command, Commands::Daemon { .. })),
    };
    if let Err(err) = checked {
        eprintln!("bosun: {err}");
        return ExitCode::FAILURE;
    }
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("failed to initialize async runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    let res: CommandResult = rt.block_on(async move {
        let done = |()| ExitCode::SUCCESS;
        if !matches!(command, Commands::Daemon { .. } | Commands::Service { .. } | Commands::SignOut { .. }) {
            sign_out::finish_pending(&paths)?;
        }
        match command {
            Commands::Daemon {
                relay,
                trusted_auto_accept,
            } => {
                tokio::spawn(leave_with_app(paths.clone()));
                run_daemon(
                    paths,
                    DaemonRunOptions {
                        relay_override: relay,
                        trusted_auto_accept,
                        ..Default::default()
                    },
                )
                .await
                .map(done)
            }
            Commands::Login { headless, code, ticket, name, relay, if_needed } => {
                let options = LoginOptions { headless, code_from_stdin: code, ticket, name };
                enroll::login(paths, options, relay, if_needed).await?;
                Ok(ExitCode::SUCCESS)
            }
            Commands::Join { words, sign_in, invite, invite_stdin, invite_file, relay, if_needed } => {
                let invitation = match (invite, invite_file) {
                    (Some(locator), _) => Invitation::Locator(locator),
                    (_, Some(path)) => Invitation::File(path),
                    _ if invite_stdin => Invitation::Stdin,
                    _ if words => Invitation::Words,
                    _ if sign_in => Invitation::SignIn,
                    _ => Invitation::Codes,
                };
                enroll::join(paths, invitation, relay, if_needed).await?;
                Ok(ExitCode::SUCCESS)
            }
            Commands::Status { json } => cmd_status(paths, json).await.map(done),
            Commands::Service { action } => cmd_service(paths, home, action),
            Commands::Project { action } => cmd_project(paths, action).map(done),
            Commands::Logs { lines, follow } => cmd_logs(paths, lines, follow),
            Commands::Terminal { action } => cmd_terminal(paths, action).map(done),
            Commands::LocalState { action } => cmd_local_state(paths, action),
            Commands::Identity { action } => cmd_identity(paths, action).map(done),
            Commands::SignOut { erase_conversations, yes, json } => {
                cmd_sign_out(paths, erase_conversations, yes, json).map(done)
            },
            Commands::Probe { json } => cmd_probe(paths, json).await.map(done),
            Commands::Quota {
                runtime,
                manual,
                json,
            } => cmd_quota(paths, &runtime, manual, json).await.map(done),
            Commands::Task { action } => cmd_task(paths, action).await.map(done),
            Commands::Artifact { action } => cmd_artifact(paths, action).await.map(done),
            Commands::Version { .. } => unreachable!("answered above"),
        }
    });

    match res {
        Ok(code) => code,
        Err(err) if err.is::<UsageError>() => {
            eprintln!("bosun: {err}\nRun 'bosun help' for usage.");
            ExitCode::from(2)
        }
        Err(err) => {
            eprintln!("bosun: {err}");
            ExitCode::FAILURE
        }
    }
}

fn init_stderr_tracing(default_filter: &str) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(default_filter));
    let _ = tracing_subscriber::fmt()
        .with_writer(io::stderr)
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

fn resolve_paths(home: Option<PathBuf>) -> io::Result<BosunPaths> {
    let paths = home.map_or_else(BosunPaths::from_env, BosunPaths::new);
    Ok(BosunPaths::new(std::path::absolute(&paths.home)?))
}

/// The installed program can be called `bosun` or `bosund`.
fn command_name(program: &str) -> String {
    Path::new(program).file_name().map_or_else(|| "bosun".into(), |name| name.to_string_lossy().into_owned())
}

fn tildify(path: &Path) -> String {
    match path.strip_prefix(user_home()) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => path.display().to_string(),
    }
}

fn is_staging_env() -> bool {
    env::var("BOSUN_STAGING_LOCAL").as_deref() == Ok("1")
}

// ---------------------------------------------------------------------------
// Fast-Path Internal Helpers (Pure Stdout, Zero Tracing)
// ---------------------------------------------------------------------------

fn run_event_loop_watchdog_check() -> ExitCode {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
    else {
        return ExitCode::FAILURE;
    };
    let ok = rt.block_on(async {
        let start = Instant::now();
        let handle = tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(10)).await;
        });
        let joined = tokio::time::timeout(Duration::from_millis(500), handle).await;
        matches!(joined, Ok(Ok(()))) && start.elapsed() < Duration::from_millis(500)
    });
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn read_all_stdin() -> Result<String, io::Error> {
    let mut buf = String::new();
    io::stdin().read_to_string(&mut buf)?;
    Ok(buf)
}

fn run_local_app_takeover_cli() -> ExitCode {
    let input = match read_all_stdin() {
        Ok(s) => s,
        Err(_) => {
            let reply = json!({
                "channel": "staging",
                "state": "failed",
                "reason": "build_mismatch",
                "otherDataDirs": []
            });
            let _ = writeln!(io::stdout(), "{reply}");
            return ExitCode::SUCCESS;
        }
    };
    let val = takeover::run_local_app_takeover(&input);
    match serde_json::to_string(&val) {
        Ok(line) => {
            let _ = writeln!(io::stdout(), "{line}");
            ExitCode::SUCCESS
        }
        Err(_) => ExitCode::FAILURE,
    }
}

fn run_staging_app_service_cli() -> ExitCode {
    let input = match read_all_stdin() {
        Ok(s) => s,
        Err(_) => {
            let _ = writeln!(io::stderr(), "invalid_request");
            return ExitCode::FAILURE;
        }
    };
    match takeover::run_staging_app_service(&input) {
        Ok(val) => match serde_json::to_string(&val) {
            Ok(line) => {
                let _ = writeln!(io::stdout(), "{line}");
                ExitCode::SUCCESS
            }
            Err(_) => {
                let _ = writeln!(io::stderr(), "unavailable");
                ExitCode::FAILURE
            }
        },
        Err(code) => {
            let _ = writeln!(io::stderr(), "{code}");
            ExitCode::FAILURE
        }
    }
}

// ---------------------------------------------------------------------------
// Operational Subcommands
// ---------------------------------------------------------------------------

fn read_active_account(paths: &BosunPaths) -> Option<String> {
    if let Ok(Some(cfg)) = read_config(paths) {
        if let Some(acc) = cfg.account_id {
            return Some(acc);
        }
    }
    let db_path = paths.home.join("local-relay.db");
    if !db_path.is_file() {
        return None;
    }
    let conn = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    conn.query_row(
        "SELECT v FROM local_relay_state WHERE k = 'account'",
        [],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

fn inspect_running_pid(paths: &BosunPaths) -> (bool, Option<u32>) {
    let Some(rec) = service::read_pid_record(&paths.pid_file) else {
        return (false, None);
    };
    if !service::is_process_alive(rec.pid) {
        return (false, None);
    }
    let matches_identity = service::current_process_identity(rec.pid)
        .is_some_and(|(exe, started)| exe == rec.exe && started == rec.started_at);
    if matches_identity {
        (true, Some(rec.pid))
    } else {
        (false, None)
    }
}

async fn cmd_status(paths: BosunPaths, as_json: bool) -> Result<(), Box<dyn std::error::Error>> {
    let staging = is_staging_env();
    let channel = if staging { "staging" } else { "production" };
    let cfg = read_config(&paths).ok().flatten();
    let device_id = if paths.identity.exists() || paths.legacy_machine_key.exists() {
        load_or_create_identity(&paths).ok().map(|id| id.device)
    } else {
        cfg.as_ref().map(|c| c.device.id.clone())
    };
    let account = read_active_account(&paths);
    let removed = account.is_some() && sign_out::is_removed_by_account(&paths);
    let (running, pid) = inspect_running_pid(&paths);
    let svc = service_context(paths.clone(), None, staging)
        .map(|ctx| service_manager::service_status(&service_manager::status_context(&ctx)))
        .ok();
    let store = event_log_stats(&paths);

    let usage = if paths.usage_db.exists() {
        UsageStore::open(&paths.usage_db).ok()
    } else {
        None
    };
    let runtimes = discover_active_runtimes(usage.as_ref()).await;
    let direct_enabled = bosund::prs::MachinePreferencesStore::open(&paths.home)
        .map(|s| s.direct_enabled())
        .unwrap_or(false);
    let direct_addrs = bosund::direct_lan::discover_direct_addresses().await;

    if as_json {
        let payload = json!({
            "version": bosund::VERSION,
            "channel": channel,
            "home": paths.home,
            "device": device_id,
            "account": account,
            "removedFromAccount": removed,
            "machineName": cfg.as_ref().map(|c| c.machine_name.as_str()),
            "daemon": {
                "running": running,
                "pid": pid,
            },
            "directLan": {
                "enabled": direct_enabled,
                "interfaces": direct_addrs.iter().map(|a| json!({
                    "name": a.name,
                    "address": a.address,
                    "tailscale": bosund::direct_lan::is_tailscale_ipv4(&a.address),
                })).collect::<Vec<_>>(),
            },
            "service": svc,
            "eventLog": store.as_ref().map(|(threads, records, mode)| json!({
                "threads": threads, "records": records, "journalMode": mode,
            })),
            "runtimes": runtimes,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
    } else {
        println!("bosun {} ({channel})", bosund::VERSION);
        println!("{:<10}{}", "home", tildify(&paths.home));
        println!("{:<10}{}", "machine", cfg.as_ref().map_or("-", |c| c.machine_name.as_str()));
        println!("{:<10}{}", "device", device_id.as_deref().unwrap_or("(uninitialized)"));
        println!("{:<10}{}", "account", match &account {
            Some(account) if removed => format!("(removed from {account}; run `bosun sign-out`, then `bosun login`)"),
            Some(account) => account.clone(),
            None => "(unpaired)".into(),
        });
        println!("{:<10}{}", "daemon", pid.map_or("not running".into(), |pid| format!("running (pid {pid})")));
        println!(
            "{:<10}{}",
            "service",
            svc.as_ref().map_or("unsupported on this platform".into(), service_manager::describe)
        );
        if let Some((threads, records, mode)) = store {
            println!("{:<10}{threads} threads, {records} records ({mode})", "store");
        }
        let ts_count = direct_addrs
            .iter()
            .filter(|a| bosund::direct_lan::is_tailscale_ipv4(&a.address))
            .count();
        println!(
            "{:<10}{}, {} interfaces ({ts_count} tailscale)",
            "direct",
            if direct_enabled { "enabled" } else { "disabled" },
            direct_addrs.len()
        );
        println!("\n{}", format_runtimes(&runtimes));
    }
    Ok(())
}

fn event_log_stats(paths: &BosunPaths) -> Option<(i64, i64, String)> {
    let db = rusqlite::Connection::open_with_flags(
        &paths.eventlog_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).ok();
    Some((
        count("SELECT COUNT(*) FROM threads")?,
        count("SELECT COUNT(*) FROM records")?,
        db.query_row("PRAGMA journal_mode", [], |row| row.get(0)).ok()?,
    ))
}

fn format_runtimes(runtimes: &[DiscoveredRuntime]) -> String {
    let mut out = format!("{:<18}{:<14}{:<30}PATH", "RUNTIME", "VERSION", "LOGIN");
    for r in runtimes {
        if !r.installed {
            out.push_str(&format!("\n{:<18}{:<14}{:<30}not installed", r.display_name, "-", "-"));
            continue;
        }
        let login = serde_json::to_value(r.summary.login).ok();
        let login = login.as_ref().and_then(|v| v.as_str()).unwrap_or("unknown").replace('_', " ");
        let path = r.binary_path.as_deref().map(tildify).unwrap_or_default();
        let version = r.summary.version.as_deref().unwrap_or("?");
        out.push_str(&format!("\n{:<18}{version:<14}{login:<30}{path}", r.display_name));
    }
    out
}

fn service_context(
    paths: BosunPaths,
    bin: Option<PathBuf>,
    staging: bool,
) -> Result<ServiceContext, Box<dyn std::error::Error>> {
    let platform = service_manager::service_platform()
        .ok_or_else(|| usage(format!("services are not supported on {}", env::consts::OS)))?;
    let bin = match bin {
        Some(bin) => bin,
        None => env::current_exe()?.canonicalize()?,
    };
    Ok(ServiceContext {
        platform,
        paths,
        user_home: user_home(),
        env: env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect(),
        program: vec![bin.to_string_lossy().into_owned(), "daemon".to_owned()],
        uid: service::current_uid(),
        staging,
        headless: false,
        system_units: None,
        run: std::sync::Arc::new(service_manager::run_argv),
    })
}

/// Ends this daemon and its service once the person has deleted the app that they came with.
async fn leave_with_app(paths: BosunPaths) {
    let Ok(ctx) = service_context(paths, None, is_staging_env()) else { return };
    bosund::app_removed::wait(Path::new(&ctx.program[0])).await;
    tracing::info!("the app was deleted, so its background service ends");
    if let Err(err) = service_manager::remove_own_service(&ctx) {
        tracing::warn!("the background service was not removed: {err}");
    }
    let _ = service::signal_process(std::process::id(), libc::SIGTERM);
}

fn cmd_service(paths: BosunPaths, home: Option<PathBuf>, action: ServiceCommand) -> CommandResult {
    // `--staging` has its own state directory, whatever this shell's BOSUN_HOME names.
    let select = |staging: bool, headless: bool, bin: Option<PathBuf>| {
        if headless && !cfg!(target_os = "linux") {
            return Err(usage("--headless is supported only on Linux"));
        }
        let paths = if staging && home.is_none() {
            BosunPaths::new(user_home().join(".bosun-staging"))
        } else {
            paths.clone()
        };
        let ctx = service_context(paths, bin, staging || is_staging_env())?;
        Ok((ctx, headless || (staging && cfg!(target_os = "linux"))))
    };
    let scoped = |ctx: ServiceContext, headless: bool, install: bool| {
        if headless {
            service_manager::headless_context(&ctx, install, SystemUnitDirectory::default())
        } else {
            Ok(ctx)
        }
    };
    match action {
        ServiceCommand::Install { bin, dry_run, headless, staging, json } => {
            if bin.as_ref().is_some_and(|bin| !bin.is_absolute()) {
                return Err(usage("--bin must be an absolute path"));
            }
            let (requested, headless) = select(staging, headless, bin)?;
            if dry_run {
                print!("{}", service_manager::install_dry_run(&scoped(requested, headless, false)?)?);
                return Ok(ExitCode::SUCCESS);
            }
            if requested.uid == 0 {
                return Err(usage("install the service as the intended non-root user"));
            }
            let bin = PathBuf::from(&requested.program[0]);
            if !bin.is_file() {
                return Err(usage("the service executable must be an existing file"));
            }
            if !service::is_executable_file(&bin) {
                return Err(format!("{}: permission denied", bin.display()).into());
            }
            let ctx = scoped(requested, headless, true)?;
            let unit_file = service_manager::install_service(&ctx)?;
            let status = service_manager::service_status(&ctx);
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "installed": true,
                        "staging": ctx.staging,
                        "bin": bin,
                        "unitFile": unit_file,
                        "status": status,
                    }))?
                );
                return Ok(ExitCode::SUCCESS);
            }
            println!("installed {}\n{}", unit_file.display(), service_manager::describe(&status));
            if headless {
                match &ctx.system_units {
                    Some(_) => println!(
                        "Starts at boot as uid {}. Logs: journalctl -u {}",
                        ctx.uid,
                        unit_file.file_name().unwrap_or_default().to_string_lossy()
                    ),
                    None => println!("Starts at boot without a login (systemd lingering enabled)."),
                }
            }
        }
        ServiceCommand::Uninstall { dry_run, headless, staging, json } => {
            let (requested, headless) = select(staging, headless, None)?;
            let ctx = scoped(requested, headless, false)?;
            if dry_run {
                print!("{}", service_manager::uninstall_dry_run(&ctx));
                return Ok(ExitCode::SUCCESS);
            }
            if ctx.uid == 0 {
                return Err(usage("uninstall the per-user service without sudo"));
            }
            let (unit_file, removed) = service_manager::uninstall_service(&ctx)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "uninstalled": removed,
                        "staging": ctx.staging,
                        "unitFile": unit_file,
                    }))?
                );
            } else if removed {
                println!("removed {}", unit_file.display());
            } else {
                println!("not installed ({})", unit_file.display());
            }
        }
        ServiceCommand::Status { headless, staging, json } => {
            let (requested, headless) = select(staging, headless, None)?;
            let ctx = if headless {
                scoped(requested, true, false)?
            } else {
                service_manager::status_context(&requested)
            };
            let status = service_manager::service_status(&ctx);
            if json {
                println!("{}", serde_json::to_string_pretty(&status)?);
            } else {
                println!("{}", service_manager::describe(&status));
            }
            if !status.running {
                return Ok(ExitCode::from(3));
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn cmd_terminal(paths: BosunPaths, action: TerminalCommand) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        TerminalCommand::Policy { mode } => {
            let _operator = lock_enrollment(&paths)?;
            let (name, mode) = match mode {
                TerminalPolicyArg::Account => ("account", Some(TerminalPolicyMode::Account)),
                TerminalPolicyArg::Disabled => ("disabled", Some(TerminalPolicyMode::Disabled)),
                TerminalPolicyArg::Inherit => ("inherit", None),
            };
            terminal_access::set_policy(&paths, mode)?;
            println!("终端策略：{name}");
        }
        TerminalCommand::List { json } => {
            let grants = terminal_access::list(&paths)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&grants)?);
            } else if grants.is_empty() {
                println!("尚未授权任何项目终端");
            } else {
                for grant in grants {
                    println!("{}\t{}", grant.project, grant.device);
                }
            }
        }
        TerminalCommand::Allow(target) => change_terminal(paths, target, true)?,
        TerminalCommand::Deny(target) => change_terminal(paths, target, false)?,
    }
    Ok(())
}

fn change_terminal(
    paths: BosunPaths,
    target: TerminalTarget,
    allow: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if target.device.as_deref().is_some_and(|device| !service::is_device_id(device)) {
        return Err(usage("请选择一个有效的 --device ID 或使用 --this-client"));
    }
    let _operator = lock_enrollment(&paths)?;
    let account = read_active_account(&paths);
    let grant = terminal_access::change(
        &paths,
        &user_home(),
        account.as_deref(),
        allow,
        &target.project,
        target.device.as_deref(),
    )?;
    println!("{} {} {}", if allow { "已授权" } else { "已撤销" }, grant.project, grant.device);
    Ok(())
}

fn lock_enrollment(paths: &BosunPaths) -> Result<service::FileLockGuard, Box<dyn std::error::Error>> {
    paths.ensure_dirs()?;
    Ok(sign_out::lock_operator(paths)?)
}

fn cmd_local_state(paths: BosunPaths, action: LocalStateCommand) -> CommandResult {
    let checks = match action {
        LocalStateCommand::Show => {
            let checks = local_state::check(&paths);
            if checks.is_empty() {
                println!("{}: no local state", paths.home.display());
            }
            checks
        }
        LocalStateCommand::Recover { into } => {
            if !paths.home.exists() {
                return Err("no local state to recover".into());
            }
            let _operator = lock_enrollment(&paths)?;
            let Some(_daemon) = service::try_private_file_lock(&paths.home.join(".daemon.lock"))? else {
                return Err("stop the daemon before repairing or recovering its local state".into());
            };
            local_state::recover(&paths, &into)?
        }
    };
    let mut code = ExitCode::SUCCESS;
    for check in checks {
        match check.damage {
            None => println!("{}: ok", check.file.display()),
            Some(damage) => {
                println!("{}: damaged ({damage})", check.file.display());
                code = ExitCode::FAILURE;
            }
        }
    }
    Ok(code)
}

fn cmd_project(paths: BosunPaths, action: ProjectCommand) -> Result<(), Box<dyn std::error::Error>> {
    let registry = ProjectRegistry::load(&paths.home);
    match action {
        ProjectCommand::Add { path, id, json } => {
            let path = std::path::absolute(&path)?;
            let real = validate_project_path(&path, &user_home(), &paths.home)
                .map_err(|code| format!("{}: {}", path.display(), project_path_error(code)))?;
            let (entry, duplicate) = registry.add_path_as(&real, Some("cli"), id.as_deref())?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "project": entry,
                        "duplicate": duplicate,
                    }))?
                );
            } else {
                println!("registered {}", entry.id);
            }
        }
        ProjectCommand::List { json } => {
            let entries = registry.list();
            if json {
                println!("{}", serde_json::to_string_pretty(&entries)?);
            } else if entries.is_empty() {
                println!("no registered projects");
            } else {
                for p in entries {
                    println!("{:<23} {}", p.id, tildify(Path::new(&p.path)));
                }
            }
        }
        ProjectCommand::Remove { id, json } => {
            let removed = registry.remove(&id)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "id": id,
                        "removed": removed,
                    }))?
                );
            } else if removed {
                println!("removed project: {id}");
            } else {
                println!("project not found: {id}");
            }
        }
    }
    Ok(())
}

fn project_path_error(code: &str) -> &str {
    match code {
        "not_found" => "path does not exist",
        "not_directory" => "path is not a directory",
        "not_readable" => "directory is not readable",
        "too_broad" => "the filesystem root, home directory, and its ancestors cannot be projects",
        "inside_bosun_home" => "a project cannot overlap Bosun's state directory",
        other => other,
    }
}

/// The last `limit` lines of the last megabyte, and the size of the file they were read from.
fn tail_lines(file: &mut File, limit: usize) -> io::Result<(String, u64)> {
    let size = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(size.saturating_sub(1024 * 1024)))?;
    let mut bytes = Vec::new();
    file.take(1024 * 1024).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let last = &lines[lines.len().saturating_sub(limit)..];
    Ok((last.iter().map(|line| format!("{line}\n")).collect(), size))
}

fn cmd_logs(paths: BosunPaths, lines: usize, follow: bool) -> CommandResult {
    let Ok(mut file) = File::open(&paths.daemon_log) else {
        eprintln!("no daemon log yet ({})", tildify(&paths.daemon_log));
        return Ok(if follow { ExitCode::FAILURE } else { ExitCode::SUCCESS });
    };
    // `bosun logs | head` ends quietly.
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
    let (text, mut offset) = tail_lines(&mut file, lines)?;
    let mut out = io::stdout();
    out.write_all(text.as_bytes())?;
    while follow {
        out.flush()?;
        std::thread::sleep(Duration::from_millis(500));
        // Reopened each time, so a replaced file is followed too.
        let Ok(mut file) = File::open(&paths.daemon_log) else {
            break;
        };
        let size = file.metadata()?.len();
        if size < offset {
            offset = 0;
        }
        if size > offset {
            file.seek(SeekFrom::Start(offset))?;
            offset += io::copy(&mut file.take(size - offset), &mut out)?;
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn cmd_identity(
    paths: BosunPaths,
    action: IdentityCommand,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        IdentityCommand::Show { json } => {
            let identity = load_or_create_identity(&paths)?;
            let account = read_active_account(&paths);
            let key_file =
                if paths.identity.exists() { &paths.identity } else { &paths.legacy_machine_key };
            let sign_pub = b64u(&identity.sign_public);
            let box_pub = b64u(&identity.box_public);
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "device": identity.device,
                        "role": identity.role,
                        "sign": sign_pub,
                        "box": box_pub,
                        "account": account,
                        "keyFile": tildify(&key_file),
                    }))?
                );
            } else {
                println!("{:<10}{}", "device", identity.device);
                println!("{:<10}{sign_pub}", "sign");
                println!("{:<10}{box_pub}", "box");
                println!("{:<10}{}", "account", account.as_deref().unwrap_or("-"));
                println!("{:<10}{}", "keyFile", tildify(&key_file));
            }
        }
        IdentityCommand::JoinRequest { account } => {
            if !service::is_account_id(&account) {
                return Err(usage("not an account id"));
            }
            let _operator = lock_enrollment(&paths)?;
            let identity = load_or_create_identity(&paths)?;
            match read_active_account(&paths) {
                Some(current) if current != account => {
                    return Err(usage(format!("this machine is already pinned to {current}")));
                }
                Some(_) => {}
                None => {
                    let mut config = load_or_create_config(&paths, &identity)?;
                    config.account_id = Some(account.clone());
                    save_config(&paths, &config)?;
                }
            }
            println!("{}", serde_json::to_string(&join_request(&identity, &account))?);
        }
    }
    Ok(())
}

fn confirm_erasing(paths: &BosunPaths) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, IsTerminal, Write};
    if !std::io::stdin().is_terminal() {
        return Err(usage("erasing the conversations needs a confirmation: add --yes"));
    }
    println!("This deletes the conversations and settings in {} for good.", paths.home.display());
    println!("Conversations that never reached an account cannot be brought back.");
    print!("Type \"erase\" to go on: ");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer)?;
    if answer.trim() == "erase" { Ok(()) } else { Err("nothing was changed".into()) }
}

fn cmd_sign_out(paths: BosunPaths, erase: bool, yes: bool, as_json: bool) -> Result<(), Box<dyn std::error::Error>> {
    if erase && !yes {
        confirm_erasing(&paths)?;
    }
    let mode = if erase { SignOut::Erase } else { SignOut::Keep };
    let done = sign_out::sign_out(&paths, mode)?;
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "signedOut": true,
                "home": paths.home,
                "erased": erase && done,
            }))?
        );
        return Ok(());
    }
    match (mode, done) {
        (SignOut::Erase, _) => println!("Signed out. The conversations of this machine were erased."),
        (SignOut::Keep, true) => println!(
            "Signed out. The conversations of this machine are still in {} and open in Bosun without an account.",
            paths.home.display()
        ),
        (SignOut::Keep, false) => println!("This machine is not signed in to an account."),
    }
    Ok(())
}

async fn cmd_probe(paths: BosunPaths, as_json: bool) -> Result<(), Box<dyn std::error::Error>> {
    let usage = if paths.usage_db.exists() {
        UsageStore::open(&paths.usage_db).ok()
    } else {
        None
    };
    let found = discover_active_runtimes(usage.as_ref()).await;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&found)?);
    } else {
        for r in &found {
            let status = if r.installed { "installed" } else { "missing" };
            let ver = r.summary.version.as_deref().unwrap_or("-");
            println!(
                "{:<8} {:<12} {:<10} version={:<10} login={:?}",
                r.id.as_str(),
                r.display_name,
                status,
                ver,
                r.summary.login
            );
        }
    }
    Ok(())
}

async fn cmd_quota(
    paths: BosunPaths,
    runtime_arg: &str,
    manual: bool,
    as_json: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    paths.ensure_dirs()?;
    let usage = UsageStore::open(&paths.usage_db)?;
    let target = runtime_arg.trim().to_ascii_lowercase();

    if target == "agy" || target == "all" {
        let home = user_home();
        let outcome = if let Some(bin) = find_runtime_binary(RuntimeId::Agy, &home) {
            let ver = probe_cli_version(RuntimeId::Agy, &bin)
                .await
                .unwrap_or_else(|| "0.0.0".to_owned());
            fetch_agy_quota(&bin, &ver, &usage, manual, None).await
        } else {
            let cached = usage
                .load_quota(RuntimeId::Agy)?
                .map(|c| c.quota_groups)
                .unwrap_or_default();
            AgyQuotaOutcome::ErrorRetainedCache {
                reason: bosund::quota::QuotaErrorReason::Failed,
                error: "agy binary not installed".into(),
                cached_groups: cached,
            }
        };

        if as_json {
            println!("{}", serde_json::to_string_pretty(&outcome)?);
        } else {
            match outcome {
                AgyQuotaOutcome::Fresh { quota_groups, .. } => {
                    for g in &quota_groups {
                        println!("[{}]", g.label.as_deref().unwrap_or(&g.key));
                        for w in &g.windows {
                            let pct = w
                                .remaining
                                .map(|r| format!("{:.0}%", r * 100.0))
                                .unwrap_or_else(|| "-".into());
                            let tag = if w.not_started == Some(true) {
                                " (not started)"
                            } else {
                                ""
                            };
                            println!("  {:?}: {} remaining{}", w.window, pct, tag);
                        }
                    }
                }
                AgyQuotaOutcome::Cooldown {
                    retry_after_secs,
                    cached_groups,
                } => {
                    println!(
                        "agy quota cooldown: retry in {retry_after_secs}s (cached groups: {})",
                        cached_groups.len()
                    );
                }
                AgyQuotaOutcome::CircuitBreakerTripped { agy_version, .. }
                | AgyQuotaOutcome::Turned { agy_version, .. } => {
                    println!(
                        "agy quota circuit breaker tripped for version {agy_version} (zero-turn guard)"
                    );
                }
                AgyQuotaOutcome::ErrorRetainedCache {
                    error,
                    cached_groups,
                    ..
                } => {
                    println!(
                        "agy quota error: {error} (retained cached groups: {})",
                        cached_groups.len()
                    );
                }
            }
        }
    } else {
        let rt: RuntimeId = target.parse()?;
        let cached = usage.load_quota(rt)?;
        if as_json {
            println!("{}", serde_json::to_string_pretty(&cached)?);
        } else {
            println!("{rt}: cached={}", cached.is_some());
        }
    }
    Ok(())
}

async fn cmd_artifact(paths: BosunPaths, action: ArtifactCommand) -> Result<(), Box<dyn std::error::Error>> {
    let thread_or_env = |thread: Option<String>| {
        thread
            .or_else(|| env::var("BOSUN_THREAD_ID").ok())
            .filter(|thread| !thread.is_empty())
            .ok_or("invalid: BOSUN_THREAD_ID or --thread is required.")
    };
    let call = |request: LocalIpcRequest| async move {
        let reply = send_local_ipc(&paths.local_socket, &request)
            .await
            .map_err(|err| format!("cannot reach bosund ({err}). Is it running?"))?;
        if !reply.ok {
            return Err(reply.error.unwrap_or_else(|| "Artifact operation failed.".into()));
        }
        Ok(reply.data.unwrap_or_default())
    };
    match action {
        ArtifactCommand::Push { source, title, kind, id, thread, json } => {
            let kind = match kind {
                None => None,
                Some(kind) => Some(
                    serde_json::from_value(kind.into())
                        .map_err(|_| usage("--type must be one of html, markdown, text, site"))?,
                ),
            };
            if id.as_deref().is_some_and(|id| !bosund::thread_ops::is_artifact_id(id)) {
                return Err(usage("--id must be a valid artifact id (art_...)"));
            }
            let mut artifact = PublishRequest { title, kind, id, ..Default::default() };
            if source == "-" {
                let limit = bosund::thread_ops::MAX_ARTIFACT_FILE_BYTES;
                let mut content = String::new();
                io::stdin().lock().take(limit + 1).read_to_string(&mut content)?;
                if content.len() as u64 > limit {
                    return Err(format!("too_large: stdin exceeds the {limit} byte single-file artifact limit.").into());
                }
                artifact.content = Some(content);
            } else {
                let path = env::current_dir()?.join(source);
                artifact.path = Some(path.into_os_string().into_string().map_err(|_| "invalid: Artifact path is invalid.")?);
            }
            let thread_id = thread_or_env(thread)?;
            let published = call(LocalIpcRequest::ArtifactPush { thread_id, artifact }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&published)?);
            } else {
                println!("{}", published["artifact"].as_str().unwrap_or_default());
            }
        }
        ArtifactCommand::List { all, thread, json } => {
            let thread_id = thread_or_env(thread)?;
            let artifacts = call(LocalIpcRequest::ArtifactList { thread_id, include_deleted: all }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&artifacts)?);
                return Ok(());
            }
            let artifacts = artifacts.as_array().cloned().unwrap_or_default();
            if artifacts.is_empty() {
                println!("No artifacts.");
            }
            for artifact in artifacts {
                let text = |key: &str| artifact[key].as_str().unwrap_or_default().to_owned();
                println!(
                    "{}\tv{}\t{}\t{}\t{}\t{}",
                    text("artifact"),
                    artifact["version"],
                    text("kind"),
                    text("state"),
                    artifact["bytes"].as_u64().map_or("-".to_owned(), |bytes| format!("{bytes}B")),
                    text("title"),
                );
            }
        }
        ArtifactCommand::Rm { id, thread, json } => {
            if !bosund::thread_ops::is_artifact_id(&id) {
                return Err(usage("usage: bosun artifact rm <art_id> [--thread ID] [--json]"));
            }
            let thread_id = thread_or_env(thread)?;
            let deleted = call(LocalIpcRequest::ArtifactRemove { thread_id, id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&deleted)?);
            } else {
                println!("{} deleted", deleted["artifact"].as_str().unwrap_or_default());
            }
        }
    }
    Ok(())
}

async fn cmd_task(
    paths: BosunPaths,
    action: TaskCommand,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        TaskCommand::List { json: as_json } => {
            if paths.local_socket.exists() {
                let resp = send_local_ipc(&paths.local_socket, &LocalIpcRequest::TaskList).await?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                return Ok(());
            }
            paths.ensure_dirs()?;
            let events = EventStore::open(&paths.eventlog_db)?;
            let threads = events.list_threads()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&threads)?);
            } else {
                println!("threads ({}):", threads.len());
                for t in threads {
                    println!(
                        "  {} [{}] session={:?}",
                        t.thread_id, t.runtime, t.native_session_id
                    );
                }
            }
        }
        TaskCommand::Spawn {
            runtime,
            prompt,
            target,
            mode,
            parent,
            model,
            effort,
        } => {
            let _: RuntimeId = runtime.parse()?; // Validate V1 runtime immediately
            let req = LocalIpcRequest::TaskSpawn {
                runtime,
                prompt,
                target,
                mode: Some(mode),
                parent_thread: parent,
                model,
                effort,
            };
            let resp = send_local_ipc(&paths.local_socket, &req).await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                if resp.error.as_deref() == Some("policy_rejected") {
                    eprintln!("The task permissions of this machine do not allow this task. Try another --mode, or change them in Bosun under the machine's permissions.");
                }
                std::process::exit(1);
            }
        }
        TaskCommand::Send {
            thread,
            text,
            steer,
        } => {
            if paths.local_socket.exists() {
                let resp = send_local_ipc(
                    &paths.local_socket,
                    &LocalIpcRequest::TaskSend {
                        thread_id: thread,
                        text,
                        steer,
                    },
                )
                .await?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                return Ok(());
            }
            // Offline durable queue fallback: message is persisted in queue.sqlite and
            // automatically drains when `bosund daemon` starts.
            paths.ensure_dirs()?;
            let q = QueueStore::open(&paths.queue_db)?;
            let payload = serde_json::to_string(&json!({ "text": text }))?;
            let ack = if steer {
                q.enqueue_at_head(&thread, &payload, QueueVia::User, None)?
            } else {
                q.enqueue(&thread, &payload, QueueVia::User)?
            };
            println!("{}", serde_json::to_string_pretty(&ack)?);
        }
        TaskCommand::Status { task, json: _ } => {
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskStatus { task_id: task },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        TaskCommand::Report {
            task,
            phase,
            now,
            question,
            options,
            artifact,
            summary,
        } => {
            let task_id = task
                .or_else(|| env::var("BOSUN_TASK_ID").ok())
                .filter(|s| !s.trim().is_empty())
                .ok_or("missing --task (or BOSUN_TASK_ID)")?;
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskReport {
                    task_id,
                    phase,
                    now,
                    question,
                    options,
                    artifact,
                    summary,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "task report failed".to_owned())
                    .into());
            }
        }
        TaskCommand::Plan { action } => match action {
            TaskPlanCommand::Get { thread } => {
                let thread_id = thread
                    .or_else(|| env::var("BOSUN_PARENT_THREAD_ID").ok())
                    .or_else(|| env::var("BOSUN_THREAD_ID").ok())
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("missing --thread (or BOSUN_PARENT_THREAD_ID / BOSUN_THREAD_ID)")?;
                let resp = send_local_ipc(
                    &paths.local_socket,
                    &LocalIpcRequest::TaskPlanGet { thread_id },
                )
                .await?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                if !resp.ok {
                    return Err(resp
                        .error
                        .unwrap_or_else(|| "task plan get failed".to_owned())
                        .into());
                }
            }
            TaskPlanCommand::Set {
                thread,
                title,
                summary,
                markdown,
                steps,
                expected_revision,
                by,
            } => {
                let thread_id = thread
                    .or_else(|| env::var("BOSUN_PARENT_THREAD_ID").ok())
                    .or_else(|| env::var("BOSUN_THREAD_ID").ok())
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("missing --thread (or BOSUN_PARENT_THREAD_ID / BOSUN_THREAD_ID)")?;
                let resp = send_local_ipc(
                    &paths.local_socket,
                    &LocalIpcRequest::TaskPlanSet {
                        thread_id,
                        title,
                        summary,
                        markdown,
                        steps,
                        expected_revision,
                        updated_by: by,
                    },
                )
                .await?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                if !resp.ok {
                    return Err(resp
                        .error
                        .unwrap_or_else(|| "task plan set failed".to_owned())
                        .into());
                }
            }
        },
        TaskCommand::Answer {
            task,
            question_id,
            text,
            by,
        } => {
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskQuestionAnswer {
                    task_id: task,
                    question_id,
                    text,
                    answered_by: by,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "task answer failed".to_owned())
                    .into());
            }
        }
        TaskCommand::PeerSend { from, to, text } => {
            let from_task = from
                .or_else(|| env::var("BOSUN_TASK_ID").ok())
                .filter(|s| !s.trim().is_empty())
                .ok_or("missing --from (or BOSUN_TASK_ID)")?;
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskPeerSend {
                    from_task,
                    to_task: to,
                    text,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "task peer-send failed".to_owned())
                    .into());
            }
        }
        TaskCommand::Cancel { task, reason } => {
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskCancel {
                    task_id: task,
                    reason,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "task cancel failed".to_owned())
                    .into());
            }
        }
        TaskCommand::Wait { task, timeout_secs } => {
            let resp = send_local_ipc(
                &paths.local_socket,
                &LocalIpcRequest::TaskWait {
                    task_id: task,
                    timeout_ms: Some(timeout_secs.saturating_mul(1000)),
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "task wait failed".to_owned())
                    .into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn watchdog_check_succeeds_promptly() {
        assert_eq!(run_event_loop_watchdog_check(), ExitCode::SUCCESS);
    }

    #[test]
    fn tail_lines_returns_last_n_lines() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("bosund.log");
        fs::write(&path, "line1\nline2\nline3\nline4\nline5\n").unwrap();
        let mut file = File::open(&path).unwrap();
        assert_eq!(tail_lines(&mut file, 2).unwrap(), ("line4\nline5\n".to_owned(), 30));
        assert_eq!(tail_lines(&mut file, 10).unwrap().0.lines().count(), 5);
        assert_eq!(tail_lines(&mut file, 0).unwrap().0, "");
    }

    #[test]
    fn cli_parses_daemon_and_run_alias_and_core_subcommands() {
        let c1 = Cli::try_parse_from(["bosund", "daemon", "--trusted-auto-accept"]).unwrap();
        assert!(matches!(
            c1.command,
            Some(Commands::Daemon {
                trusted_auto_accept: true,
                ..
            })
        ));
        let c2 = Cli::try_parse_from(["bosund", "run"]).unwrap();
        assert!(matches!(c2.command, Some(Commands::Daemon { .. })));

        let c3 = Cli::try_parse_from(["bosund", "service", "status", "--staging", "--json"]).unwrap();
        assert!(matches!(
            c3.command,
            Some(Commands::Service {
                action: ServiceCommand::Status {
                    staging: true,
                    json: true,
                    headless: false,
                }
            })
        ));

        let c4 = Cli::try_parse_from(["bosund", "project", "list", "--json"]).unwrap();
        assert!(matches!(
            c4.command,
            Some(Commands::Project {
                action: ProjectCommand::List { json: true }
            })
        ));

        let c5 = Cli::try_parse_from(["bosund", "identity", "show", "--json"]).unwrap();
        assert!(matches!(
            c5.command,
            Some(Commands::Identity {
                action: IdentityCommand::Show { json: true }
            })
        ));

        let c6 = Cli::try_parse_from(["bosund", "logs", "-n", "25"]).unwrap();
        assert!(matches!(c6.command, Some(Commands::Logs { lines: 25, follow: false })));

        let c7 = Cli::try_parse_from(["bosund", "sign-out"]).unwrap();
        assert!(matches!(c7.command, Some(Commands::SignOut { .. })));

        let c8 = Cli::try_parse_from([
            "bosund",
            "task",
            "report",
            "--task",
            "tsk_1",
            "--phase",
            "building",
            "--now",
            "wiring engine",
            "--artifact",
            "src/engine.rs",
        ])
        .unwrap();
        assert!(matches!(
            c8.command,
            Some(Commands::Task {
                action: TaskCommand::Report { .. }
            })
        ));

        let c9 = Cli::try_parse_from([
            "bosund",
            "task",
            "plan",
            "set",
            "--thread",
            "thr_1",
            "--title",
            "Ship parity",
            "--summary",
            "Wire all modules",
            "--step",
            "Wire engine",
        ])
        .unwrap();
        assert!(matches!(
            c9.command,
            Some(Commands::Task {
                action: TaskCommand::Plan {
                    action: TaskPlanCommand::Set { .. }
                }
            })
        ));

        let c10 = Cli::try_parse_from([
            "bosund",
            "task",
            "answer",
            "--task",
            "tsk_1",
            "--question-id",
            "q_1",
            "--text",
            "Use option A",
        ])
        .unwrap();
        assert!(matches!(
            c10.command,
            Some(Commands::Task {
                action: TaskCommand::Answer { .. }
            })
        ));

        let c11 = Cli::try_parse_from([
            "bosund",
            "task",
            "peer-send",
            "--from",
            "tsk_1",
            "--to",
            "tsk_2",
            "--text",
            "API ready",
        ])
        .unwrap();
        assert!(matches!(
            c11.command,
            Some(Commands::Task {
                action: TaskCommand::PeerSend { .. }
            })
        ));
    }

    #[test]
    fn only_a_confirmed_erase_removes_local_state() {
        let dir = tempdir().unwrap();
        let paths = BosunPaths::new(dir.path().join(".bosun"));
        paths.ensure_dirs().unwrap();
        let id = load_or_create_identity(&paths).unwrap();
        let mut cfg = bosund::config::load_or_create_config(&paths, &id).unwrap();
        cfg.account_id = Some("acc_3uxtsdietc2wdvs2p3s27sleh3".into());
        cfg.relay = Some("wss://staging.example.test/ws".into());
        save_config(&paths, &cfg).unwrap();

        fs::write(paths.home.join("local-relay.db"), b"fake").unwrap();
        fs::write(paths.home.join("relay-token"), b"tok").unwrap();
        fs::create_dir_all(paths.home.join("blobs")).unwrap();

        cmd_sign_out(paths.clone(), false, false, true).unwrap();
        assert!(paths.home.join("blobs").exists());
        assert!(!paths.home.join("relay-token").exists());
        assert!(read_config(&paths).unwrap().unwrap().relay.is_none());

        // Erasing never happens without a confirmation. A test has no terminal.
        assert!(cmd_sign_out(paths.clone(), true, false, true).is_err());
        assert!(paths.home.join("blobs").exists());
        cmd_sign_out(paths.clone(), true, true, true).unwrap();
        assert!(!paths.home.join("local-relay.db").exists());
        assert!(!paths.home.join("relay-token").exists());
        assert!(!paths.home.join("blobs").exists());
        let reloaded = read_config(&paths).unwrap().unwrap();
        assert!(reloaded.account_id.is_none());
        assert!(reloaded.relay.is_none());
    }
}
