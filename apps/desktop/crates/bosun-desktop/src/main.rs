//! Native Desktop entrypoint for `bosun-desktop` (macOS & Linux).
//!
//! Launches a local-only, token-authenticated loopback host (`DesktopWebHost`) serving Bosun's
//! ONE shared Web UI (`apps/web/dist`) full-bleed inside a native macOS `WKWebView` attached to
//! the native window, alongside system-browser Artifact previews (`ArtifactHost`).

use bosun_client_core::{AuthState, ClientAction};
use bosun_desktop::{
    BosunApp, CopyAction, CutAction, DesktopWebHost, LaunchConfig, PasteAction, QuitAppAction,
    RedoAction, RuntimeBridge, SelectAllAction, SwitchModelAction, UndoAction, bind_global_keys, hand_over, init_desktop_engine,
    app_log, app_window, first_copy, quit, resolve_web_dist_dir, startup_problem, traffic_lights, webview,
    window_place::{Keeper, Rect, Screen, WindowPlace},
};
use gpui::{
    App, AppContext, Bounds, Menu, MenuItem, OsAction, Pixels, PlatformDisplay, TaskExt, TitlebarOptions, WindowBounds,
    WindowOptions, point, px, size,
};
use gpui_component::Root;
use gpui_kit_assets::AllAssets;
use gpui_platform::application;

