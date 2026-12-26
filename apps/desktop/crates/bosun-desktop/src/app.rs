//! Root `BosunApp` GPUI entity: reactive `ClientEngine` state bridge, keyboard shortcuts,
//! input state entities, and top-level layout orchestration.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use bosun_client_core::bosun_protocol::{PermissionMode, RuntimeId, WorkspaceMode};
use bosun_client_core::{
    ActionOutcome, AppState, ApprovalDecision, ClientAction, ClientEngine, CreateThreadRequest,
    EditorId, NoticeTone, PasteClassification, PendingAttachment, PlanDecision, SearchHit,
    ThemeMode, UsageChartStyle, classify_paste, set_keep_awake, visible_runtimes,
};
use gpui::{
    App, AppContext, Context, Entity, FocusHandle, Focusable, InteractiveElement, IntoElement,
    KeyBinding, ParentElement, Render, ScrollHandle, StatefulInteractiveElement, Styled,
    PathPromptOptions, Subscription, Window, WindowAppearance, actions, div, prelude::FluentBuilder as _, px,
};
use gpui_component::input::{InputEvent, InputState, TextareaState};
use gpui_kit_assets::IconName;
use zeroize::Zeroizing;

use crate::components::{format_bytes, lucide_icon};
use crate::config::{
    AppView, EffortLevel, LaunchConfig, SettingsPage, ShortcutIntent, ShortcutOutcome, SplitTab,
    UiOverlayFlags, UiShellMode, UsageBreakdownTab, UsageTab, UsageWindow, resolve_shortcut,
};
use crate::runtime_bridge::RuntimeBridge;
use crate::app_window;
use crate::theme::{BosunTheme, sync_gpui_component_theme};
use crate::web_host::DesktopWebHost;
use crate::webview::{DesktopWebView, attach_desktop_webview};

const SHARED_WEB_TOP_INSET_PX: f64 = 0.0;

/// Where the window's buttons go: in the middle of the page's 48 px top bar.
pub fn traffic_lights() -> gpui::Point<gpui::Pixels> {
    gpui::point(px(12.), px(17.))
}

fn place_traffic_lights(_window: &mut Window) {
    #[cfg(target_os = "macos")]
    _window.set_traffic_light_position(traffic_lights());
}

/// AppKit lays out the title bar a moment after the window has changed, and then puts them back in its own place.
fn keep_traffic_lights(window: &mut Window, cx: &mut Context<BosunApp>) {
    if !cfg!(target_os = "macos") {
        return;
    }
    cx.spawn_in(window, async move |_, cx| {
        for wait in [50, 250, 700, 2_000] {
            cx.background_executor().timer(Duration::from_millis(wait)).await;
            if cx.update(|window, _| place_traffic_lights(window)).is_err() {
                return;
            }
        }
    })
    .detach();
}

actions!(
    bosun_desktop,
    [
        NewThreadAction,
        ToggleCommandPaletteAction,
        OpenSettingsAction,
        NextAttentionAction,
        DismissLayerAction,
        QuitAppAction,
        UndoAction,
        RedoAction,
        CutAction,
        CopyAction,
        PasteAction,
        SelectAllAction,
        SwitchModelAction,
    ]
);

/// User-configured external usage source (proxy / HTTP JSON endpoint) shown in Settings › 用量与来源
/// and Usage › 限制.
#[derive(Debug, Clone, PartialEq)]
pub struct CustomUsageSource {
    pub id: String,
    pub host: String,
    pub runtime: RuntimeId,
    pub kind_label: String,
    pub summary: String,
    pub balance_usd: Option<f64>,
    pub last_refreshed: String,
    pub error: Option<String>,
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_global_key_bindings() -> Vec<KeyBinding> {
    vec![
        KeyBinding::new("cmd-q", QuitAppAction, None),
        KeyBinding::new("cmd-z", UndoAction, None),
        KeyBinding::new("cmd-shift-z", RedoAction, None),
        KeyBinding::new("cmd-x", CutAction, None),
        KeyBinding::new("cmd-c", CopyAction, None),
        KeyBinding::new("cmd-v", PasteAction, None),
        KeyBinding::new("cmd-a", SelectAllAction, None),
        KeyBinding::new("cmd-.", SwitchModelAction, None),
    ]
}

/// Bind global Bosun desktop keyboard shortcuts once on startup.
pub fn bind_global_keys(cx: &mut App) {
    #[cfg(target_os = "macos")]
    cx.bind_keys(macos_global_key_bindings());

    #[cfg(not(target_os = "macos"))]
    cx.bind_keys([
        KeyBinding::new("ctrl-n", NewThreadAction, None),
        KeyBinding::new("ctrl-k", ToggleCommandPaletteAction, None),
        KeyBinding::new("ctrl-,", OpenSettingsAction, None),
        KeyBinding::new("ctrl-shift-a", NextAttentionAction, None),
        KeyBinding::new("escape", DismissLayerAction, None),
        KeyBinding::new("ctrl-q", QuitAppAction, None),
    ]);
}

pub struct BosunApp {
    pub engine: ClientEngine,
    pub bridge: RuntimeBridge,
    pub state: AppState,
    pub config: LaunchConfig,
    pub web_host: Option<DesktopWebHost>,
    pub web_view: Option<DesktopWebView>,
    pub ui_shell_mode: UiShellMode,
    pub system_dark: bool,
    pub focus_handle: FocusHandle,

