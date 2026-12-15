//! `bosund` CLI entrypoint: full drop-in native daemon and operational CLI surface.
//!
//! Helper commands (`version`, `__check-event-loop-watchdog`, `local-app-takeover`,
//! `staging-app-service`) bypass tracing initialization so stdout remains 100% pure.
//! All tracing logs write strictly to `stderr`.

use clap::{Parser, Subcommand};
use serde_json::json;
use std::collections::VecDeque;
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use bosund::config::{
    load_or_create_identity, read_config, save_config, user_home, BosunPaths,
};
use bosund::crypto::b64u;
use bosund::engine::{run_daemon, DaemonRunOptions};
use bosund::projects::ProjectRegistry;
use bosund::protocol::{QueueVia, RuntimeId};
use bosund::relay::{send_local_ipc, LocalIpcRequest};
use bosund::runtimes::agy::{fetch_agy_quota, AgyQuotaOutcome};
use bosund::runtimes::discovery::{
    discover_active_runtimes, find_runtime_binary, probe_cli_version,
};
use bosund::service;
use bosund::store::{EventStore, QueueStore, UsageStore};
use bosund::takeover;

#[derive(Parser, Debug)]
#[command(
    name = "bosund",
    disable_version_flag = true,
    about = "Bosun native daemon (V1: claude, codex, agy)"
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
    },
    /// Inspect this machine's cryptographic identity.
    Identity {
        #[command(subcommand)]
        action: IdentityCommand,
    },
    /// Sign out this daemon and cleanly remove local enrollment and relay state files.
    SignOut {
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
    /// Print version string (`bosun <VERSION>`).
    Version,
}

