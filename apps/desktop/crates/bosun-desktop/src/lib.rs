//! Bosun Native GPUI Desktop App library (`bosun-desktop`).
//! Exposes theme, launch configuration, runtime bridge, shared primitives, and `BosunApp` view.

#[cfg(feature = "gui")]
pub mod app;
#[cfg(feature = "gui")]
pub mod components;
pub mod app_log;
#[cfg(feature = "gui")]
pub mod app_window;
pub mod config;
pub mod first_copy;
mod page_storage;
mod voice_models;
pub mod quit;
pub mod runtime_bridge;
pub mod startup_problem;
#[cfg(feature = "gui")]
pub mod theme;
#[cfg(feature = "gui")]
pub mod views;
pub mod web_host;
#[cfg(feature = "gui")]
pub mod webview;
pub mod window_place;

#[cfg(feature = "gui")]
pub use app::{
    traffic_lights,
    BosunApp, CopyAction, CutAction, PasteAction, QuitAppAction, RedoAction, SelectAllAction, SwitchModelAction,
    UndoAction, bind_global_keys,
};
pub use config::{
    AppView, LaunchConfig, SettingsPage, ShortcutIntent, ShortcutOutcome, UiShellMode,
    hand_over, init_desktop_engine,
};
pub use runtime_bridge::RuntimeBridge;
#[cfg(feature = "gui")]
pub use theme::{BosunTheme, sync_gpui_component_theme};
pub use web_host::{DesktopWebHost, resolve_web_dist_dir};

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_client_core::bosun_protocol::RuntimeId;
    use bosun_client_core::{
        ActionOutcome, ClientAction, ClientEngine, ThemeMode, UsageChartStyle, visible_runtimes,
    };
    use config::{UiOverlayFlags, has_low_quota_warning, resolve_shortcut, selectable_runtimes};
    #[cfg(feature = "gui")]
    use gpui::{Hsla, rgb, rgba};

    #[cfg(feature = "gui")]
    #[test]
    fn theme_tokens_match_theme_json_for_light_and_dark() {
        let light = BosunTheme::light();
        let dark = BosunTheme::dark();

        assert!(!light.is_dark);
        assert!(dark.is_dark);

        assert_eq!(light.background, Hsla::from(rgb(0xfbfaf9)));
        assert_eq!(light.background_medium, Hsla::from(rgb(0xf6f0ec)));
        assert_eq!(light.surface, Hsla::from(rgb(0xffffff)));
        assert_eq!(light.primary, Hsla::from(rgb(0x1d1d1c)));
        assert_eq!(light.title, Hsla::from(rgb(0x161616)));
        assert_eq!(light.hairline, Hsla::from(rgba(0x60200010)));
        assert_eq!(light.border, Hsla::from(rgba(0x49150031)));
        assert_eq!(light.series_claude, Hsla::from(rgb(0xeb6834)));
        assert_eq!(light.series_codex, Hsla::from(rgb(0x2a78d6)));
        assert_eq!(light.series_agy, Hsla::from(rgb(0xd6409f)));
        assert_eq!(light.terminal_bg, Hsla::from(rgb(0x282c34)));

        assert_eq!(dark.background, Hsla::from(rgb(0x1d1d1c)));
        assert_eq!(dark.background_medium, Hsla::from(rgb(0x161616)));
        assert_eq!(dark.surface, Hsla::from(rgb(0x242321)));
        assert_eq!(dark.surface_strong, Hsla::from(rgb(0x333130)));
        assert_eq!(dark.primary, Hsla::from(rgb(0xfaf7f7)));
        assert_eq!(dark.title, Hsla::from(rgb(0xe5dcd9)));
        assert_eq!(dark.hairline, Hsla::from(rgba(0xffdcc61f)));
        assert_eq!(dark.border, Hsla::from(rgba(0xffe8dc38)));
        assert_eq!(dark.danger, Hsla::from(rgb(0xf76e66)));

        assert_eq!(BosunTheme::for_mode(ThemeMode::System, true), dark);
        assert_eq!(BosunTheme::for_mode(ThemeMode::System, false), light);
        assert_eq!(BosunTheme::for_mode(ThemeMode::Light, true), light);
        assert_eq!(BosunTheme::for_mode(ThemeMode::Dark, false), dark);
    }

    #[test]
    fn cli_launch_config_parses_flags_and_env() {
        let cfg = LaunchConfig::from_args(
            [
                "bosun-desktop",
                "--demo",
                "--theme",
                "dark",
                "--view",
                "usage",
                "--skip-onboarding",
            ],
            Some("wss://env.relay.example/v0/ws".into()),
        );
        assert!(cfg.demo);
        assert_eq!(cfg.theme_override, Some(ThemeMode::Dark));
        assert_eq!(cfg.initial_view, Some(AppView::Usage));
        assert!(cfg.skip_onboarding);
        assert_eq!(
            cfg.relay_url.as_deref(),
            Some("wss://env.relay.example/v0/ws")
        );

        let override_relay = LaunchConfig::from_args(
            ["bosun-desktop", "--relay=wss://cli.relay/ws", "--view=settings"],
            Some("wss://env.relay.example/v0/ws".into()),
        );
        assert_eq!(override_relay.relay_url.as_deref(), Some("wss://cli.relay/ws"));
        assert_eq!(override_relay.initial_view, Some(AppView::Settings));
    }

    #[test]
    fn runtime_visibility_excludes_logged_out_and_disabled() {
        let engine = ClientEngine::new_demo();
        let state = engine.state();

        // Demo MacBook has Claude (ready), Codex (ready), Agy (logged_out -> hidden)
        let mac = &state.machines[0];
        let mac_visible: Vec<RuntimeId> =
            selectable_runtimes(mac).into_iter().map(|r| r.id).collect();
        assert_eq!(mac_visible, vec![RuntimeId::Claude, RuntimeId::Codex]);
        assert!(!mac_visible.contains(&RuntimeId::Agy));

        // Demo Linux box has Claude (ready), Codex (disabled -> hidden)
        let linux = &state.machines[1];
        let linux_visible: Vec<RuntimeId> =
            selectable_runtimes(linux).into_iter().map(|r| r.id).collect();
        assert_eq!(linux_visible, vec![RuntimeId::Claude]);
    }

    #[test]
    fn shortcut_routing_respects_overlays_and_attention() {
        let engine = ClientEngine::new_demo();
        let state = engine.state();
        assert!(has_low_quota_warning(&state));

        let base_flags = UiOverlayFlags {
            command_palette_open: false,
            add_usage_source_modal_open: false,
            model_picker_open: false,
            permission_picker_open: false,
            machine_picker_open: false,
            quota_popover_open: false,
            active_view: AppView::Workspace,
        };

        assert_eq!(
            resolve_shortcut(ShortcutIntent::NewThread, &base_flags, &state),
            ShortcutOutcome::OpenView(AppView::NewThread)
        );
        assert_eq!(
            resolve_shortcut(ShortcutIntent::ToggleCommandPalette, &base_flags, &state),
            ShortcutOutcome::SetCommandPalette(true)
        );
        assert_eq!(
            resolve_shortcut(ShortcutIntent::OpenSettings, &base_flags, &state),
            ShortcutOutcome::OpenView(AppView::Settings)
        );

        match resolve_shortcut(ShortcutIntent::NextAttention, &base_flags, &state) {
            ShortcutOutcome::JumpToAttention {
                thread_id,
                request_id,
            } => {
                assert_eq!(thread_id, state.attention[0].thread_id);
                assert_eq!(request_id, state.attention[0].request_id);
            }
            other => panic!("expected JumpToAttention, got {other:?}"),
        }

        let mut modal_flags = base_flags.clone();
        modal_flags.model_picker_open = true;
        assert_eq!(
            resolve_shortcut(ShortcutIntent::DismissLayer, &modal_flags, &state),
            ShortcutOutcome::CloseModalsAndPopovers
        );

        let mut settings_flags = base_flags;
        settings_flags.active_view = AppView::Settings;
        assert_eq!(
            resolve_shortcut(ShortcutIntent::DismissLayer, &settings_flags, &state),
            ShortcutOutcome::OpenView(AppView::Workspace)
        );
    }

    #[test]
    fn runtime_bridge_dispatches_settings_onboarding_and_artifact_host() {
        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine.clone()).expect("build Tokio runtime bridge");

        // 1. Toggle runtime enabled and confirm state propagates cleanly
        let rx_rt = bridge.dispatch_for_result(ClientAction::SetRuntimeEnabled {
            machine_id: "dev_demo_macbook_0000000001".into(),
            runtime: RuntimeId::Codex,
            enabled: false,
        });
        assert!(rx_rt.recv_blocking().unwrap().is_ok());
        let state = engine.state();
        let visible_ids: Vec<RuntimeId> = visible_runtimes(&state.machines[0])
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(visible_ids, vec![RuntimeId::Claude]);

        // 2. Theme and chart style settings transitions
        let rx_theme = bridge.dispatch_for_result(ClientAction::SetThemeMode(ThemeMode::Dark));
        assert!(rx_theme.recv_blocking().unwrap().is_ok());
        let rx_chart = bridge
            .dispatch_for_result(ClientAction::SetUsageChartStyle(UsageChartStyle::Stacked));
        assert!(rx_chart.recv_blocking().unwrap().is_ok());
        let updated = engine.state();
        assert_eq!(updated.theme_mode, ThemeMode::Dark);
        assert_eq!(updated.usage_chart_style, UsageChartStyle::Stacked);

        // 3. Complete onboarding
        let rx_onb = bridge.dispatch_for_result(ClientAction::CompleteOnboarding);
        assert!(rx_onb.recv_blocking().unwrap().is_ok());
        assert!(engine.state().onboarding_completed);

        // 4. Artifact loopback serving (open_browser: false in headless unit test)
        let rx_art = bridge.dispatch_for_result(ClientAction::OpenArtifact {
            thread_id: "thr_gpui_migration".into(),
            artifact_id: "art_perf_report".into(),
            open_browser: false,
        });
        match rx_art.recv_blocking().unwrap().expect("artifact open") {
            ActionOutcome::ArtifactOpened(info) => {
                assert!(info.shell_url.starts_with("http://127.0.0.1:"));
                assert!(info.content_url.starts_with("http://127.0.0.1:"));
            }
            other => panic!("expected ArtifactOpened, got {other:?}"),
        }
    }

    #[test]
    fn settings_search_filters_pages_cleanly() {
        let matched: Vec<SettingsPage> = SettingsPage::ALL
            .into_iter()
            .filter(|p| p.matches_query("泳道"))
            .collect();
        assert_eq!(matched, vec![SettingsPage::UsageSources]);

        let rt_matched: Vec<SettingsPage> = SettingsPage::ALL
            .into_iter()
            .filter(|p| p.matches_query("claude"))
            .collect();
        assert_eq!(rt_matched, vec![SettingsPage::Runtimes]);
    }
}