    // Layout & navigation
    pub active_view: AppView,
    pub sidebar_open: bool,
    pub split_open: bool,
    pub split_tab: SplitTab,

    // Composer & draft selections
    pub selected_machine_id: String,
    pub selected_project_id: Option<String>,
    pub draft_workspace_mode: WorkspaceMode,
    pub draft_permission_mode: PermissionMode,
    pub draft_runtime: RuntimeId,
    pub draft_model: String,
    pub draft_effort: EffortLevel,
    pub draft_fast_mode: bool,
    pub send_on_enter: bool,
    pub steer_while_running: bool,

    // Popovers & modals
    pub model_picker_open: bool,
    pub permission_picker_open: bool,
    pub machine_picker_open: bool,
    pub quota_popover_open: bool,
    pub command_palette_open: bool,
    pub add_usage_source_modal_open: bool,

    // Tree & card interaction state
    pub collapsed_machines: HashSet<String>,
    pub expanded_items: HashSet<String>,
    pub expanded_login_help: HashSet<String>,
    pub pending_attachments: Vec<PendingAttachment>,
    pub paste_notice: Option<String>,
    pub question_selections: HashMap<String, Vec<String>>,
    pub active_secret_request_id: Option<String>,
    pub active_subtask_reply_id: Option<String>,

    // Onboarding & Settings
    pub onboarding_step: u8,
    pub onboarding_show_all_runtimes: bool,
    pub settings_page: SettingsPage,
    pub settings_search: String,
    pub settings_runtime_machine_id: String,
    pub settings_show_uninstalled: bool,
    pub settings_permissions_subtab: u8,
    pub mcp_policies: Vec<(&'static str, &'static str, u8)>, // (server, tool, 0=allow/1=ask/2=deny)
    pub keep_awake_active: bool,
    pub custom_usage_sources: Vec<CustomUsageSource>,
    pub add_source_kind: u8, // 0=中转站, 1=HTTP JSON
    pub add_source_runtime: RuntimeId,
    pub add_source_show_advanced: bool,
    pub notify_desktop: bool,
    pub notify_sound: bool,
    pub auto_clean_worktrees: bool,
    pub lan_direct_enabled: bool,

    // Usage view
    pub usage_tab: UsageTab,
    pub usage_window: UsageWindow,
    pub usage_breakdown_tab: UsageBreakdownTab,
    pub usage_focused_runtime: Option<RuntimeId>,
    pub usage_env_filter: Option<String>,
    pub usage_provider_filter: Option<RuntimeId>,

    // Search & local transient toast
    pub search_hits: Vec<SearchHit>,
    pub search_include_archived: bool,
    pub local_toast: Option<(NoticeTone, String)>,

    // Scroll handles
    pub timeline_scroll: ScrollHandle,
    pub sidebar_scroll: ScrollHandle,
    pub split_scroll: ScrollHandle,
    pub settings_scroll: ScrollHandle,
    pub usage_scroll: ScrollHandle,
    pub tasks_scroll: ScrollHandle,

    // Native GPUI Component text inputs (full IME, clipboard, selection)
    pub composer_input: Entity<TextareaState>,
    pub search_input: Entity<InputState>,
    pub settings_search_input: Entity<InputState>,
    pub secret_input: Entity<InputState>,
    pub question_freeform_input: Entity<InputState>,
    pub plan_feedback_input: Entity<InputState>,
    pub subtask_reply_input: Entity<InputState>,
    pub relay_url_input: Entity<InputState>,
    pub account_email_input: Entity<InputState>,
    pub account_otp_input: Entity<InputState>,
    pub source_url_input: Entity<InputState>,
    pub source_key_input: Entity<InputState>,

