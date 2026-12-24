//! ChatGPT-Desktop-inspired Settings view strictly following `bosun-uxui/04-settings.md`.
//! Left grouped nav (4 groups, 9 pages) + real-time search + `← 返回应用` (`Esc`).
//! Right open 700px content column with `1px hairline` row dividers (no nested form boxes),
//! plus a lightweight 440px Modal for `添加来源`.

use bosun_client_core::bosun_protocol::RuntimeId;
use bosun_client_core::{
    AuthState, ClientAction, ConnectionState, NoticeTone, ThemeMode, UsageChartStyle,
};
use gpui::{
    ClipboardItem, Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_component::input::Input;
use gpui_kit_assets::IconName;

use crate::app::{BosunApp, CustomUsageSource};
use crate::components::{
    bosun_switch, hairline_h, lucide_icon, neutral_chip, primary_button, secondary_button,
    segmented_item, segmented_track, status_dot,
};
use crate::config::{AppView, SettingsPage, runtime_login_command, runtime_short_label};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_settings(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let query = self.settings_search.clone();
        let hover_weak = theme.fill_weak;

        // Build 4-group left nav filtered by live search
        let groups = ["账号", "Agent 与环境", "应用", "数据与工具"];
        let mut nav_sections = Vec::new();
        for grp in groups {
            let pages: Vec<SettingsPage> = SettingsPage::ALL
                .into_iter()
                .filter(|p| p.group() == grp && p.matches_query(&query))
                .collect();
            if pages.is_empty() {
                continue;
            }
            let mut grp_col = div().flex().flex_col().gap(px(2.)).child(
                div()
                    .px(px(10.))
                    .pt(px(8.))
                    .pb(px(4.))
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.helper)
                    .child(grp),
            );
            for page in pages {
                let active = self.settings_page == page;
                grp_col = grp_col.child(
                    div()
                        .id(ElementId::Name(format!("set-nav-{page:?}").into()))
                        .flex()
                        .items_center()
                        .h(px(32.))
                        .px(px(10.))
                        .rounded(px(8.))
                        .cursor_pointer()
                        .when(active, |d| {
                            d.bg(theme.fill)
                                .text_color(theme.title)
                                .font_weight(FontWeight::MEDIUM)
                        })
                        .when(!active, |d| {
                            d.text_color(theme.subtitle)
                                .hover(move |s| s.bg(hover_weak))
                        })
                        .text_size(px(13.))
                        .child(page.title())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.settings_page = page;
                            cx.notify();
                        })),
                );
            }
            nav_sections.push(grp_col);
        }

        let page_content = match self.settings_page {
            SettingsPage::Account => self.render_settings_account(theme, cx).into_any_element(),
            SettingsPage::Runtimes => self.render_settings_runtimes(theme, cx).into_any_element(),
            SettingsPage::Machines => self.render_settings_machines(theme, cx).into_any_element(),
            SettingsPage::Projects => self.render_settings_projects(theme, cx).into_any_element(),
            SettingsPage::PermissionsMcp => {
                self.render_settings_permissions_mcp(theme, cx).into_any_element()
            }
            SettingsPage::GeneralAppearance => {
                self.render_settings_general(theme, cx).into_any_element()
            }
            SettingsPage::ChatNotifications => {
                self.render_settings_chat(theme, cx).into_any_element()
            }
            SettingsPage::UsageSources => {
                self.render_settings_usage_sources(theme, cx).into_any_element()
            }
            SettingsPage::PrivacyStorageImport => {
                self.render_settings_privacy(theme).into_any_element()
            }
        };

        div()
            .flex()
            .size_full()
            .bg(theme.background)
            // Left grouped nav rail (244px)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .w(px(244.))
                    .h_full()
                    .flex_shrink_0()
                    .bg(theme.background_medium)
                    .border_r_1()
                    .border_color(theme.hairline)
                    .pt(px(44.))
                    .px(px(12.))
                    .pb(px(16.))
                    .gap(px(10.))
                    .child(
                        div()
                            .id("settings-back-to-app")
                            .flex()
                            .items_center()
                            .justify_between()
                            .h(px(32.))
                            .px(px(10.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_weak))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("← 返回应用"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(theme.helper)
                                    .child("Esc"),
                            )
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.active_view = AppView::Workspace;
                                cx.notify();
                            })),
                    )
                    .child(Input::new(&self.settings_search_input))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .gap(px(4.))
                            .children(nav_sections),
                    ),
            )
            // Right open 700px content column (no outer nested card frame!)
            .child(
                div()
                    .id("settings-content-scroll")
                    .flex()
                    .flex_col()
                    .items_center()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.settings_scroll)
                    .px(px(40.))
                    .py(px(44.))
                    .child(div().w_full().max_w(px(700.)).child(page_content)),
            )
    }

    fn render_settings_account(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let auth_desc = match &self.state.auth_state {
            AuthState::SignedIn {
                email, device_id, ..
            } => format!("已登录 {email} · 设备 {device_id}"),
            AuthState::LocalOnly => "当前处于本地模式（未绑定云端中继账号）".to_owned(),
            AuthState::SignedOut => "未登录".to_owned(),
        };
        let conn_desc = match &self.state.connection_state {
            ConnectionState::Connected => "已加密连接实时中继",
            ConnectionState::Connecting => "正在握手连接中继...",
            ConnectionState::Reconnecting { .. } => "中继断开，正在自动重连",
            ConnectionState::Demo => "交互演示模式（所有核心动作本地实时响应）",
            ConnectionState::Disconnected => "未连接中继",
        };

        div()
            .flex()
            .flex_col()
            .gap(px(24.))
            .child(page_header("账号与设备", &auth_desc, theme))
            .child(setting_row(
                "当前连接状态",
                conn_desc,
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(secondary_button(
                        "set-switch-demo",
                        "切换演示模式",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.bridge.dispatch(ClientAction::SwitchToDemo);
                            this.set_local_toast(NoticeTone::Info, "已切换为本地交互演示模式", cx);
                        }),
                    ))
                    .child(secondary_button(
                        "set-open-onboarding",
                        "重新打开引导",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.onboarding_step = 1;
                            this.active_view = AppView::Onboarding;
                            cx.notify();
                        }),
                    )),
                theme,
            ))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .pb(px(16.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("连接实时加密中继"),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(div().flex_1().child(Input::new(&self.relay_url_input)))
                            .child(primary_button(
                                "set-connect-relay-btn",
                                "连接中继",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    let url = this.relay_url_input.read(cx).value().to_string();
                                    this.bridge.dispatch(ClientAction::ConnectLiveRelay {
                                        relay_url: url.clone(),
                                    });
                                    this.set_local_toast(
                                        NoticeTone::Info,
                                        format!("正在连接中继：{url}"),
                                        cx,
                                    );
                                }),
                            )),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .pb(px(16.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("邮箱验证码登录"),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(div().flex_1().child(Input::new(&self.account_email_input)))
                            .child(div().w(px(130.)).child(Input::new(&self.account_otp_input)))
                            .child(primary_button(
                                "set-otp-signin-btn",
                                "登录",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    let email =
                                        this.account_email_input.read(cx).value().to_string();
                                    let otp = this.account_otp_input.read(cx).value().to_string();
                                    if email.trim().is_empty() || otp.trim().is_empty() {
                                        this.set_local_toast(
                                            NoticeTone::Warning,
                                            "请输入邮箱和验证码",
                                            cx,
                                        );
                                        return;
                                    }
                                    let account_url = this.state.settings.account_url.clone();
                                    this.bridge.dispatch(ClientAction::SignInEmailOtp {
                                        account_url,
                                        email,
                                        otp,
                                    });
                                }),
                            )),
                    ),
            )
    }

    fn render_settings_runtimes(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut machine_tabs = segmented_track(theme);
        for m in &self.state.machines {
            let mid = m.id.clone();
            let active = self.settings_runtime_machine_id == mid;
            machine_tabs = machine_tabs.child(segmented_item(
                ElementId::Name(format!("set-rt-m-{mid}").into()),
                m.name.clone(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.settings_runtime_machine_id = mid.clone();
                    cx.notify();
                }),
            ));
        }

        let machine = self
            .state
            .machines
            .iter()
            .find(|m| m.id == self.settings_runtime_machine_id)
            .or_else(|| self.state.machines.first())
            .cloned();

        let mid = machine.as_ref().map(|m| m.id.clone()).unwrap_or_default();
        let runtimes = machine.map(|m| m.runtimes).unwrap_or_default();

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "运行时",
                "只有已开启且已登录的运行时，才会出现在首页和模型选择器中。",
                theme,
            ))
            .when(self.state.machines.len() > 1, |this| {
                this.child(div().flex().child(machine_tabs))
            })
            .children(runtimes.into_iter().map(|rt| {
                let rt_id = rt.id;
                let next_enabled = !rt.enabled;
                let signed_in = rt.is_signed_in();
                let mid_sw = mid.clone();
                let help_key = format!("set-{mid}-{}", rt_id.as_str());
                let help_open = self.expanded_login_help.contains(&help_key);
                let login_cmd = runtime_login_command(rt_id);

                let (dot_color, status_text) = if !rt.installed {
                    (theme.helper, "未安装")
                } else if rt.is_signed_in() && rt.healthy {
                    (theme.success, "已登录 · 就绪")
                } else if !rt.is_signed_in() {
                    (theme.warning, "未登录（不会出现在选择器中）")
                } else {
                    (theme.danger, "异常")
                };

                let detail = rt
                    .version
                    .as_deref()
                    .map(|v| format!("{status_text} · v{v}"))
                    .unwrap_or_else(|| status_text.to_owned());

                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .pb(px(14.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(12.))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(3.))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(8.))
                                            .child(status_dot(theme.runtime_color(rt_id), px(7.)))
                                            .child(
                                                div()
                                                    .text_size(px(14.))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme.title)
                                                    .child(rt.display_name),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .child(status_dot(dot_color, px(6.)))
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .text_color(theme.description)
                                                    .child(detail),
                                            ),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.))
                                    .child({
                                        let hk = help_key.clone();
                                        secondary_button(
                                            ElementId::Name(
                                                format!("set-rt-help-{}", rt_id.as_str()).into(),
                                            ),
                                            if signed_in { "详情" } else { "登录命令" },
                                            theme,
                                            cx.listener(move |this, _, _, cx| {
                                                if !this.expanded_login_help.remove(&hk) {
                                                    this.expanded_login_help.insert(hk.clone());
                                                }
                                                cx.notify();
                                            }),
                                        )
                                    })
                                    .child(bosun_switch(
                                        ElementId::Name(
                                            format!("set-rt-sw-{mid}-{}", rt_id.as_str()).into(),
                                        ),
                                        rt.enabled,
                                        theme,
                                        cx.listener(move |this, _, _, _| {
                                            this.bridge.dispatch(ClientAction::SetRuntimeEnabled {
                                                machine_id: mid_sw.clone(),
                                                runtime: rt_id,
                                                enabled: next_enabled,
                                            });
                                        }),
                                    )),
                            ),
                    )
                    .when(help_open, |el| {
                        let cmd_copy = login_cmd.to_owned();
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .px(px(12.))
                                .py(px(8.))
                                .rounded(px(8.))
                                .bg(theme.background_medium)
                                .child(
                                    div()
                                        .font_family("Menlo")
                                        .text_size(px(12.))
                                        .text_color(theme.code_fg)
                                        .child(format!("$ {login_cmd}")),
                                )
                                .child(secondary_button(
                                    ElementId::Name(
                                        format!("set-rt-copy-{}", rt_id.as_str()).into(),
                                    ),
                                    "复制",
                                    theme,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            cmd_copy.clone(),
                                        ));
                                        this.set_local_toast(
                                            NoticeTone::Info,
                                            format!("已复制：{cmd_copy}"),
                                            cx,
                                        );
                                    }),
                                )),
                        )
                    })
            }))
    }

    fn render_settings_machines(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let keep_awake = self.keep_awake_active;
        let auto_clean = self.auto_clean_worktrees;
        let lan_direct = self.lan_direct_enabled;

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "机器与服务",
                "管理本机 bosund 守护进程、多机在线状态与电源策略（运行时开关请在「运行时」页配置）。",
                theme,
            ))
            .child(setting_row(
                "本机 bosund 服务",
                if self.state.settings.local_daemon_running {
                    "本机守护进程正在运行，已准备好执行本地任务"
                } else {
                    "未检测到运行中的本机守护进程"
                },
                secondary_button(
                    "set-start-daemon",
                    if self.state.settings.local_daemon_running {
                        "重新检测"
                    } else {
                        "启动守护进程"
                    },
                    theme,
                    cx.listener(|this, _, _, cx| {
                        this.bridge.dispatch(ClientAction::StartLocalDaemon);
                        this.set_local_toast(NoticeTone::Info, "已尝试启动/探测本机 bosund", cx);
                    }),
                ),
                theme,
            ))
            .child(setting_row(
                "任务运行期间防止系统休眠",
                "在有活跃 Agent 任务运行时申请系统电源保持（IOKit Keep-Awake）",
                bosun_switch(
                    "set-keep-awake",
                    keep_awake,
                    theme,
                    cx.listener(move |this, _, _, cx| {
                        this.toggle_keep_awake(!keep_awake, cx);
                    }),
                ),
                theme,
            ))
            .child(setting_row(
                "自动清理已完成工作树",
                "线程归档 7 天后清理孤立的 Git worktree 目录",
                bosun_switch(
                    "set-auto-clean",
                    auto_clean,
                    theme,
                    cx.listener(move |this, _, _, cx| {
                        this.auto_clean_worktrees = !auto_clean;
                        cx.notify();
                    }),
                ),
                theme,
            ))
            .child(setting_row(
                "局域网直连（TLS Pinning）",
                "同一局域网内优先通过证书固定直连机器，降低终端与流式延迟",
                bosun_switch(
                    "set-lan-direct",
                    lan_direct,
                    theme,
                    cx.listener(move |this, _, _, cx| {
                        this.lan_direct_enabled = !lan_direct;
                        cx.notify();
                    }),
                ),
                theme,
            ))
            .children(self.state.machines.iter().map(|m| {
                setting_row(
                    &m.name,
                    &format!(
                        "{} · {} · {} 个活跃任务",
                        m.platform,
                        if m.online { "在线" } else { "离线" },
                        m.active_runs
                    ),
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .child(status_dot(
                            if m.online { theme.success } else { theme.helper },
                            px(6.),
                        ))
                        .child(
                            div()
                                .text_size(px(12.))
                                .text_color(theme.description)
                                .child(if m.is_local { "本机" } else { "远程" }),
                        ),
                    theme,
                )
            }))
    }

    fn render_settings_projects(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let preferred_ed = self
            .state
            .settings
            .preferred_editor
            .unwrap_or(bosun_client_core::EditorId::Cursor);

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "项目与工作区",
                "已注册的 Git 仓库与工作目录，可直接在本地代码编辑器中打开。",
                theme,
            ))
            .children(self.state.projects.iter().cloned().map(|proj| {
                let p_path = proj.path.clone();
                setting_row(
                    &proj.name,
                    &format!(
                        "{} · 分支 {}",
                        proj.path,
                        proj.branch.as_deref().unwrap_or("-")
                    ),
                    secondary_button(
                        ElementId::Name(format!("set-proj-open-{}", proj.id).into()),
                        format!("在 {} 打开", preferred_ed.display_name()),
                        theme,
                        cx.listener(move |this, _, _, cx| {
                            this.open_path_in_editor(preferred_ed, &p_path, cx);
                        }),
                    ),
                    theme,
                )
            }))
    }

    fn render_settings_permissions_mcp(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut sub_tabs = segmented_track(theme);
        for (idx, label) in [(0u8, "审批规则"), (1u8, "MCP 服务器")] {
            sub_tabs = sub_tabs.child(segmented_item(
                ElementId::Name(format!("set-perm-sub-{idx}").into()),
                label,
                self.settings_permissions_subtab == idx,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.settings_permissions_subtab = idx;
                    cx.notify();
                }),
            ));
        }

        let rows = self
            .mcp_policies
            .iter()
            .enumerate()
            .map(|(idx, (server, tool, policy))| {
                let mut seg = segmented_track(theme);
                for (val, label) in [(0u8, "允许"), (1u8, "询问"), (2u8, "拒绝")] {
                    seg = seg.child(segmented_item(
                        ElementId::Name(format!("mcp-pol-{idx}-{val}").into()),
                        label,
                        *policy == val,
                        theme,
                        cx.listener(move |this, _, _, cx| {
                            if let Some(entry) = this.mcp_policies.get_mut(idx) {
                                entry.2 = val;
                            }
                            cx.notify();
                        }),
                    ));
                }
                setting_row(
                    &format!("{server} / {tool}"),
                    if self.settings_permissions_subtab == 0 {
                        "命令与工具调用默认审批策略"
                    } else {
                        "MCP 工具执行权限"
                    },
                    seg,
                    theme,
                )
            })
            .collect::<Vec<_>>();

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "权限与 MCP",
                "精细控制命令审批与 MCP 工具的默认放行级别（所有审批回执均由本机 Ed25519 签名）。",
                theme,
            ))
            .child(div().flex().child(sub_tabs))
            .children(rows)
    }

    fn render_settings_general(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut theme_track = segmented_track(theme);
        for (mode, label) in [
            (ThemeMode::Light, "浅色"),
            (ThemeMode::Dark, "深色"),
            (ThemeMode::System, "跟随系统"),
        ] {
            theme_track = theme_track.child(segmented_item(
                ElementId::Name(format!("set-theme-{mode:?}").into()),
                label,
                self.state.theme_mode == mode,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.set_theme_mode(mode, cx);
                }),
            ));
        }

        let mut send_track = segmented_track(theme);
        for (on_enter, label) in [(true, "⏎ 发送"), (false, "⌘↵ 发送")] {
            send_track = send_track.child(segmented_item(
                ElementId::Name(format!("set-send-{on_enter}").into()),
                label,
                self.send_on_enter == on_enter,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.send_on_enter = on_enter;
                    this.composer_input
                        .update(cx, |input, cx| input.set_submit_on_enter(on_enter, cx));
                    cx.notify();
                }),
            ));
        }

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "通用与外观",
                "切换 Bosun 暖中性浅色/深色主题、发送快捷键并查看全局键盘映射。",
                theme,
            ))
            .child(setting_row(
                "外观主题",
                "严格消费 Bosun 语义配色，支持实时无闪烁切换",
                theme_track,
                theme,
            ))
            .child(setting_row(
                "消息发送快捷键",
                "切换输入框回车行为（Shift+Enter 始终换行）",
                send_track,
                theme,
            ))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .pt(px(4.))
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child("快捷键一览"),
                    )
                    .child(shortcut_row("新建线程", "⌘N", theme))
                    .child(shortcut_row("全局搜索与命令面板", "⌘K", theme))
                    .child(shortcut_row("打开设置", "⌘,", theme))
                    .child(shortcut_row("跳转到下一条待处理项", "⇧⌘A", theme))
                    .child(shortcut_row("关闭浮层 / 返回工作台", "Esc", theme)),
            )
    }

    fn render_settings_chat(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut run_behavior = segmented_track(theme);
        for (steer, label) in [(false, "排队等待"), (true, "插话引导")] {
            run_behavior = run_behavior.child(segmented_item(
                ElementId::Name(format!("set-steer-{steer}").into()),
                label,
                self.steer_while_running == steer,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.steer_while_running = steer;
                    cx.notify();
                }),
            ));
        }

        let nd = self.notify_desktop;
        let ns = self.notify_sound;

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "对话与通知",
                "配置 Agent 运行中的消息投递方式及桌面审批提醒。",
                theme,
            ))
            .child(setting_row(
                "运行中发送消息行为",
                "选择将新消息加入待发送队列，或立即插话调整当前执行方向",
                run_behavior,
                theme,
            ))
            .child(setting_row(
                "审批与提问系统通知",
                "有新的待审批命令、密钥请求或提问时弹出桌面提醒",
                bosun_switch(
                    "set-notify-desktop",
                    nd,
                    theme,
                    cx.listener(move |this, _, _, cx| {
                        this.notify_desktop = !nd;
                        cx.notify();
                    }),
                ),
                theme,
            ))
            .child(setting_row(
                "完成提示音",
                "长任务完成或失败时播放克制提示音",
                bosun_switch(
                    "set-notify-sound",
                    ns,
                    theme,
                    cx.listener(move |this, _, _, cx| {
                        this.notify_sound = !ns;
                        cx.notify();
                    }),
                ),
                theme,
            ))
    }

    fn render_settings_usage_sources(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut chart_track = segmented_track(theme);
        for (st, label) in [
            (UsageChartStyle::Swimlanes, "多 Agent 泳道"),
            (UsageChartStyle::Stacked, "交互堆叠细柱"),
            (UsageChartStyle::CumulativeMatrix, "累计与活跃矩阵"),
        ] {
            chart_track = chart_track.child(segmented_item(
                ElementId::Name(format!("set-chart-{st:?}").into()),
                label,
                self.state.usage_chart_style == st,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.set_usage_chart_style(st, cx);
                }),
            ));
        }

        let sources = self.custom_usage_sources.clone();

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(page_header(
                        "用量与来源",
                        "切换用量主图表现形式并管理自定义中转站 / HTTP JSON 额度来源。",
                        theme,
                    ))
                    .child(
                        div()
                            .id("set-jump-usage")
                            .cursor_pointer()
                            .text_size(px(12.5))
                            .text_color(theme.subtitle)
                            .child("查看用量页 →")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.active_view = AppView::Usage;
                                cx.notify();
                            })),
                    ),
            )
            .child(setting_row(
                "用量图表样式",
                "在三套原创用量视图之间即时切换，桌面端实时生效",
                chart_track,
                theme,
            ))
            // Flat configured usage sources list + single "添加来源" button opening lightweight modal
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .pt(px(8.))
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("自定义用量来源"),
                    )
                    .child(primary_button(
                        "set-open-add-source",
                        "添加来源",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.add_usage_source_modal_open = true;
                            cx.notify();
                        }),
                    )),
            )
            .children(sources.into_iter().map(|src| {
                let id_rm = src.id.clone();
                let id_ref = src.id.clone();
                setting_row(
                    &src.host,
                    &format!(
                        "{} · {} · {}",
                        runtime_short_label(src.runtime),
                        src.kind_label,
                        src.summary
                    ),
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .child(secondary_button(
                            ElementId::Name(format!("src-ref-{id_ref}").into()),
                            "刷新",
                            theme,
                            cx.listener(move |this, _, _, cx| {
                                if let Some(s) =
                                    this.custom_usage_sources.iter_mut().find(|x| x.id == id_ref)
                                {
                                    // No fetcher is wired for custom sources yet: never
                                    // present a fabricated balance as a refreshed value.
                                    s.last_refreshed = "刚刚".into();
                                    s.summary = match s.balance_usd {
                                        Some(balance) => format!("余额 ${balance:.2} · 示例数据"),
                                        None => "尚未接入用量查询，暂无数据".into(),
                                    };
                                }
                                this.set_local_toast(
                                    NoticeTone::Info,
                                    "自定义用量来源暂未接入实时查询",
                                    cx,
                                );
                            }),
                        ))
                        .child(secondary_button(
                            ElementId::Name(format!("src-rm-{id_rm}").into()),
                            "移除",
                            theme,
                            cx.listener(move |this, _, _, cx| {
                                this.custom_usage_sources.retain(|x| x.id != id_rm);
                                cx.notify();
                            }),
                        )),
                    theme,
                )
            }))
    }

    fn render_settings_privacy(&self, theme: &BosunTheme) -> impl IntoElement {
        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(page_header(
                "隐私、存储与导入",
                "零知识端到端加密保障、SQLCipher 本地加密存储与客户端版本信息。",
                theme,
            ))
            .child(setting_row(
                "端到端加密（E2EE）",
                "所有线程记录与命令均在客户端使用 X25519 + ChaCha20-Poly1305 加密，Ed25519 签名验证",
                neutral_chip("已启用", theme),
                theme,
            ))
            .child(setting_row(
                "本地缓存数据库",
                "使用 SQLCipher (AES-256) 加密存储历史线程与 FTS5 索引，密钥存于系统钥匙串",
                neutral_chip("SQLCipher v7", theme),
                theme,
            ))
            .child(setting_row(
                "产物预览安全隔离",
                "HTML 与站点产物通过 127.0.0.1 独立沙盒 CSP 本地服务并在系统浏览器中打开",
                neutral_chip("系统浏览器", theme),
                theme,
            ))
            .child(setting_row(
                "关于 Bosun Desktop",
                "原生 Rust + GPUI 桌面客户端 · v0.1.0",
                neutral_chip("GPUI 0.3", theme),
                theme,
            ))
    }

    /// Lightweight 440px Modal for adding a custom usage source (3 default fields + collapsible JSON mapping).
    pub fn render_add_usage_source_modal(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut kind_tabs = segmented_track(theme);
        for (idx, label) in [(0u8, "中转站"), (1u8, "HTTP JSON")] {
            kind_tabs = kind_tabs.child(segmented_item(
                ElementId::Name(format!("add-src-kind-{idx}").into()),
                label,
                self.add_source_kind == idx,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.add_source_kind = idx;
                    cx.notify();
                }),
            ));
        }

        let mut rt_tabs = segmented_track(theme);
        for rt in RuntimeId::ALL {
            rt_tabs = rt_tabs.child(segmented_item(
                ElementId::Name(format!("add-src-rt-{}", rt.as_str()).into()),
                runtime_short_label(rt),
                self.add_source_runtime == rt,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.add_source_runtime = rt;
                    cx.notify();
                }),
            ));
        }

        div()
            .id("add-source-modal-backdrop")
            .absolute()
            .inset_0()
            .bg(theme.overlay)
            .flex()
            .items_center()
            .justify_center()
            .on_click(cx.listener(|this, _, _, cx| {
                this.add_usage_source_modal_open = false;
                cx.notify();
            }))
            .child(
                div()
                    .id("add-source-modal-card")
                    .w(px(440.))
                    .rounded(px(18.))
                    .bg(theme.popover)
                    .border_1()
                    .border_color(theme.hairline)
                    .shadow(theme.popover_shadow())
                    .p(px(20.))
                    .flex()
                    .flex_col()
                    .gap(px(14.))
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(16.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("添加用量来源"),
                            )
                            .child(kind_tabs),
                    )
                    .child(hairline_h(theme))
                    // 3 core fields only by default
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child("接口地址"),
                            )
                            .child(Input::new(&self.source_url_input)),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child("关联运行时"),
                            )
                            .child(div().flex().child(rt_tabs)),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child("API Key"),
                            )
                            .child(Input::new(&self.source_key_input).mask_toggle()),
                    )
                    // Collapsible advanced JSON field mapping
                    .child(
                        div()
                            .id("add-src-toggle-adv")
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .cursor_pointer()
                            .text_size(px(12.))
                            .text_color(theme.description)
                            .child(lucide_icon(
                                if self.add_source_show_advanced {
                                    IconName::ChevronDown
                                } else {
                                    IconName::ChevronRight
                                },
                                px(12.),
                                theme.helper,
                            ))
                            .child("高级字段映射（可选）")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.add_source_show_advanced = !this.add_source_show_advanced;
                                cx.notify();
                            })),
                    )
                    .when(self.add_source_show_advanced, |el| {
                        el.child(
                            div()
                                .p(px(10.))
                                .rounded(px(8.))
                                .bg(theme.background_medium)
                                .font_family("Menlo")
                                .text_size(px(11.5))
                                .text_color(theme.description)
                                .child("默认 JSON 路径：$.balance_usd / $.remaining_ratio"),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.))
                            .pt(px(4.))
                            .child(secondary_button(
                                "add-src-cancel",
                                "取消",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.add_usage_source_modal_open = false;
                                    cx.notify();
                                }),
                            ))
                            .child(primary_button(
                                "add-src-save",
                                "保存来源",
                                theme,
                                cx.listener(|this, _, window, cx| {
                                    let url = this.source_url_input.read(cx).value().to_string();
                                    if url.trim().is_empty() {
                                        this.set_local_toast(
                                            NoticeTone::Warning,
                                            "请填写接口地址",
                                            cx,
                                        );
                                        return;
                                    }
                                    let host = url
                                        .trim()
                                        .trim_start_matches("https://")
                                        .trim_start_matches("http://")
                                        .split('/')
                                        .next()
                                        .unwrap_or("custom-source")
                                        .to_owned();
                                    this.custom_usage_sources.push(CustomUsageSource {
                                        id: format!("src_{}", uuid::Uuid::new_v4().simple()),
                                        host,
                                        runtime: this.add_source_runtime,
                                        kind_label: if this.add_source_kind == 0 {
                                            "中转站".into()
                                        } else {
                                            "HTTP JSON".into()
                                        },
                                        summary: "已添加 · 等待首次刷新".into(),
                                        balance_usd: None,
                                        last_refreshed: "刚刚".into(),
                                        error: None,
                                    });
                                    this.source_url_input
                                        .update(cx, |i, cx| i.set_value("", window, cx));
                                    this.source_key_input
                                        .update(cx, |i, cx| i.set_value("", window, cx));
                                    this.add_usage_source_modal_open = false;
                                    this.set_local_toast(
                                        NoticeTone::Success,
                                        "已添加自定义用量来源",
                                        cx,
                                    );
                                }),
                            )),
                    ),
            )
    }
}

