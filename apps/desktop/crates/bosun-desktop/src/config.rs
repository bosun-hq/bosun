//! Launch configuration, navigation state, and pure routing helpers for Bosun Desktop.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bosun_client_core::bosun_protocol::{PermissionMode, RuntimeId, WorkspaceMode};
use bosun_client_core::{
    AppState, AuthState, ClientEngine, CredentialStore, EncryptedFileCredentialStore, EngineError,
    LiveEngineConfig, LocalStoreError, MachineView, OsCredentialStore, RuntimeStatusView, ThemeMode,
    default_data_directory, normalize_service_endpoints, profiles::{open_existing_profile, open_readable_profile}, visible_runtimes,
};

/// Top-level route displayed in the Bosun Desktop window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AppView {
    Workspace,
    Onboarding,
    NewThread,
    Usage,
    Settings,
    Tasks,
}

impl AppView {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "workspace" | "thread" | "chat" => Some(Self::Workspace),
            "onboarding" => Some(Self::Onboarding),
            "new-thread" | "new_thread" | "home" => Some(Self::NewThread),
            "usage" => Some(Self::Usage),
            "settings" => Some(Self::Settings),
            "tasks" | "subtasks" => Some(Self::Tasks),
            _ => None,
        }
    }
}

/// Right split inspector tabs inside the workspace view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SplitTab {
    Details,
    Files,
    Terminal,
}

impl SplitTab {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Details => "详情",
            Self::Files => "文件",
            Self::Terminal => "终端",
        }
    }
}

/// 4-group, 9-page settings navigation matching `bosun-uxui/04-settings.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SettingsPage {
    Account,
    Runtimes,
    Machines,
    Projects,
    PermissionsMcp,
    GeneralAppearance,
    ChatNotifications,
    UsageSources,
    PrivacyStorageImport,
}

impl SettingsPage {
    pub const ALL: [Self; 9] = [
        Self::Account,
        Self::Runtimes,
        Self::Machines,
        Self::Projects,
        Self::PermissionsMcp,
        Self::GeneralAppearance,
        Self::ChatNotifications,
        Self::UsageSources,
        Self::PrivacyStorageImport,
    ];

    pub const fn group(self) -> &'static str {
        match self {
            Self::Account => "账号",
            Self::Runtimes | Self::Machines | Self::Projects | Self::PermissionsMcp => {
                "Agent 与环境"
            }
            Self::GeneralAppearance | Self::ChatNotifications => "应用",
            Self::UsageSources | Self::PrivacyStorageImport => "数据与工具",
        }
    }

    pub const fn title(self) -> &'static str {
        match self {
            Self::Account => "账号与设备",
            Self::Runtimes => "运行时",
            Self::Machines => "机器与服务",
            Self::Projects => "项目与工作区",
            Self::PermissionsMcp => "权限与 MCP",
            Self::GeneralAppearance => "通用与外观",
            Self::ChatNotifications => "对话与通知",
            Self::UsageSources => "用量与来源",
            Self::PrivacyStorageImport => "隐私、存储与导入",
        }
    }

    pub const fn keywords(self) -> &'static str {
        match self {
            Self::Account => "账号 设备 登录 中继 relay email otp passkey demo 同步",
            Self::Runtimes => "运行时 claude codex antigravity agy 开关 登录 cli 模型",
            Self::Machines => "机器 服务 bosund 防休眠 keep-awake 守护进程 局域网",
            Self::Projects => "项目 工作区 仓库 工作树 worktree scratch 编辑器",
            Self::PermissionsMcp => "权限 审批 规则 mcp 服务器 allow ask deny",
            Self::GeneralAppearance => "通用 外观 主题 深色 浅色 快捷键 theme dark light",
            Self::ChatNotifications => "对话 通知 排队 插话 子任务 工具调用",
            Self::UsageSources => "用量 来源 图表 泳道 堆叠 矩阵 中转站 http json",
            Self::PrivacyStorageImport => "隐私 存储 导入 加密 sqlcipher e2ee 关于 版本",
        }
    }

    pub fn matches_query(self, query: &str) -> bool {
        let q = query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return true;
        }
        self.title().to_ascii_lowercase().contains(&q)
            || self.group().to_ascii_lowercase().contains(&q)
            || self.keywords().to_ascii_lowercase().contains(&q)
    }
}