    _subscriptions: Vec<Subscription>,
}

impl Focusable for BosunApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl BosunApp {
    pub fn new(
        engine: ClientEngine,
        bridge: RuntimeBridge,
        config: LaunchConfig,
        web_host: Option<DesktopWebHost>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut state = engine.state();
        if let Some(theme_override) = config.theme_override {
            state.theme_mode = theme_override;
            bridge.dispatch(ClientAction::SetThemeMode(theme_override));
        }

        let system_dark = matches!(
            window.appearance(),
            WindowAppearance::Dark | WindowAppearance::VibrantDark
        );
        let theme = BosunTheme::for_mode(state.theme_mode, system_dark);
        sync_gpui_component_theme(&theme, cx);

        let active_view = config.resolve_initial_view(&state);
        let selected_machine_id = state
            .machines
            .first()
            .map(|m| m.id.clone())
            .unwrap_or_default();
        let selected_project_id = state
            .projects
            .iter()
            .find(|p| p.machine_id == selected_machine_id)
            .map(|p| p.id.clone());

        let (draft_runtime, draft_model) = state
            .machines
            .first()
            .and_then(|m| {
                visible_runtimes(m).into_iter().next().map(|rt| {
                    let model = rt
                        .default_model
                        .clone()
                        .or_else(|| rt.models.first().map(|opt| opt.id.clone()))
                        .unwrap_or_else(|| "claude-sonnet-4-6".to_owned());
                    (rt.id, model)
                })
            })
            .unwrap_or_else(|| (RuntimeId::Claude, "claude-sonnet-4-6".to_owned()));

        let composer_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder("输入指令、粘贴日志或按 Enter 发送 (Shift+Enter 换行)")
                .auto_grow(2, 6)
                .submit_on_enter(true)
        });
        let search_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("搜索线程、消息或输入命令...")
        });
        let settings_search_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("搜索设置...")
        });
        let secret_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("输入密钥值（提交后立即从内存清零）")
                .masked(true)
        });
        let question_freeform_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("补充说明或自定义回答...")
        });
        let plan_feedback_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("若需修改，输入具体调整意见...")
        });
        let subtask_reply_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("回复子任务...")
        });
        let relay_url_initial = config
            .relay_url
            .clone()
            .unwrap_or_else(|| state.settings.relay_url.clone());
        let relay_url_input = cx.new(|cx| {
            let mut input = InputState::new(window, cx).placeholder("wss://relay.bosun.sh/ws");
            input.set_value(relay_url_initial, window, cx);
            input
        });
        let account_email_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("you@example.com")
        });
        let account_otp_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("6 位验证码")
        });
        let source_url_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("https://api.example.com/v1/usage")
        });
        let source_key_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("sk-...")
                .masked(true)
        });

        let mut subscriptions = Vec::new();

        app_window::keep_when_closed(window, cx);
        keep_traffic_lights(window, cx);
        subscriptions.push(cx.observe_window_activation(window, |_, window, cx| keep_traffic_lights(window, cx)));
        subscriptions.push(cx.observe_window_bounds(window, |_, window, cx| keep_traffic_lights(window, cx)));

        // Observe OS appearance changes for `ThemeMode::System`
        subscriptions.push(cx.observe_window_appearance(window, |this, window, cx| {
            let dark = matches!(
                window.appearance(),
                WindowAppearance::Dark | WindowAppearance::VibrantDark
            );
            if this.system_dark != dark {
                this.system_dark = dark;
                let theme = this.theme();
                sync_gpui_component_theme(&theme, cx);
                cx.notify();
            }
        }));

        // Composer Enter-to-send handler
        subscriptions.push(cx.subscribe_in(
            &composer_input,
            window,
            |this, _state, event: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { secondary, shift } = event {
                    let should_send = if this.send_on_enter {
                        !*shift
                    } else {
                        *secondary
                    };
                    if should_send {
                        this.submit_composer(window, cx);
                    }
                }
            },
        ));

        // Command palette live search
        subscriptions.push(cx.subscribe_in(
            &search_input,
            window,
            |this, input, event: &InputEvent, _window, cx| {
                if matches!(event, InputEvent::Change) {
                    let query = input.read(cx).value().to_string();
                    this.run_global_search(query, cx);
                }
            },
        ));

        // Settings left-nav live filter
        subscriptions.push(cx.subscribe_in(
            &settings_search_input,
            window,
            |this, input, event: &InputEvent, _window, cx| {
                if matches!(event, InputEvent::Change) {
                    this.settings_search = input.read(cx).value().to_string();
                    cx.notify();
                }
            },
        ));

        // Bridge `ClientEngine::subscribe_watch()` updates onto the GPUI foreground thread
        let state_rx = bridge.subscribe_state();
        cx.spawn(async move |this, cx| {
            while let Ok(next_state) = state_rx.recv().await {
                let updated = this.update(cx, |app, cx| {
                    let prev_thread = app.state.selected_thread_id.clone();
                    let theme_changed = app.state.theme_mode != next_state.theme_mode;
                    app.state = next_state;
                    if prev_thread != app.state.selected_thread_id {
                        app.active_secret_request_id = None;
                    }
                    if theme_changed {
                        let theme = app.theme();
                        sync_gpui_component_theme(&theme, cx);
                    }
                    app.ensure_valid_draft_selection();
                    cx.notify();
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();

        // The person finishes a browser sign-in in another app; come back to the front by itself.
        let engine_for_oauth = engine.clone();
        cx.spawn(async move |this, cx| {
            loop {
                engine_for_oauth.oauth_returned().await;
                if this.upgrade().is_none() {
                    break;
                }
                app_window::show(cx).await;
            }
        })
        .detach();

        // The page cannot show the system's folder chooser itself.
        if let Some(mut requests) = web_host.as_ref().and_then(DesktopWebHost::folder_requests) {
            cx.spawn(async move |this, cx| {
                while let Some(reply) = requests.recv().await {
                    let chooser = this.update(cx, |_, cx| {
                        cx.prompt_for_paths(PathPromptOptions {
                            files: false,
                            directories: true,
                            multiple: false,
                            prompt: Some("选择文件夹".into()),
                        })
                    });
                    let Ok(chooser) = chooser else { break };
                    match chooser.await {
                        Ok(Ok(paths)) => {
                            let _ = reply.send(paths.and_then(|paths| paths.into_iter().next()));
                        }
                        // Dropping `reply` tells the page that this computer has no chooser.
                        Ok(Err(err)) => tracing::warn!("no folder chooser: {err}"),
                        Err(_) => {}
                    }
                }
            })
            .detach();
        }

        let keep_awake_active = state.settings.keep_awake_when_running;
        let settings_runtime_machine_id = selected_machine_id.clone();

        // Sample rows exist only for the interactive demo: these two settings lists are local
        // UI state that is not backed by the engine yet, so a real (live) session must never
        // show a fabricated usage source balance or MCP policies that nothing enforces.
        let custom_usage_sources = if config.demo {
            vec![CustomUsageSource {
                id: "src_demo_relay".into(),
                host: "api.anthropic-relay.local".into(),
                runtime: RuntimeId::Claude,
                kind_label: "中转站".into(),
                summary: "余额 $42.80 · 2 分钟前刷新".into(),
                balance_usd: Some(42.80),
                last_refreshed: "2 分钟前".into(),
                error: None,
            }]
        } else {
            Vec::new()
        };

        let mcp_policies = if config.demo {
            vec![
                ("filesystem", "read_file", 0),
                ("filesystem", "write_file", 1),
                ("github", "create_pull_request", 1),
                ("postgres", "execute_ddl", 2),
            ]
        } else {
            Vec::new()
        };

        #[cfg(target_os = "macos")]
        let (web_view, ui_shell_mode) = {
            let Some(host) = &web_host else {
                eprintln!("Bosun Desktop requires the local Web UI host on macOS.");
                std::process::exit(1);
            };
            match attach_desktop_webview(window, &host.mint_bootstrap_url(), SHARED_WEB_TOP_INSET_PX) {
                Ok(wv) => (Some(wv), UiShellMode::Web),
                Err(err) => {
                    eprintln!("Bosun Desktop failed to attach native macOS WKWebView: {err}");
                    std::process::exit(1);
                }
            }
        };

        #[cfg(not(target_os = "macos"))]
        let (web_view, ui_shell_mode) = {
            let requested_mode = config.ui_mode.unwrap_or(if web_host.is_some() {
                UiShellMode::Web
            } else {
                UiShellMode::Gpui
            });
            if requested_mode == UiShellMode::Web {
                if let Some(host) = &web_host {
                    match attach_desktop_webview(window, &host.mint_bootstrap_url(), SHARED_WEB_TOP_INSET_PX)
                    {
                        Ok(wv) => (Some(wv), UiShellMode::Web),
                        Err(err) => {
                            tracing::warn!("embedded WebView unavailable ({err}); using native GPUI shell");
                            (None, UiShellMode::Gpui)
                        }
                    }
                } else {
                    (None, UiShellMode::Gpui)
                }
            } else {
                (None, UiShellMode::Gpui)
            }
        };

        Self {
            engine,
            bridge,
            state,
            config,
            web_host,
            web_view,
            ui_shell_mode,
            system_dark,
            focus_handle: cx.focus_handle(),
            active_view,
            sidebar_open: true,
            split_open: false,
            split_tab: SplitTab::Details,
            selected_machine_id,
            selected_project_id,
            draft_workspace_mode: WorkspaceMode::Worktree,
            draft_permission_mode: PermissionMode::AutoEdit,
            draft_runtime,
            draft_model,
            draft_effort: EffortLevel::High,
            draft_fast_mode: false,
            send_on_enter: true,
            steer_while_running: false,
            model_picker_open: false,
            permission_picker_open: false,
            machine_picker_open: false,
            quota_popover_open: false,
            command_palette_open: false,
            add_usage_source_modal_open: false,
            collapsed_machines: HashSet::new(),
            expanded_items: HashSet::new(),
            expanded_login_help: HashSet::new(),
            pending_attachments: Vec::new(),
            paste_notice: None,
            question_selections: HashMap::new(),
            active_secret_request_id: None,
            active_subtask_reply_id: None,
            onboarding_step: 1,
            onboarding_show_all_runtimes: false,
            settings_page: SettingsPage::GeneralAppearance,
            settings_search: String::new(),
            settings_runtime_machine_id,
            settings_show_uninstalled: false,
            settings_permissions_subtab: 0,
            mcp_policies,
            keep_awake_active,
            custom_usage_sources,
            add_source_kind: 0,
            add_source_runtime: RuntimeId::Claude,
            add_source_show_advanced: false,
            notify_desktop: true,
            notify_sound: false,
            auto_clean_worktrees: true,
            lan_direct_enabled: true,
            usage_tab: UsageTab::Cost,
            usage_window: UsageWindow::Days30,
            usage_breakdown_tab: UsageBreakdownTab::Models,
            usage_focused_runtime: None,
            usage_env_filter: None,
            usage_provider_filter: None,
            search_hits: Vec::new(),
            search_include_archived: false,
            local_toast: None,
            timeline_scroll: ScrollHandle::new(),
            sidebar_scroll: ScrollHandle::new(),
            split_scroll: ScrollHandle::new(),
            settings_scroll: ScrollHandle::new(),
            usage_scroll: ScrollHandle::new(),
            tasks_scroll: ScrollHandle::new(),
            composer_input,
            search_input,
            settings_search_input,
            secret_input,
            question_freeform_input,
            plan_feedback_input,
            subtask_reply_input,
            relay_url_input,
            account_email_input,
            account_otp_input,
            source_url_input,
            source_key_input,
            _subscriptions: subscriptions,
        }
    }

    pub fn theme(&self) -> BosunTheme {
        BosunTheme::for_mode(self.state.theme_mode, self.system_dark)
    }

    pub fn overlay_flags(&self) -> UiOverlayFlags {
        UiOverlayFlags {
            command_palette_open: self.command_palette_open,
            add_usage_source_modal_open: self.add_usage_source_modal_open,
            model_picker_open: self.model_picker_open,
            permission_picker_open: self.permission_picker_open,
            machine_picker_open: self.machine_picker_open,
            quota_popover_open: self.quota_popover_open,
            active_view: self.active_view,
        }
    }

    pub fn close_popovers(&mut self) {
        self.model_picker_open = false;
        self.permission_picker_open = false;
        self.machine_picker_open = false;
        self.quota_popover_open = false;
    }

    pub fn ensure_valid_draft_selection(&mut self) {
        if !self
            .state
            .machines
            .iter()
            .any(|m| m.id == self.selected_machine_id)
        {
            if let Some(first) = self.state.machines.first() {
                self.selected_machine_id = first.id.clone();
            }
        }
        if !self
            .state
            .machines
            .iter()
            .any(|m| m.id == self.settings_runtime_machine_id)
        {
            self.settings_runtime_machine_id = self.selected_machine_id.clone();
        }
        let fallback = self.current_draft_machine().and_then(|machine| {
            let visible = visible_runtimes(machine);
            // Keep the current runtime when it is still visible, but replace a draft model the
            // runtime does not advertise (e.g. the startup placeholder used before any machine
            // inventory arrived) so `thread_create` never carries a stale model id.
            let target = match visible.iter().find(|rt| rt.id == self.draft_runtime) {
                Some(rt)
                    if rt.models.is_empty()
                        || rt.models.iter().any(|m| m.id == self.draft_model) =>
                {
                    return None;
                }
                Some(rt) => *rt,
                None => *visible.first()?,
            };
            let model = target
                .default_model
                .clone()
                .or_else(|| target.models.first().map(|m| m.id.clone()));
            Some((target.id, model))
        });
        if let Some((rt_id, model)) = fallback {
            self.draft_runtime = rt_id;
            if let Some(m) = model {
                self.draft_model = m;
            }
        }
    }

    pub fn current_draft_machine(&self) -> Option<&bosun_client_core::MachineView> {
        let target_id = if self.active_view == AppView::Workspace {
            self.state
                .active_thread
                .as_ref()
                .map(|t| t.summary.machine_id.as_str())
                .unwrap_or(self.selected_machine_id.as_str())
        } else {
            self.selected_machine_id.as_str()
        };
        self.state
            .machines
            .iter()
            .find(|m| m.id == target_id)
            .or_else(|| self.state.machines.first())
    }

    pub fn set_local_toast(&mut self, tone: NoticeTone, text: impl Into<String>, cx: &mut Context<Self>) {
        self.local_toast = Some((tone, text.into()));
        cx.notify();
    }

    pub fn select_thread(&mut self, thread_id: String, window: &mut Window, cx: &mut Context<Self>) {
        // Zeroize & clear any ephemeral secret input immediately on thread switch.
        self.clear_secret_input(window, cx);
        self.close_popovers();
        self.command_palette_open = false;
        self.active_view = AppView::Workspace;
        self.bridge.dispatch(ClientAction::SelectThread {
            thread_id: Some(thread_id),
        });
        cx.notify();
    }

    pub fn clear_secret_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.active_secret_request_id = None;
        self.secret_input.update(cx, |input, cx| {
            input.set_value("", window, cx);
        });
    }

    pub fn toggle_theme_quick(&mut self, cx: &mut Context<Self>) {
        let next = if self.theme().is_dark {
            ThemeMode::Light
        } else {
            ThemeMode::Dark
        };
        self.set_theme_mode(next, cx);
    }

    pub fn set_theme_mode(&mut self, mode: ThemeMode, cx: &mut Context<Self>) {
        self.state.theme_mode = mode;
        let theme = self.theme();
        sync_gpui_component_theme(&theme, cx);
        self.bridge.dispatch(ClientAction::SetThemeMode(mode));
        cx.notify();
    }

    pub fn set_usage_chart_style(&mut self, style: UsageChartStyle, cx: &mut Context<Self>) {
        self.state.usage_chart_style = style;
        self.bridge.dispatch(ClientAction::SetUsageChartStyle(style));
        cx.notify();
    }

    pub fn toggle_keep_awake(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.keep_awake_active = enabled;
        match set_keep_awake(enabled) {
            Ok(_) => {
                let msg = if enabled {
                    "已开启任务运行期间防休眠"
                } else {
                    "已关闭防休眠"
                };
                self.set_local_toast(NoticeTone::Info, msg, cx);
            }
            Err(err) => {
                self.set_local_toast(
                    NoticeTone::Warning,
                    format!("系统电源策略受限：{err}"),
                    cx,
                );
            }
        }
    }

    pub fn handle_composer_paste(
        &mut self,
        clipboard: &gpui::ClipboardItem,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(text) = clipboard.text() else {
            return false;
        };
        match classify_paste(&text) {
            PasteClassification::Inline(_) => false,
            PasteClassification::Attachment {
                filename,
                mime_type,
                bytes,
                byte_len,
                preview,
            } => {
                self.pending_attachments.push(PendingAttachment {
                    id: format!("att_paste_{}", uuid::Uuid::new_v4().simple()),
                    filename,
                    mime_type,
                    byte_len,
                    preview: Some(preview),
                    bytes: Some(bytes),
                });
                self.paste_notice = Some(format!(
                    "已将 {} 粘贴文本转为文件附件",
                    format_bytes(byte_len as u64)
                ));
                cx.notify();
                true
            }
        }
    }

    pub fn submit_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer_input.read(cx).value().to_string();
        let attachments = std::mem::take(&mut self.pending_attachments);
        if text.trim().is_empty() && attachments.is_empty() {
            return;
        }
        self.paste_notice = None;
        self.composer_input
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.close_popovers();

        if self.active_view == AppView::NewThread {
            let req = CreateThreadRequest {
                machine_id: self.selected_machine_id.clone(),
                project_id: self.selected_project_id.clone(),
                workspace_mode: self.draft_workspace_mode,
                base: None,
                worktree: None,
                runtime: self.draft_runtime,
                model: Some(self.draft_model.clone()),
                permission_mode: self.draft_permission_mode,
                title: None,
                initial_prompt: Some(text),
                effort: None,
                role: None,
                home: None,
                successor: None,
                brief: None,
                ticket: None,
                tickets: vec![],
            };
            let rx = self
                .bridge
                .dispatch_for_result(ClientAction::CreateThread(req));
            cx.spawn(async move |this, cx| {
                if let Ok(res) = rx.recv().await {
                    let _ = this.update(cx, |app, cx| match res {
                        Ok(ActionOutcome::ThreadCreated { .. }) => {
                            app.active_view = AppView::Workspace;
                            cx.notify();
                        }
                        Ok(ActionOutcome::ThreadCreatedUnsent { error, .. }) => {
                            app.active_view = AppView::Workspace;
                            app.set_local_toast(
                                NoticeTone::Error,
                                format!("会话已经建好，但第一条消息没有确认送到：{error}"),
                                cx,
                            );
                        }
                        Err(err) => {
                            app.set_local_toast(
                                NoticeTone::Error,
                                format!("创建线程失败：{err}"),
                                cx,
                            );
                        }
                        _ => {}
                    });
                }
            })
            .detach();
            return;
        }

        let Some(detail) = self.state.active_thread.as_ref() else {
            return;
        };
        let thread_id = detail.summary.id.clone();
        if detail.is_running {
            if self.steer_while_running && attachments.is_empty() {
                self.bridge
                    .dispatch(ClientAction::SteerMessage {
                        thread_id,
                        text,
                        attachments: vec![],
                    });
            } else {
                self.bridge.dispatch(ClientAction::QueueMessage {
                    thread_id,
                    text,
                    attachments,
                });
            }
        } else {
            self.bridge.dispatch(ClientAction::SendMessage {
                thread_id,
                text,
                attachments,
            });
        }
        cx.notify();
    }

    pub fn approve_all_in_active_thread(&mut self, cx: &mut Context<Self>) {
        let Some(detail) = self.state.active_thread.as_ref() else {
            return;
        };
        let ids = self.state.pending_approval_ids_in_active_thread();
        if ids.is_empty() {
            return;
        }
        let thread_id = detail.summary.id.clone();
        let decisions: Vec<(String, ApprovalDecision)> = ids
            .into_iter()
            .map(|req_id| (req_id, ApprovalDecision::AllowOnce))
            .collect();
        let rx = self
            .bridge
            .dispatch_for_result(ClientAction::DecideApprovalsBatch {
                thread_id,
                decisions,
            });
        // Only claim success once the engine (and, in live mode, the daemon) accepted them.
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.recv().await {
                let _ = this.update(cx, |app, cx| match res {
                    Ok(ActionOutcome::ApprovalBatchSigned { count, .. }) => {
                        app.set_local_toast(
                            NoticeTone::Success,
                            format!("已逐项签名并批准 {count} 条待处理审批"),
                            cx,
                        );
                    }
                    Err(err) => {
                        app.set_local_toast(
                            NoticeTone::Error,
                            format!("批量审批未完成：{err}"),
                            cx,
                        );
                    }
                    _ => {}
                });
            }
        })
        .detach();
    }

    pub fn open_artifact_in_browser(
        &mut self,
        thread_id: String,
        artifact_id: String,
        cx: &mut Context<Self>,
    ) {
        let rx = self.bridge.dispatch_for_result(ClientAction::OpenArtifact {
            thread_id,
            artifact_id,
            open_browser: true,
        });
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.recv().await {
                let _ = this.update(cx, |app, cx| match res {
                    Ok(ActionOutcome::ArtifactOpened(info)) => {
                        app.set_local_toast(
                            NoticeTone::Success,
                            format!("已在系统浏览器打开本地预览：{}", info.shell_url),
                            cx,
                        );
                    }
                    Err(err) => {
                        app.set_local_toast(
                            NoticeTone::Error,
                            format!("无法打开产物预览：{err}"),
                            cx,
                        );
                    }
                    _ => {}
                });
            }
        })
        .detach();
    }

    pub fn submit_secret_for_request(
        &mut self,
        thread_id: String,
        request_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let value = Zeroizing::new(self.secret_input.read(cx).value().to_string());
        if value.trim().is_empty() {
            self.set_local_toast(NoticeTone::Warning, "请输入密钥内容", cx);
            return;
        }
        self.clear_secret_input(window, cx);
        let rx = self.bridge.dispatch_for_result(ClientAction::SubmitSecret {
            thread_id,
            request_id,
            value,
            // The engine picks the least exposing delivery the request offers.
            delivery: None,
        });
        // Never announce delivery before the engine reports the outcome.
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.recv().await {
                let _ = this.update(cx, |app, cx| match res {
                    Ok(_) => {
                        app.set_local_toast(NoticeTone::Success, "密钥已提交", cx);
                    }
                    Err(err) => {
                        app.set_local_toast(
                            NoticeTone::Error,
                            format!("密钥提交失败：{err}"),
                            cx,
                        );
                    }
                });
            }
        })
        .detach();
    }

    pub fn decline_secret_for_request(
        &mut self,
        thread_id: String,
        request_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // A value typed into the card is dropped as soon as the user refuses the request.
        self.clear_secret_input(window, cx);
        let rx = self.bridge.dispatch_for_result(ClientAction::DeclineSecret {
            thread_id,
            request_id,
        });
        // The card only changes once the engine reports the machine's answer.
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.recv().await {
                let _ = this.update(cx, |app, cx| match res {
                    Ok(_) => {
                        app.set_local_toast(NoticeTone::Info, "已拒绝提供密钥", cx);
                    }
                    Err(err) => {
                        app.set_local_toast(
                            NoticeTone::Error,
                            format!("拒绝密钥请求失败：{err}"),
                            cx,
                        );
                    }
                });
            }
        })
        .detach();
    }

    pub fn open_path_in_editor(&mut self, editor: EditorId, path: &str, cx: &mut Context<Self>) {
        let path_buf = std::path::PathBuf::from(path);
        match bosun_client_core::open_in_editor(editor, &path_buf, None) {
            Ok(()) => {
                self.set_local_toast(
                    NoticeTone::Success,
                    format!("已在 {} 中打开 {path}", editor.display_name()),
                    cx,
                );
            }
            Err(err) => {
                self.set_local_toast(
                    NoticeTone::Warning,
                    format!("打开编辑器失败（{}）：{err}", editor.display_name()),
                    cx,
                );
            }
        }
    }

    pub fn run_global_search(&mut self, query: String, cx: &mut Context<Self>) {
        let include_archived = self.search_include_archived;
        let rx = self.bridge.dispatch_for_result(ClientAction::SearchGlobal {
            query,
            include_archived,
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(ActionOutcome::SearchResults(hits))) = rx.recv().await {
                let _ = this.update(cx, |app, cx| {
                    app.search_hits = hits;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn apply_shortcut(
        &mut self,
        intent: ShortcutIntent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let outcome = resolve_shortcut(intent, &self.overlay_flags(), &self.state);
        match outcome {
            ShortcutOutcome::OpenView(view) => {
                self.close_popovers();
                self.command_palette_open = false;
                self.active_view = view;
                if view == AppView::NewThread {
                    self.composer_input
                        .update(cx, |input, cx| input.focus(window, cx));
                }
                cx.notify();
            }
            ShortcutOutcome::SetCommandPalette(open) => {
                self.close_popovers();
                self.command_palette_open = open;
                if open {
                    self.search_input
                        .update(cx, |input, cx| input.focus(window, cx));
                    let q = self.search_input.read(cx).value().to_string();
                    self.run_global_search(q, cx);
                }
                cx.notify();
            }
            ShortcutOutcome::CloseModalsAndPopovers => {
                self.close_popovers();
                self.command_palette_open = false;
                self.add_usage_source_modal_open = false;
                cx.notify();
            }
            ShortcutOutcome::JumpToAttention { thread_id, .. } => {
                self.select_thread(thread_id, window, cx);
            }
            ShortcutOutcome::NoOp => {}
        }
    }

    pub fn set_ui_shell_mode(
        &mut self,
        mode: UiShellMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if mode == UiShellMode::Web {
            if self.web_view.is_none() {
                if let Some(host) = &self.web_host {
                    match attach_desktop_webview(window, &host.mint_bootstrap_url(), SHARED_WEB_TOP_INSET_PX)
                    {
                        Ok(wv) => {
                            self.web_view = Some(wv);
                        }
                        Err(err) => {
                            self.set_local_toast(
                                NoticeTone::Warning,
                                format!("内嵌 WebView 不可用：{err}"),
                                cx,
                            );
                            return;
                        }
                    }
                } else {
                    return;
                }
            }
            if let Some(wv) = &self.web_view {
                wv.sync_frame(window, SHARED_WEB_TOP_INSET_PX);
                wv.set_visible(true);
            }
            self.ui_shell_mode = UiShellMode::Web;
        } else if cfg!(not(target_os = "macos")) {
            if let Some(wv) = &self.web_view {
                wv.set_visible(false);
            }
            self.ui_shell_mode = UiShellMode::Gpui;
        }
        cx.notify();
    }

    pub fn reload_shared_web_ui(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = &self.web_view {
            wv.reload();
            self.set_local_toast(NoticeTone::Info, "已刷新共享 Web UI", cx);
        }
    }

    pub fn decide_plan_for_request(
        &mut self,
        thread_id: String,
        request_id: String,
        decision: PlanDecision,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let feedback_raw = self.plan_feedback_input.read(cx).value().to_string();
        let feedback = if feedback_raw.trim().is_empty() {
            None
        } else {
            Some(feedback_raw)
        };
        self.plan_feedback_input
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.bridge.dispatch(ClientAction::DecidePlan {
            thread_id,
            request_id,
            decision,
            mode: None,
            feedback,
            steps: None,
            decisions: None,
        });
        cx.notify();
    }
}

impl Render for BosunApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.theme();

        if self.ui_shell_mode == UiShellMode::Web && self.web_view.is_some() {
            if let Some(wv) = &self.web_view {
                wv.sync_frame(window, SHARED_WEB_TOP_INSET_PX);
                wv.set_visible(true);
            }
            place_traffic_lights(window);

            return div()
                .id("bosun-root")
                .track_focus(&self.focus_handle)
                .size_full()
                .bg(theme.background)
                .text_color(theme.body)
                .on_action(|_: &QuitAppAction, _window, cx| {
                    cx.quit();
                });
        }

        if let Some(wv) = &self.web_view {
            wv.set_visible(false);
        }

        let main_shell = match self.active_view {
            AppView::Onboarding => self.render_onboarding(&theme, window, cx).into_any_element(),
            AppView::Settings => self.render_settings(&theme, window, cx).into_any_element(),
            _ => div()
                .flex()
                .flex_col()
                .size_full()
                .bg(theme.background)
                .child(
                    div()
                        .flex()
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .when(self.sidebar_open, |this| {
                            this.child(self.render_sidebar(&theme, window, cx))
                        })
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .flex_1()
                                .min_w_0()
                                .min_h_0()
                                .bg(theme.background)
                                .child(self.render_topbar(&theme, window, cx))
                                .child(
                                    div()
                                        .flex()
                                        .flex_1()
                                        .min_h_0()
                                        .w_full()
                                        .child(match self.active_view {
                                            AppView::Workspace => self
                                                .render_thread_view(&theme, window, cx)
                                                .into_any_element(),
                                            AppView::NewThread => self
                                                .render_new_thread(&theme, window, cx)
                                                .into_any_element(),
                                            AppView::Usage => self
                                                .render_usage_view(&theme, window, cx)
                                                .into_any_element(),
                                            AppView::Tasks => self
                                                .render_tasks_view(&theme, window, cx)
                                                .into_any_element(),
                                            AppView::Onboarding | AppView::Settings => {
                                                div().into_any_element()
                                            }
                                        })
                                        .when(
                                            self.split_open
                                                && self.active_view == AppView::Workspace,
                                            |this| {
                                                this.child(
                                                    self.render_split_panel(&theme, window, cx),
                                                )
                                            },
                                        ),
                                ),
                        ),
                )
                .child(self.render_statusbar(&theme, window, cx))
                .into_any_element(),
        };

        let active_toast = self
            .local_toast
            .clone()
            .or_else(|| self.state.toasts.last().map(|t| (t.tone, t.title.clone())));

        div()
            .id("bosun-root")
            .track_focus(&self.focus_handle)
            .relative()
            .size_full()
            .bg(theme.background)
            .text_color(theme.body)
            .on_action(cx.listener(|this, _: &NewThreadAction, window, cx| {
                this.apply_shortcut(ShortcutIntent::NewThread, window, cx);
            }))
            .on_action(
                cx.listener(|this, _: &ToggleCommandPaletteAction, window, cx| {
                    this.apply_shortcut(ShortcutIntent::ToggleCommandPalette, window, cx);
                }),
            )
            .on_action(cx.listener(|this, _: &OpenSettingsAction, window, cx| {
                this.apply_shortcut(ShortcutIntent::OpenSettings, window, cx);
            }))
            .on_action(cx.listener(|this, _: &NextAttentionAction, window, cx| {
                this.apply_shortcut(ShortcutIntent::NextAttention, window, cx);
            }))
            .on_action(cx.listener(|this, _: &DismissLayerAction, window, cx| {
                this.apply_shortcut(ShortcutIntent::DismissLayer, window, cx);
            }))
            .on_action(|_: &QuitAppAction, _window, cx| {
                cx.quit();
            })
            .child(main_shell)
            .when(self.quota_popover_open, |this| {
                this.child(self.render_quota_popover(&theme, window, cx))
            })
            .when(self.command_palette_open, |this| {
                this.child(self.render_command_palette(&theme, window, cx))
            })
            .when(self.add_usage_source_modal_open, |this| {
                this.child(self.render_add_usage_source_modal(&theme, window, cx))
            })
            .when_some(active_toast, |this, (tone, message)| {
                let (icon, color) = match tone {
                    NoticeTone::Success => (IconName::CircleCheck, theme.success_fg),
                    NoticeTone::Warning => (IconName::TriangleAlert, theme.warning_fg),
                    NoticeTone::Error => (IconName::CircleAlert, theme.danger),
                    NoticeTone::Info => (IconName::Info, theme.info_fg),
                };
                this.child(
                    div()
                        .absolute()
                        .bottom(px(44.))
                        .left_0()
                        .right_0()
                        .flex()
                        .justify_center()
                        .child(
                            div()
                                .id("bosun-toast")
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .px(px(14.))
                                .py(px(9.))
                                .rounded(px(12.))
                                .bg(theme.popover)
                                .border_1()
                                .border_color(theme.hairline)
                                .shadow(theme.popover_shadow())
                                .text_size(px(12.5))
                                .text_color(theme.title)
                                .child(lucide_icon(icon, px(16.), color))
                                .child(message)
                                .child(
                                    div()
                                        .id("dismiss-toast")
                                        .pl(px(6.))
                                        .cursor_pointer()
                                        .text_color(theme.helper)
                                        .child(lucide_icon(IconName::X, px(13.), theme.helper))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            // The local toast is rendered in front of engine
                                            // toasts: dismiss only the one on screen so an
                                            // unseen engine notice is not discarded with it.
                                            if this.local_toast.take().is_none()
                                                && let Some(last) = this.state.toasts.last()
                                            {
                                                this.bridge.dispatch(ClientAction::DismissToast {
                                                    toast_id: last.id.clone(),
                                                });
                                            }
                                            cx.notify();
                                        })),
                                ),
                        ),
                )
            })
    }
}
