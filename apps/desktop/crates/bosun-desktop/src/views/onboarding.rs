//! Asymmetric 2-column Onboarding view strictly following `bosun-uxui/01-onboarding.md`.
//! Left 38%: `background_medium` step rail + local machine summary.
//! Right 62%: `background` clean action area (`max-w-[560px]`).

use bosun_client_core::{ClientAction, NoticeTone, visible_runtimes};
use gpui::{
    ClipboardItem, Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px, relative,
};
use gpui_component::input::Input;
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{
    bosun_switch, hairline_h, lucide_icon, neutral_chip, primary_button, secondary_button,
    status_dot,
};
use crate::config::{AppView, is_experimental_runtime, runtime_login_command};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_onboarding(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let local_machine = self
            .state
            .machines
            .iter()
            .find(|m| m.is_local)
            .or_else(|| self.state.machines.first())
            .cloned();

        let ready_count = local_machine
            .as_ref()
            .map(|m| visible_runtimes(m).len())
            .unwrap_or(0);

        let installed_count = local_machine
            .as_ref()
            .map(|m| m.runtimes.iter().filter(|r| r.installed).count())
            .unwrap_or(0);

        let step = self.onboarding_step;

        let right_content = if step == 1 {
            self.render_onboarding_step1(local_machine.as_ref(), theme, cx)
                .into_any_element()
        } else {
            self.render_onboarding_step2(theme, cx).into_any_element()
        };

        div()
            .flex()
            .size_full()
            .bg(theme.background)
            // Left 38% calm warm rail
            .child(
                div()
                    .flex()
                    .flex_col()
                    .justify_between()
                    .w(relative(0.38))
                    .min_w(px(300.))
                    .h_full()
                    .bg(theme.background_medium)
                    .border_r_1()
                    .border_color(theme.hairline)
                    .pt(px(56.))
                    .pb(px(32.))
                    .px(px(36.))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(28.))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .text_size(px(22.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(theme.title)
                                            .child("Bosun"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .text_color(theme.description)
                                            .child("本机优先、端到端加密的多机器 Agent 工作台"),
                                    ),
                            )
                            // 2-step indicator
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(12.))
                                    .child(step_row(
                                        1,
                                        "启用本机运行时",
                                        "选择已安装的 CLI 并确认登录状态",
                                        step == 1,
                                        step > 1,
                                        theme,
                                    ))
                                    .child(step_row(
                                        2,
                                        "跨设备同步与登录（可选）",
                                        "随时跳过，稍后在设置中开启",
                                        step == 2,
                                        false,
                                        theme,
                                    )),
                            ),
                    )
                    // Local machine summary card
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(8.))
                            .p(px(14.))
                            .rounded(px(14.))
                            .bg(theme.surface)
                            .border_1()
                            .border_color(theme.hairline)
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .child(lucide_icon(
                                                IconName::Laptop,
                                                px(14.),
                                                theme.subtitle,
                                            ))
                                            .child(
                                                div()
                                                    .text_size(px(13.))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme.title)
                                                    .child(
                                                        local_machine
                                                            .as_ref()
                                                            .map(|m| m.name.clone())
                                                            .unwrap_or_else(|| "本机".into()),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .child(status_dot(
                                                if self.state.settings.local_daemon_running {
                                                    theme.success
                                                } else {
                                                    theme.warning
                                                },
                                                px(6.),
                                            ))
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(theme.description)
                                                    .child(if self.state.settings.local_daemon_running {
                                                        "bosund 运行中"
                                                    } else {
                                                        "bosund 未启动"
                                                    }),
                                            ),
                                    ),
                            )
                            .child(hairline_h(theme))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .text_size(px(12.))
                                    .text_color(theme.description)
                                    .child(format!("检测到 {installed_count} 个已安装 CLI"))
                                    .child(
                                        div()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child(format!("已就绪 {ready_count} 个")),
                                    ),
                            ),
                    ),
            )
            // Right 62% clean action column
            .child(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .flex_1()
                    .h_full()
                    .px(px(40.))
                    .py(px(36.))
                    .child(div().w_full().max_w(px(560.)).child(right_content)),
            )
    }

    fn render_onboarding_step1(
        &mut self,
        local_machine: Option<&bosun_client_core::MachineView>,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let machine_id = local_machine
            .map(|m| m.id.clone())
            .unwrap_or_default();
        let installed: Vec<_> = local_machine
            .map(|m| {
                m.runtimes
                    .iter()
                    .filter(|r| r.installed)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let stable: Vec<_> = installed
            .iter()
            .filter(|r| !is_experimental_runtime(r.id))
            .cloned()
            .collect();
        let experimental: Vec<_> = installed
            .iter()
            .filter(|r| is_experimental_runtime(r.id))
            .cloned()
            .collect();

        let render_group = |title: &str,
                            rows: Vec<bosun_client_core::RuntimeStatusView>,
                            experimental_group: bool,
                            this_mid: &str,
                            expanded_set: &std::collections::HashSet<String>,
                            cx: &mut Context<Self>| {
            let mid = this_mid.to_owned();
            let mut card = div()
                .flex()
                .flex_col()
                .rounded(px(16.))
                .bg(theme.surface)
                .border_1()
                .border_color(theme.hairline)
                .shadow(theme.card_shadow())
                .overflow_hidden();

            for (idx, rt) in rows.into_iter().enumerate() {
                if idx > 0 {
                    card = card.child(hairline_h(theme));
                }
                let rt_id = rt.id;
                let help_key = format!("onb-{}", rt_id.as_str());
                let help_open = expanded_set.contains(&help_key);
                let login_cmd = runtime_login_command(rt_id);
                let mid_toggle = mid.clone();
                let next_enabled = !rt.enabled;

                let (dot_color, status_text) = if rt.is_signed_in() {
                    (theme.success, "已登录")
                } else {
                    (theme.helper, "未登录")
                };

                let row = div()
                    .flex()
                    .flex_col()
                    .px(px(16.))
                    .py(px(12.))
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(10.))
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
                                                    .child(rt.display_name.clone()),
                                            )
                                            .when(experimental_group, |d| {
                                                d.child(neutral_chip("实验性", theme))
                                            }),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .child(status_dot(dot_color, px(6.)))
                                            .child(
                                                div()
                                                    .text_size(px(12.))
                                                    .text_color(theme.description)
                                                    .child(status_text),
                                            )
                                            .when_some(rt.version.clone(), |d, v| {
                                                d.child("·").child(
                                                    div()
                                                        .font_family("Menlo")
                                                        .text_size(px(11.5))
                                                        .text_color(theme.helper)
                                                        .child(v),
                                                )
                                            }),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.))
                                    .when(!rt.is_signed_in(), |d| {
                                        let hk = help_key.clone();
                                        d.child(secondary_button(
                                            ElementId::Name(
                                                format!("onb-login-btn-{}", rt_id.as_str()).into(),
                                            ),
                                            "登录命令",
                                            theme,
                                            cx.listener(move |this, _, _, cx| {
                                                if !this.expanded_login_help.remove(&hk) {
                                                    this.expanded_login_help.insert(hk.clone());
                                                }
                                                cx.notify();
                                            }),
                                        ))
                                    })
                                    .child(bosun_switch(
                                        ElementId::Name(
                                            format!("onb-rt-sw-{}", rt_id.as_str()).into(),
                                        ),
                                        rt.enabled,
                                        theme,
                                        cx.listener(move |this, _, _, _| {
                                            this.bridge.dispatch(ClientAction::SetRuntimeEnabled {
                                                machine_id: mid_toggle.clone(),
                                                runtime: rt_id,
                                                enabled: next_enabled,
                                            });
                                        }),
                                    )),
                            ),
                    )
                    .when(help_open, |d| {
                        let cmd_copy = login_cmd.to_owned();
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .px(px(10.))
                                .py(px(8.))
                                .rounded(px(8.))
                                .bg(theme.background_medium)
                                .border_1()
                                .border_color(theme.hairline)
                                .child(
                                    div()
                                        .font_family("Menlo")
                                        .text_size(px(12.))
                                        .text_color(theme.code_fg)
                                        .child(format!("$ {login_cmd}")),
                                )
                                .child(secondary_button(
                                    ElementId::Name(
                                        format!("onb-copy-cmd-{}", rt_id.as_str()).into(),
                                    ),
                                    "复制命令",
                                    theme,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            cmd_copy.clone(),
                                        ));
                                        this.set_local_toast(
                                            NoticeTone::Info,
                                            format!("已复制登录命令：{cmd_copy}"),
                                            cx,
                                        );
                                    }),
                                )),
                        )
                    });
                card = card.child(row);
            }

            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.subtitle)
                        .child(title.to_owned()),
                )
                .child(card)
        };

        let expanded_copy = self.expanded_login_help.clone();
        let stable_block = (!stable.is_empty()).then(|| {
            render_group(
                "已检测 · 可直接启用",
                stable,
                false,
                &machine_id,
                &expanded_copy,
                cx,
            )
        });
        let exp_block = (!experimental.is_empty()).then(|| {
            render_group(
                "实验性运行时（已检测到）",
                experimental,
                true,
                &machine_id,
                &expanded_copy,
                cx,
            )
        });

        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(24.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("本机已检测运行时"),
                    )
                    .child(
                        div()
                            .text_size(px(13.5))
                            .text_color(theme.description)
                            .child("仅展示当前机器已安装的 CLI，未安装的运行时不会出现在主列表中。"),
                    ),
            )
            .when_some(stable_block, |this, blk| this.child(blk))
            .when_some(exp_block, |this, blk| this.child(blk))
            .when(installed.is_empty(), |this| {
                this.child(
                    div()
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap(px(10.))
                        .p(px(24.))
                        .rounded(px(16.))
                        .bg(theme.surface)
                        .border_1()
                        .border_color(theme.hairline)
                        .child(lucide_icon(IconName::Terminal, px(22.), theme.helper))
                        .child(
                            div()
                                .text_size(px(13.5))
                                .text_color(theme.title)
                                .child("本机暂未检测到已安装的 Agent CLI"),
                        )
                        .child(
                            div()
                                .font_family("Menlo")
                                .text_size(px(12.))
                                .text_color(theme.description)
                                .child("npm i -g @anthropic-ai/claude-code  或  npm i -g @openai/codex"),
                        ),
                )
            })
            // Visibility iron-rule note
            .child(
                div()
                    .text_size(px(12.))
                    .text_color(theme.description)
                    .child("只有在已开启且已登录后，该运行时才会出现在首页和模型选择器中。"),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .pt(px(4.))
                    .child(
                        div()
                            .id("onb-skip-direct")
                            .cursor_pointer()
                            .text_size(px(12.5))
                            .text_color(theme.description)
                            .child("直接进入工作台")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.bridge.dispatch(ClientAction::CompleteOnboarding);
                                this.active_view = AppView::Workspace;
                                cx.notify();
                            })),
                    )
                    .child(primary_button(
                        "onb-next-step2",
                        "继续",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.onboarding_step = 2;
                            cx.notify();
                        }),
                    )),
            )
    }

    fn render_onboarding_step2(
        &mut self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(24.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("跨设备同步与登录（可选）"),
                    )
                    .child(
                        div()
                            .text_size(px(13.5))
                            .text_color(theme.description)
                            .child("连接零知识中继后可在多台设备间同步线程，也可先直接本地使用。"),
                    ),
            )
            // 3 factual reasons, zero hype
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .text_size(px(13.))
                    .text_color(theme.subtitle)
                    .child("1. 在手机浏览器上查看任务进度并一键审批命令。")
                    .child("2. 在多台 Mac / Linux 服务器之间端到端加密同步线程与草稿。")
                    .child("3. 设备私钥留在本地钥匙串，服务器无法读取任何对话明文。"),
            )
            // Relay + Email OTP card
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(12.))
                    .p(px(18.))
                    .rounded(px(16.))
                    .bg(theme.surface)
                    .border_1()
                    .border_color(theme.hairline)
                    .shadow(theme.card_shadow())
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
                                    .child("中继服务器地址"),
                            )
                            .child(Input::new(&self.relay_url_input)),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(10.))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .flex_1()
                                    .gap(px(4.))
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.subtitle)
                                            .child("邮箱"),
                                    )
                                    .child(Input::new(&self.account_email_input)),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .w(px(140.))
                                    .gap(px(4.))
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.subtitle)
                                            .child("验证码"),
                                    )
                                    .child(Input::new(&self.account_otp_input)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.))
                            .pt(px(4.))
                            .child(secondary_button(
                                "onb-connect-relay",
                                "仅连接中继",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    let url = this.relay_url_input.read(cx).value().to_string();
                                    this.bridge.dispatch(ClientAction::ConnectLiveRelay {
                                        relay_url: url,
                                    });
                                    this.bridge.dispatch(ClientAction::CompleteOnboarding);
                                    this.active_view = AppView::Workspace;
                                    this.set_local_toast(
                                        NoticeTone::Info,
                                        "正在连接加密中继...",
                                        cx,
                                    );
                                }),
                            ))
                            .child(primary_button(
                                "onb-email-signin",
                                "邮箱验证码登录",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    let email =
                                        this.account_email_input.read(cx).value().to_string();
                                    let otp = this.account_otp_input.read(cx).value().to_string();
                                    if email.trim().is_empty() || otp.trim().is_empty() {
                                        this.set_local_toast(
                                            NoticeTone::Warning,
                                            "请输入邮箱和 6 位验证码",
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
                                    this.bridge.dispatch(ClientAction::CompleteOnboarding);
                                    this.active_view = AppView::Workspace;
                                    cx.notify();
                                }),
                            )),
                    ),
            )
            // Bottom secondary escape path
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .pt(px(4.))
                    .child(secondary_button(
                        "onb-back-step1",
                        "返回上一步",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.onboarding_step = 1;
                            cx.notify();
                        }),
                    ))
                    .child(secondary_button(
                        "onb-later-workspace",
                        "稍后登录，直接进入工作台",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.bridge.dispatch(ClientAction::CompleteOnboarding);
                            this.active_view = AppView::NewThread;
                            cx.notify();
                        }),
                    )),
            )
    }
}

fn step_row(
    num: u8,
    title: &str,
    subtitle: &str,
    active: bool,
    done: bool,
    theme: &BosunTheme,
) -> impl IntoElement {
    div()
        .flex()
        .items_start()
        .gap(px(10.))
        .child(
            div()
                .flex()
                .items_center()
                .justify_center()
                .size(px(22.))
                .rounded_full()
                .bg(if active || done {
                    theme.primary
                } else {
                    theme.fill_medium
                })
                .text_size(px(11.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(if active || done {
                    theme.primary_foreground
                } else {
                    theme.description
                })
                .flex_shrink_0()
                .child(if done {
                    "✓".to_owned()
                } else {
                    num.to_string()
                }),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(
                    div()
                        .text_size(px(13.5))
                        .font_weight(if active {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .text_color(if active {
                            theme.title
                        } else {
                            theme.subtitle
                        })
                        .child(title.to_owned()),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .text_color(theme.description)
                        .child(subtitle.to_owned()),
                ),
        )
}