#[derive(Subcommand, Debug)]
enum ServiceCommand {
    /// Install and start the user service (launchd on macOS, systemd on Linux).
    Install {
        /// Path to the `bosund` executable (defaults to current executable).
        #[arg(long)]
        bin: Option<PathBuf>,
        /// Target the isolated staging service.
        #[arg(long)]
        staging: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Stop and uninstall the user service.
    Uninstall {
        /// Target the isolated staging service.
        #[arg(long)]
        staging: bool,
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Show whether the user service is installed, loaded, and running.
    Status {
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
        #[arg(long, default_value = "auto")]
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
        eprintln!("bosun {}: run `bosund --help` for usage", bosund::VERSION);
        return ExitCode::from(2);
    };

    if matches!(command, Commands::Version) {
        println!("bosun {}", bosund::VERSION);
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

    let paths = resolve_paths(cli.home);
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

    let res: Result<(), Box<dyn std::error::Error>> = rt.block_on(async move {
        match command {
            Commands::Daemon {
                relay,
                trusted_auto_accept,
            } => {
                run_daemon(
                    paths,
                    DaemonRunOptions {
                        relay_override: relay,
                        trusted_auto_accept,
                        ..Default::default()
                    },
                )
                .await
            }
            Commands::Status { json } => cmd_status(paths, json).await,
            Commands::Service { action } => cmd_service(paths, action),
            Commands::Project { action } => cmd_project(paths, action),
            Commands::Logs { lines } => cmd_logs(paths, lines),
            Commands::Identity { action } => cmd_identity(paths, action),
            Commands::SignOut { json } => cmd_sign_out(paths, json),
            Commands::Probe { json } => cmd_probe(paths, json).await,
            Commands::Quota {
                runtime,
                manual,
                json,
            } => cmd_quota(paths, &runtime, manual, json).await,
            Commands::Task { action } => cmd_task(paths, action).await,
            Commands::Version => {
                println!("bosun {}", bosund::VERSION);
                Ok(())
            }
        }
    });

    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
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

fn resolve_paths(home: Option<PathBuf>) -> BosunPaths {
    match home {
        Some(dir) => BosunPaths::new(dir),
        None => BosunPaths::from_env(),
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
    let (running, pid) = inspect_running_pid(&paths);
    let svc = service::service_status(staging);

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
            "runtimes": runtimes,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
    } else {
        println!("bosun {} ({channel})", bosund::VERSION);
        println!("home:    {}", paths.home.display());
        println!("device:  {}", device_id.as_deref().unwrap_or("(uninitialized)"));
        println!("account: {}", account.as_deref().unwrap_or("(unpaired)"));
        match (running, pid) {
            (true, Some(p)) => println!("daemon:  running (pid {p})"),
            _ => println!("daemon:  stopped"),
        }
        let ts_count = direct_addrs
            .iter()
            .filter(|a| bosund::direct_lan::is_tailscale_ipv4(&a.address))
            .count();
        println!(
            "direct:  enabled={} interfaces={} (tailscale={})",
            direct_enabled,
            direct_addrs.len(),
            ts_count
        );
        println!(
            "service: installed={} loaded={} running={} ({})",
            svc.installed, svc.loaded, svc.running, svc.detail
        );
        println!("runtimes:");
        for r in &runtimes {
            let state = if r.installed { "installed" } else { "missing" };
            let ver = r.summary.version.as_deref().unwrap_or("-");
            println!(
                "  {:<8} {:<12} {:<10} version={:<10} login={:?}",
                r.id.as_str(),
                r.display_name,
                state,
                ver,
                r.summary.login
            );
        }
    }
    Ok(())
}

fn cmd_service(paths: BosunPaths, action: ServiceCommand) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        ServiceCommand::Install { bin, staging, json } => {
            let effective_staging = staging || is_staging_env();
            let bin_path = match bin {
                Some(p) => {
                    if p.is_absolute() {
                        p
                    } else {
                        env::current_dir()?.join(p).canonicalize()?
                    }
                }
                None => env::current_exe()?.canonicalize()?,
            };
            let unit_path = service::install_user_service(&paths, &bin_path, effective_staging)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "installed": true,
                        "staging": effective_staging,
                        "bin": bin_path,
                        "unitFile": unit_path,
                    }))?
                );
            } else {
                println!("installed service: {}", unit_path.display());
            }
        }
        ServiceCommand::Uninstall { staging, json } => {
            let effective_staging = staging || is_staging_env();
            service::uninstall_user_service(effective_staging)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "uninstalled": true,
                        "staging": effective_staging,
                    }))?
                );
            } else {
                println!("uninstalled service (staging={effective_staging})");
            }
        }
        ServiceCommand::Status { staging, json } => {
            let effective_staging = staging || is_staging_env();
            let st = service::service_status(effective_staging);
            if json {
                println!("{}", serde_json::to_string_pretty(&st)?);
            } else {
                println!(
                    "platform={:?} installed={} loaded={} running={} pid={:?} disabled={} detail={}",
                    st.platform, st.installed, st.loaded, st.running, st.pid, st.disabled, st.detail
                );
                println!("unit: {}", st.unit_file.display());
            }
        }
    }
    Ok(())
}

fn cmd_project(paths: BosunPaths, action: ProjectCommand) -> Result<(), Box<dyn std::error::Error>> {
    let registry = ProjectRegistry::load(&paths.home);
    match action {
        ProjectCommand::Add { path, json } => {
            let (entry, duplicate) = registry.add_path(&path, Some("cli"))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "project": entry,
                        "duplicate": duplicate,
                    }))?
                );
            } else if duplicate {
                println!("already registered: {} ({})", entry.id, entry.path);
            } else {
                println!("registered: {} ({})", entry.id, entry.path);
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
                    let remote = p.remote.as_deref().unwrap_or("-");
                    println!("{:<28} {:<24} {} ({})", p.id, p.name, p.path, remote);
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

fn tail_lines(path: &Path, limit: usize) -> Result<Vec<String>, io::Error> {
    let file = File::open(path)?;
    let reader = BufReader::new(file);
    let mut ring: VecDeque<String> = VecDeque::with_capacity(limit.max(1));
    for line in reader.lines() {
        let line = line?;
        if limit == 0 {
            continue;
        }
        if ring.len() == limit {
            ring.pop_front();
        }
        ring.push_back(line);
    }
    Ok(ring.into_iter().collect())
}

fn cmd_logs(paths: BosunPaths, lines: usize) -> Result<(), Box<dyn std::error::Error>> {
    if !paths.daemon_log.exists() {
        eprintln!("no daemon log found at {}", paths.daemon_log.display());
        return Ok(());
    }
    for line in tail_lines(&paths.daemon_log, lines)? {
        println!("{line}");
    }
    Ok(())
}

fn cmd_identity(
    paths: BosunPaths,
    action: IdentityCommand,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        IdentityCommand::Show { json } => {
            let identity = load_or_create_identity(&paths)?;
            let account = read_active_account(&paths);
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
                    }))?
                );
            } else {
                println!("device:  {}", identity.device);
                println!("role:    {:?}", identity.role);
                println!("sign:    {sign_pub}");
                println!("box:     {box_pub}");
                println!("account: {}", account.as_deref().unwrap_or("(unpaired)"));
            }
        }
    }
    Ok(())
}