/// Top mode tabs on the Usage & Limits view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UsageTab {
    Cost,
    Tokens,
    Limits,
}

impl UsageTab {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Cost => "费用",
            Self::Tokens => "token",
            Self::Limits => "限制",
        }
    }
}

/// Time window selector on the Usage view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UsageWindow {
    Hours24,
    Days7,
    Days30,
    Days90,
}

impl UsageWindow {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Hours24 => "过去 24 小时",
            Self::Days7 => "7 天",
            Self::Days30 => "30 天",
            Self::Days90 => "90 天",
        }
    }

    pub const fn day_slice(self) -> usize {
        match self {
            Self::Hours24 => 4,
            Self::Days7 => 7,
            Self::Days30 => 14,
            Self::Days90 => 14,
        }
    }
}

/// Breakdown sub-table switcher on the Usage view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UsageBreakdownTab {
    Models,
    Projects,
    Hours,
}

impl UsageBreakdownTab {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Models => "模型",
            Self::Projects => "项目",
            Self::Hours => "小时",
        }
    }
}

/// Reasoning effort segmented control in the Model Picker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EffortLevel {
    Low,
    Medium,
    High,
    Max,
}

impl EffortLevel {
    pub const ALL: [Self; 4] = [Self::Low, Self::Medium, Self::High, Self::Max];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Low => "低",
            Self::Medium => "中",
            Self::High => "高",
            Self::Max => "极高",
        }
    }
}

/// UI presentation shell inside `bosun-desktop`:
/// - `Web`: embeds Bosun's ONE shared Web UI (`apps/web/dist`) served from local loopback host
/// - `Gpui`: pure native GPUI view shell (retaining every GPUI view & native capability)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UiShellMode {
    Web,
    Gpui,
}

impl UiShellMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "web" | "shared" => Some(Self::Web),
            "gpui" | "native" => Some(Self::Gpui),
            _ => None,
        }
    }
}

/// Parsed CLI / environment startup options for `bosun-desktop`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchConfig {
    pub demo: bool,
    pub live: bool,
    pub offline: bool,
    pub relay_url: Option<String>,
    pub account_id: Option<String>,
    pub email: Option<String>,
    pub data_dir: Option<PathBuf>,
    pub credential_key_file: Option<PathBuf>,
    pub theme_override: Option<ThemeMode>,
    pub initial_view: Option<AppView>,
    pub skip_onboarding: bool,
    pub ui_mode: Option<UiShellMode>,
    pub web_dist_dir: Option<PathBuf>,
    pub print_web_url: bool,
    /// Give the daemon of this computer the keys to answer sign-ins with, and stop. No window opens.
    pub hand_over: bool,
}

impl Default for LaunchConfig {
    fn default() -> Self {
        Self {
            demo: false,
            live: false,
            offline: false,
            relay_url: None,
            account_id: None,
            email: None,
            data_dir: None,
            credential_key_file: None,
            theme_override: None,
            initial_view: None,
            skip_onboarding: false,
            ui_mode: None,
            web_dist_dir: None,
            print_web_url: false,
            hand_over: false,
        }
    }
}

impl LaunchConfig {
    /// Where the app keeps its files. The demo keeps none.
    pub fn persistent_data_dir(&self) -> Option<PathBuf> {
        if self.demo {
            return None;
        }
        self.data_dir.clone().or_else(|| default_data_directory().ok())
    }