fn main() {
    let config = LaunchConfig::from_args_and_env(
        std::env::args(),
        std::env::var("BOSUN_CLIENT_RELAY_URL").ok(),
        std::env::var("BOSUN_CLIENT_DATA_DIR").ok(),
        std::env::var("BOSUN_CLIENT_ACCOUNT_ID").ok(),
        std::env::var("BOSUN_CLIENT_CREDENTIAL_KEY_FILE").ok(),
    );
    if config.hand_over {
        std::process::exit(i32::from(!hand_over(&config)));
    }
    if let Some(dir) = config.persistent_data_dir() {
        app_log::start(&dir);
    }
    let shown_by_first_copy = || config.persistent_data_dir().is_some_and(|dir| first_copy::show(&dir));
    if shown_by_first_copy() {
        return;
    }
    let (engine, should_auto_connect) = loop {
        match init_desktop_engine(&config) {
            Ok(opened) => break opened,
            // The other copy may have been starting too.
            Err(_) if shown_by_first_copy() => return,
            Err(err) if startup_problem::ask_again(&startup_problem::explain(&err)) => {}
            Err(_) => std::process::exit(1),
        }
    };
    let other_copies = config.persistent_data_dir().and_then(|dir| {
        first_copy::listen(&dir).inspect_err(|err| tracing::warn!("another copy can't show this window: {err}")).ok()
    });
    let bridge = RuntimeBridge::new(engine.clone()).expect("failed to start Bosun Tokio runtime");

    if should_auto_connect {
        let relay_url = engine.state().settings.relay_url.clone();
        if let Err(err) = bridge.block_on(engine.dispatch(ClientAction::ConnectLiveRelay {
            relay_url,
        })) {
            tracing::warn!("failed to initiate live relay auto-connect: {err}");
        }
    } else if !config.offline
        && !config.demo
        && matches!(engine.state().auth_state, AuthState::LocalOnly)
    {
        // Starting the daemon takes a moment, and the window does not wait for it.
        bridge.resume_local_use();
    }
    if !config.offline && !config.demo {
        bridge.watch_local_machine();
    }

    #[cfg(target_os = "macos")]
    let web_host = {
        let Some(dist_dir) = resolve_web_dist_dir(config.web_dist_dir.as_deref()) else {
            // Expected at Contents/Resources/web-dist/index.html or --web-dist.
            startup_problem::ask_again("这个 Bosun 不完整，缺少界面文件。请重新安装。");
            std::process::exit(1);
        };
        loop {
            match DesktopWebHost::start_with_data(&bridge, dist_dir.clone(), config.persistent_data_dir()) {
                Ok(host) => {
                    if config.print_web_url {
                        // A single-use link: the bare origin serves no bridge without it.
                        println!("BOSUN_DESKTOP_WEB_URL={}", host.mint_bootstrap_url());
                    }
                    break Some(host);
                }
                Err(err) if startup_problem::ask_again(&format!("Bosun 的界面没有启动，可以重试。\n\n{err}")) => {}
                Err(_) => std::process::exit(1),
            }
        }
    };

    #[cfg(not(target_os = "macos"))]
    let web_host = resolve_web_dist_dir(config.web_dist_dir.as_deref()).and_then(|dist_dir| {
        match DesktopWebHost::start_with_data(&bridge, dist_dir, config.persistent_data_dir()) {
            Ok(host) => {
                if config.print_web_url {
                    // A single-use link: the bare origin serves no bridge without it.
                    println!("BOSUN_DESKTOP_WEB_URL={}", host.mint_bootstrap_url());
                }
                Some(host)
            }
            Err(err) => {
                eprintln!("Bosun Desktop failed to start local Web UI host: {err}");
                None
            }
        }
    });

    let app = application().with_assets(AllAssets);
    app.on_reopen(|cx| cx.spawn(async move |cx| app_window::show(cx).await).detach());
    app.run(move |cx: &mut App| {
        cx.spawn(async move |cx| {
            quit::asked().await;
            let _ = cx.update(|cx| cx.quit());
        })
        .detach();
        if let Some(other_copies) = other_copies {
            cx.spawn(async move |cx| {
                while let Ok(request) = other_copies.recv().await {
                    app_window::show(cx).await;
                    request.shown();
                }
            })
            .detach();
        }
        gpui_component::init(cx);
        bind_global_keys(cx);
        cx.on_action(|_: &QuitAppAction, cx| {
            cx.quit();
        });
        cx.on_action(|_: &UndoAction, _| {
            webview::dispatch_edit_action(webview::EditAction::Undo);
        });
        cx.on_action(|_: &RedoAction, _| {
            webview::dispatch_edit_action(webview::EditAction::Redo);
        });
        cx.on_action(|_: &CutAction, _| {
            webview::dispatch_edit_action(webview::EditAction::Cut);
        });
        cx.on_action(|_: &CopyAction, _| {
            webview::dispatch_edit_action(webview::EditAction::Copy);
        });
        cx.on_action(|_: &PasteAction, _| {
            webview::dispatch_edit_action(webview::EditAction::Paste);
        });
        cx.on_action(|_: &SelectAllAction, _| {
            webview::dispatch_edit_action(webview::EditAction::SelectAll);
        });
        cx.on_action(|_: &SwitchModelAction, _| webview::press_command_period());
        cx.set_menus(vec![
            Menu {
                name: "Bosun".into(),
                items: vec![MenuItem::action("Quit Bosun", QuitAppAction)],
                disabled: false,
            },
            Menu {
                name: "Edit".into(),
                items: vec![
                    MenuItem::os_action("Undo", UndoAction, OsAction::Undo),
                    MenuItem::os_action("Redo", RedoAction, OsAction::Redo),
                    MenuItem::separator(),
                    MenuItem::os_action("Cut", CutAction, OsAction::Cut),
                    MenuItem::os_action("Copy", CopyAction, OsAction::Copy),
                    MenuItem::os_action("Paste", PasteAction, OsAction::Paste),
                    MenuItem::os_action("Select All", SelectAllAction, OsAction::SelectAll),
                ],
                disabled: false,
            },
            Menu {
                name: "Chat".into(),
                items: vec![MenuItem::action("Switch Model", SwitchModelAction)],
                disabled: false,
            },
        ]);

        const SMALLEST: (f32, f32) = (960., 600.);
        let place_dir = config.persistent_data_dir();
        let mut displays = cx.displays();
        let main_display = cx.primary_display().map(|display| display.id());
        displays.sort_by_key(|display| Some(display.id()) != main_display);
        let screens: Vec<Screen> = displays
            .iter()
            .map(|display| Screen { id: screen_id(display.as_ref()), rect: rect_of(display.visible_bounds()) })
            .collect();
        let place = place_dir.as_deref().and_then(|dir| WindowPlace::load(dir, &screens, SMALLEST));
        let display_id = place.as_ref().map(|(_, screen)| displays[*screen].id());
        let window_bounds = match place {
            Some((WindowPlace { rect: Rect { x, y, width, height }, maximized, fullscreen, .. }, _)) => {
                let bounds = Bounds::new(point(px(x), px(y)), size(px(width), px(height)));
                match (fullscreen, maximized) {
                    (true, _) => WindowBounds::Fullscreen(bounds),
                    (_, true) => WindowBounds::Maximized(bounds),
                    _ => WindowBounds::Windowed(bounds),
                }
            }
            None => WindowBounds::centered(None, size(px(1440.), px(900.)), cx),
        };
        let places = place_dir.map(Keeper::start);
        if let Some(places) = places.clone() {
            cx.on_app_quit(move |_| {
                places.write();
                async {}
            })
            .detach();
        }
        let options = WindowOptions {
            window_bounds: Some(window_bounds),
            display_id,
            window_min_size: Some(size(px(SMALLEST.0), px(SMALLEST.1))),
            titlebar: Some(TitlebarOptions {
                title: Some("Bosun".into()),
                appears_transparent: true,
                traffic_light_position: Some(traffic_lights()),
            }),
            app_id: Some("dev.bosun.client".into()),
            ..Default::default()
        };

        let engine_for_win = engine.clone();
        let bridge_for_win = bridge.clone();
        let config_for_win = config.clone();
        let web_host_for_win = web_host.clone();

        cx.open_window(options, move |window, cx| {
            let app_view = cx.new(|cx| {
                if let Some(places) = places {
                    cx.observe_window_bounds(window, move |_, window, cx| {
                        let bounds = window.window_bounds();
                        places.moved(WindowPlace {
                            screen: window.display(cx).and_then(|display| screen_id(display.as_ref())),
                            rect: rect_of(bounds.get_bounds()),
                            maximized: matches!(bounds, WindowBounds::Maximized(_)),
                            fullscreen: matches!(bounds, WindowBounds::Fullscreen(_)),
                        });
                    })
                    .detach();
                }
                BosunApp::new(
                    engine_for_win,
                    bridge_for_win,
                    config_for_win,
                    web_host_for_win,
                    window,
                    cx,
                )
            });
            cx.new(|cx| Root::new(app_view, window, cx))
        })
        .detach_and_log_err(cx);

        cx.activate(true);
    });
}

fn screen_id(display: &dyn PlatformDisplay) -> Option<String> {
    display.uuid().ok().map(|id| id.to_string())
}

fn rect_of(bounds: Bounds<Pixels>) -> Rect {
    Rect {
        x: f32::from(bounds.origin.x),
        y: f32::from(bounds.origin.y),
        width: f32::from(bounds.size.width),
        height: f32::from(bounds.size.height),
    }
}