fn cmd_sign_out(paths: BosunPaths, as_json: bool) -> Result<(), Box<dyn std::error::Error>> {
    // 1. If a verified bosund process owns our PID record, request clean SIGTERM shutdown first.
    let mut stopped_pid = None;
    if let Some(rec) = service::read_pid_record(&paths.pid_file) {
        let verified = service::is_process_alive(rec.pid)
            && service::read_process_uid(rec.pid) == Some(service::current_uid())
            && service::current_process_identity(rec.pid)
                .is_some_and(|(exe, started)| exe == rec.exe && started == rec.started_at);
        if verified {
            #[cfg(unix)]
            {
                let _ = service::signal_process(rec.pid, libc::SIGTERM);
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline && service::is_process_alive(rec.pid) {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            stopped_pid = Some(rec.pid);
        }
    }

    // 2. Remove local enrollment & relay state files safely without touching unrelated files.
    let files_to_remove = [
        paths.home.join("local-relay.db"),
        paths.home.join("local-relay.db-wal"),
        paths.home.join("local-relay.db-shm"),
        paths.home.join("relay-token"),
        paths.home.join("app-ready.json"),
        paths.home.join("project-add.sock"),
        paths.local_socket.clone(),
    ];
    let mut removed_files = Vec::new();
    for file in &files_to_remove {
        if fs::symlink_metadata(file).is_ok() && fs::remove_file(file).is_ok() {
            removed_files.push(file.display().to_string());
        }
    }
    let blobs_dir = paths.home.join("blobs");
    if blobs_dir.is_dir() && fs::remove_dir_all(&blobs_dir).is_ok() {
        removed_files.push(blobs_dir.display().to_string());
    }

    // 3. Clear account / relay fields in config.json if present.
    if let Ok(Some(mut cfg)) = read_config(&paths) {
        cfg.account_id = None;
        cfg.relay = None;
        cfg.live_relay = None;
        save_config(&paths, &cfg)?;
    }

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "signedOut": true,
                "home": paths.home,
                "stoppedPid": stopped_pid,
                "removed": removed_files,
            }))?
        );
    } else {
        println!(
            "signed out local daemon state under {} (removed {} items)",
            paths.home.display(),
            removed_files.len()
        );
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
                q.enqueue_at_head(&thread, &payload, QueueVia::User)?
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
    use tempfile::tempdir;

    #[test]
    fn watchdog_check_succeeds_promptly() {
        assert_eq!(run_event_loop_watchdog_check(), ExitCode::SUCCESS);
    }

    #[test]
    fn tail_lines_returns_last_n_lines() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("bosund.log");
        fs::write(&file, "line1\nline2\nline3\nline4\nline5\n").unwrap();
        assert_eq!(
            tail_lines(&file, 2).unwrap(),
            vec!["line4".to_owned(), "line5".to_owned()]
        );
        assert_eq!(tail_lines(&file, 10).unwrap().len(), 5);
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
                    json: true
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
        assert!(matches!(c6.command, Some(Commands::Logs { lines: 25 })));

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
    fn sign_out_removes_local_relay_state_and_clears_config_account() {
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

        cmd_sign_out(paths.clone(), true).unwrap();
        assert!(!paths.home.join("local-relay.db").exists());
        assert!(!paths.home.join("relay-token").exists());
        assert!(!paths.home.join("blobs").exists());
        let reloaded = read_config(&paths).unwrap().unwrap();
        assert!(reloaded.account_id.is_none());
        assert!(reloaded.relay.is_none());
    }
}