    /// Parses command-line arguments and environment variables (`BOSUN_CLIENT_RELAY_URL`,
    /// `BOSUN_CLIENT_DATA_DIR`, `BOSUN_CLIENT_ACCOUNT_ID`, `BOSUN_CLIENT_CREDENTIAL_KEY_FILE`).
    pub fn from_args<I, S>(args: I, env_relay: Option<String>) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        Self::from_args_and_env(args, env_relay, None, None, None)
    }

    pub fn from_args_and_env<I, S>(
        args: I,
        env_relay: Option<String>,
        env_data_dir: Option<String>,
        env_account_id: Option<String>,
        env_cred_key_file: Option<String>,
    ) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut cfg = Self {
            relay_url: env_relay.filter(|s| !s.trim().is_empty()),
            data_dir: env_data_dir
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from),
            account_id: env_account_id.filter(|s| !s.trim().is_empty()),
            credential_key_file: env_cred_key_file
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from),
            ..Self::default()
        };

        let mut iter = args.into_iter().map(|s| s.as_ref().to_owned());
        let _program = iter.next();

        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "--demo" => cfg.demo = true,
                "--live" => cfg.live = true,
                "--offline" => cfg.offline = true,
                "--skip-onboarding" => cfg.skip_onboarding = true,
                "--print-web-url" => cfg.print_web_url = true,
                "--hand-over" => cfg.hand_over = true,
                "--ui" => {
                    if let Some(val) = iter.next() {
                        cfg.ui_mode = UiShellMode::parse(&val);
                    }
                }
                "--web-dist" => {
                    if let Some(val) = iter.next()
                        && !val.trim().is_empty()
                    {
                        cfg.web_dist_dir = Some(PathBuf::from(val));
                    }
                }
                "--data-dir" => {
                    if let Some(val) = iter.next()
                        && !val.trim().is_empty()
                    {
                        cfg.data_dir = Some(PathBuf::from(val));
                    }
                }
                "--credential-key-file" => {
                    if let Some(val) = iter.next()
                        && !val.trim().is_empty()
                    {
                        cfg.credential_key_file = Some(PathBuf::from(val));
                    }
                }
                "--account" => {
                    if let Some(val) = iter.next()
                        && !val.trim().is_empty()
                    {
                        cfg.account_id = Some(val);
                    }
                }
                "--email" => {
                    if let Some(val) = iter.next()
                        && !val.trim().is_empty()
                    {
                        cfg.email = Some(val);
                    }
                }
                "--relay" => {
                    if let Some(url) = iter.next()
                        && !url.trim().is_empty()
                    {
                        cfg.relay_url = Some(url);
                    }
                }
                "--theme" => {
                    if let Some(val) = iter.next() {
                        cfg.theme_override = parse_theme_mode(&val);
                    }
                }
                "--view" => {
                    if let Some(val) = iter.next() {
                        cfg.initial_view = AppView::parse(&val);
                    }
                }
                other if other.starts_with("--ui=") => {
                    cfg.ui_mode = UiShellMode::parse(&other["--ui=".len()..]);
                }
                other if other.starts_with("--web-dist=") => {
                    let val = &other["--web-dist=".len()..];
                    if !val.trim().is_empty() {
                        cfg.web_dist_dir = Some(PathBuf::from(val));
                    }
                }
                other if other.starts_with("--data-dir=") => {
                    let val = &other["--data-dir=".len()..];
                    if !val.trim().is_empty() {
                        cfg.data_dir = Some(PathBuf::from(val));
                    }
                }
                other if other.starts_with("--credential-key-file=") => {
                    let val = &other["--credential-key-file=".len()..];
                    if !val.trim().is_empty() {
                        cfg.credential_key_file = Some(PathBuf::from(val));
                    }
                }
                other if other.starts_with("--account=") => {
                    let val = &other["--account=".len()..];
                    if !val.trim().is_empty() {
                        cfg.account_id = Some(val.to_owned());
                    }
                }
                other if other.starts_with("--email=") => {
                    let val = &other["--email=".len()..];
                    if !val.trim().is_empty() {
                        cfg.email = Some(val.to_owned());
                    }
                }
                other if other.starts_with("--relay=") => {
                    let val = &other["--relay=".len()..];
                    if !val.trim().is_empty() {
                        cfg.relay_url = Some(val.to_owned());
                    }
                }
                other if other.starts_with("--theme=") => {
                    cfg.theme_override = parse_theme_mode(&other["--theme=".len()..]);
                }
                other if other.starts_with("--view=") => {
                    cfg.initial_view = AppView::parse(&other["--view=".len()..]);
                }
                _ => {}
            }
        }

        cfg
    }

    /// Resolves the initial `AppView` given the loaded `AppState`.
    pub fn resolve_initial_view(&self, state: &AppState) -> AppView {
        if let Some(explicit) = self.initial_view {
            return explicit;
        }
        if !self.skip_onboarding && !state.onboarding_completed {
            return AppView::Onboarding;
        }
        if state.selected_thread_id.is_some() {
            AppView::Workspace
        } else {
            AppView::NewThread
        }
    }
}