fn page_header(title: &str, subtitle: &str, theme: &BosunTheme) -> impl IntoElement {
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .pb(px(12.))
        .border_b_1()
        .border_color(theme.hairline)
        .child(
            div()
                .text_size(px(22.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.title)
                .child(title.to_owned()),
        )
        .child(
            div()
                .text_size(px(13.))
                .text_color(theme.description)
                .child(subtitle.to_owned()),
        )
}

fn setting_row<T: IntoElement>(
    title: &str,
    description: &str,
    control: T,
    theme: &BosunTheme,
) -> impl IntoElement + use<T> {
    div()
        .flex()
        .items_center()
        .justify_between()
        .gap(px(20.))
        .pb(px(16.))
        .border_b_1()
        .border_color(theme.hairline)
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.))
                .flex_1()
                .min_w_0()
                .child(
                    div()
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.title)
                        .child(title.to_owned()),
                )
                .child(
                    div()
                        .text_size(px(12.5))
                        .text_color(theme.description)
                        .child(description.to_owned()),
                ),
        )
        .child(div().flex_shrink_0().child(control))
}

fn shortcut_row(label: &str, key: &str, theme: &BosunTheme) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .justify_between()
        .py(px(7.))
        .border_b_1()
        .border_color(theme.hairline)
        .child(
            div()
                .text_size(px(13.))
                .text_color(theme.body)
                .child(label.to_owned()),
        )
        .child(
            div()
                .px(px(8.))
                .py(px(2.))
                .rounded(px(6.))
                .bg(theme.fill_weak)
                .border_1()
                .border_color(theme.hairline)
                .font_family("Menlo")
                .text_size(px(11.5))
                .text_color(theme.subtitle)
                .child(key.to_owned()),
        )
}