/// Real production startup initializer shared by `bosun-desktop` `main.rs` and cold-restart tests.
///
/// Returns `(ClientEngine, should_auto_connect)`:
/// - Uses the real OS data directory (`default_data_directory()`) or explicit `--data-dir`.
/// - Uses the real OS credential store (`OsCredentialStore`), or `EncryptedFileCredentialStore`
///   when `--credential-key-file` is explicitly provided for isolated profiles.
/// - Never falls back silently to in-memory storage or wipes user data on store/credential/account
///   errors. Data that this build can't read stays where it is, and the person signs in again.
const BUSY_TIME: Duration = Duration::from_secs(3);

/// What `--hand-over` does. The daemon runs it, and tries again later when it fails.
pub fn hand_over(config: &LaunchConfig) -> bool {
    init_desktop_engine(config).is_ok_and(|(engine, _)| engine.lend_identity_and_wait())
}

pub fn init_desktop_engine(config: &LaunchConfig) -> Result<(ClientEngine, bool), EngineError> {
    if config.demo {
        return Ok((ClientEngine::new_demo(), false));
    }

    let data_dir = config
        .persistent_data_dir()
        .ok_or_else(|| {
            EngineError::InvalidInput("Could not resolve persistent desktop data directory".into())
        })?;
    let credentials: Arc<dyn CredentialStore> = match &config.credential_key_file {
        Some(key_file) => Arc::new(EncryptedFileCredentialStore::open_with_key_file(
            &data_dir, key_file,
        )?),
        None => Arc::new(OsCredentialStore::new()),
    };

    let default_live = LiveEngineConfig::default();
    let (relay_url, account_url) = match config.relay_url.as_deref() {
        Some(raw) => {
            let (http_origin, ws_url) = normalize_service_endpoints(raw)?;
            (ws_url, http_origin)
        }
        None => (default_live.relay_url, default_live.account_url),
    };
    let live = |data_dir, credentials| LiveEngineConfig {
        data_dir: Some(data_dir),
        credentials,
        relay_url: relay_url.clone(),
        account_url: account_url.clone(),
        account_id: config.account_id.clone(),
        email: config.email.clone(),
        device_identity: None,
        dev_token: None,
        ..LiveEngineConfig::default()
    };
    let engine = if config.hand_over {
        open_existing_profile(&data_dir, credentials, live)?
    } else {
        // The app may be giving its keys to the daemon just now, without a window. That takes a moment.
        let started = Instant::now();
        loop {
            match open_readable_profile(&data_dir, Arc::clone(&credentials), live) {
                Err(EngineError::Store(LocalStoreError::Busy)) if started.elapsed() < BUSY_TIME => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                opened => break opened?,
            }
        }
    };
    let st = engine.state();
    let should_auto_connect = !config.offline
        && matches!(st.auth_state, AuthState::SignedIn { .. })
        && !st.settings.relay_url.trim().is_empty();
    Ok((engine, should_auto_connect))
}

pub fn parse_theme_mode(raw: &str) -> Option<ThemeMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "light" => Some(ThemeMode::Light),
        "dark" => Some(ThemeMode::Dark),
        "system" => Some(ThemeMode::System),
        _ => None,
    }
}

/// High-level keyboard shortcut actions routed cleanly across overlays and views.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutIntent {
    NewThread,
    ToggleCommandPalette,
    OpenSettings,
    NextAttention,
    DismissLayer,
}

/// Pure routing state used for deterministic keyboard shortcut resolution and testing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiOverlayFlags {
    pub command_palette_open: bool,
    pub add_usage_source_modal_open: bool,
    pub model_picker_open: bool,
    pub permission_picker_open: bool,
    pub machine_picker_open: bool,
    pub quota_popover_open: bool,
    pub active_view: AppView,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShortcutOutcome {
    OpenView(AppView),
    SetCommandPalette(bool),
    CloseModalsAndPopovers,
    JumpToAttention { thread_id: String, request_id: String },
    NoOp,
}

/// Resolves a shortcut intent against current overlays and `AppState` (pure, testable).
pub fn resolve_shortcut(
    intent: ShortcutIntent,
    flags: &UiOverlayFlags,
    state: &AppState,
) -> ShortcutOutcome {
    match intent {
        ShortcutIntent::NewThread => ShortcutOutcome::OpenView(AppView::NewThread),
        ShortcutIntent::ToggleCommandPalette => {
            ShortcutOutcome::SetCommandPalette(!flags.command_palette_open)
        }
        ShortcutIntent::OpenSettings => ShortcutOutcome::OpenView(AppView::Settings),
        ShortcutIntent::NextAttention => {
            if let Some(first) = state.attention.first() {
                ShortcutOutcome::JumpToAttention {
                    thread_id: first.thread_id.clone(),
                    request_id: first.request_id.clone(),
                }
            } else {
                ShortcutOutcome::NoOp
            }
        }
        ShortcutIntent::DismissLayer => {
            if flags.command_palette_open
                || flags.add_usage_source_modal_open
                || flags.model_picker_open
                || flags.permission_picker_open
                || flags.machine_picker_open
                || flags.quota_popover_open
            {
                ShortcutOutcome::CloseModalsAndPopovers
            } else if matches!(
                flags.active_view,
                AppView::Settings | AppView::Usage | AppView::Tasks
            ) {
                ShortcutOutcome::OpenView(AppView::Workspace)
            } else {
                ShortcutOutcome::NoOp
            }
        }
    }
}

/// Bosun runtime visibility filter for a machine — strictly reuses `bosun_client_core::visible_runtimes`.
pub fn selectable_runtimes(machine: &MachineView) -> Vec<&RuntimeStatusView> {
    visible_runtimes(machine)
}

/// Checks whether a runtime is considered experimental for Onboarding grouping (`01-onboarding.md`).
pub const fn is_experimental_runtime(runtime: RuntimeId) -> bool {
    runtime.native_profile().is_some()
}

pub const fn runtime_short_label(runtime: RuntimeId) -> &'static str {
    runtime.short_label()
}

pub const fn runtime_login_command(runtime: RuntimeId) -> &'static str {
    match runtime {
        RuntimeId::Claude => "claude auth login",
        RuntimeId::Codex => "codex login",
        RuntimeId::Agy => "agy auth login",
        RuntimeId::Grok => "grok login",
        RuntimeId::Dsh => "dsh web",
        RuntimeId::Devin => "devin auth login",
    }
}

pub const fn workspace_mode_label(mode: WorkspaceMode) -> &'static str {
    match mode {
        WorkspaceMode::Worktree => "新工作树",
        WorkspaceMode::MainDir => "主目录",
        WorkspaceMode::Scratch => "临时对话",
    }
}

pub const fn permission_mode_label(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::ReadOnly => "只读",
        PermissionMode::ApprovalRequired => "需确认",
        PermissionMode::AutoEdit | PermissionMode::Auto => "自动",
        PermissionMode::FullAccess => "完全放行",
    }
}

/// Returns `true` if any visible runtime quota bar has remaining capacity <= 15%.
pub fn has_low_quota_warning(state: &AppState) -> bool {
    state
        .usage
        .quotas
        .iter()
        .any(|q| q.low_remaining_warning || q.remaining_fraction <= 0.15)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_client_core::ConnectionState;

    struct TempDirGuard(PathBuf);
    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "{prefix}_{}_{}",
                std::process::id(),
                bosun_client_core::bosun_crypto::b64u(&bosun_client_core::bosun_crypto::random_bytes::<6>())
            );
            let dir = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn fresh_launch_without_demo_never_falls_back_to_demo_or_dev_host() {
        let dir = TempDirGuard::new("bosun_cfg_fresh");
        let key_file = dir.0.join("cred.key");
        std::fs::write(&key_file, [7u8; 32]).expect("write 32-byte key");

        let cfg = LaunchConfig {
            data_dir: Some(dir.0.clone()),
            credential_key_file: Some(key_file),
            ..LaunchConfig::default()
        };
        let (engine, should_auto_connect) = init_desktop_engine(&cfg).expect("init fresh live engine");
        let st = engine.state();

        assert!(!matches!(st.connection_state, ConnectionState::Demo));
        assert!(st.threads.is_empty(), "fresh launch must not load fixture threads");
        assert!(st.machines.is_empty(), "fresh launch must not load fixture machines");
        assert!(!should_auto_connect, "unsigned fresh launch must not auto-connect");
        let (expected_account_url, expected_relay_url) =
            bosun_client_core::default_service_endpoints();
        assert_eq!(st.settings.account_url, expected_account_url);
        assert_eq!(st.settings.relay_url, expected_relay_url);
        assert!(
            !st.settings.relay_url.contains("bosun.dev"),
            "fresh launch must not depend on expired dev host"
        );
        let (fallback_http, fallback_ws) =
            bosun_client_core::resolve_default_service_endpoints(None).expect("fallback endpoints");
        assert_eq!(fallback_http, "https://relay.bosun.sh");
        assert_eq!(fallback_ws, "wss://relay.bosun.sh/ws");
        let (custom_http, custom_ws) =
            bosun_client_core::resolve_default_service_endpoints(Some("https://beta.example.test"))
                .expect("custom beta endpoints");
        assert_eq!(custom_http, "https://beta.example.test");
        assert_eq!(custom_ws, "wss://beta.example.test/ws");
    }

    #[test]
    fn explicit_demo_flag_opens_demo_world_and_custom_relay_normalizes() {
        let demo_cfg = LaunchConfig {
            demo: true,
            ..LaunchConfig::default()
        };
        let (demo_engine, auto) = init_desktop_engine(&demo_cfg).expect("init demo engine");
        assert!(matches!(demo_engine.state().connection_state, ConnectionState::Demo));
        assert!(!demo_engine.state().threads.is_empty());
        assert!(!auto);

        let dir = TempDirGuard::new("bosun_cfg_custom");
        let key_file = dir.0.join("cred.key");
        std::fs::write(&key_file, [9u8; 32]).expect("write 32-byte key");
        let custom_cfg = LaunchConfig {
            data_dir: Some(dir.0.clone()),
            credential_key_file: Some(key_file),
            relay_url: Some("http://127.0.0.1:4321".into()),
            ..LaunchConfig::default()
        };
        let (engine, _) = init_desktop_engine(&custom_cfg).expect("init custom relay engine");
        assert_eq!(engine.state().settings.account_url, "http://127.0.0.1:4321");
        assert_eq!(engine.state().settings.relay_url, "ws://127.0.0.1:4321/ws");
    }
}
