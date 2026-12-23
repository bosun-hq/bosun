//! 48px top bar: breadcrumb (`Machine / Project / Thread Title`), workspace chip,
//! E2EE lock indicator, and right-side split panel / task board / theme toggles.

use gpui::{
    Context, FontWeight, IntoElement, ParentElement, Styled, Window, div,
    prelude::FluentBuilder as _, px,
};
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{ghost_button, icon_button, lucide_icon, neutral_chip};
use crate::config::{AppView, SplitTab, UiShellMode, workspace_mode_label};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_topbar(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let left_padding = if self.sidebar_open {
            px(14.)
        } else {
            px(76.) // Clear macOS traffic lights when sidebar is collapsed
        };

        let breadcrumb = match self.active_view {
            AppView::Workspace => {
                if let Some(detail) = &self.state.active_thread {
                    let s = &detail.summary;
                    let project = s.project_name.clone().unwrap_or_else(|| "工作区".into());
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .min_w_0()
                        .child(
                            div()
                                .text_size(px(12.5))
                                .text_color(theme.description)
                                .flex_shrink_0()
                                .child(s.machine_name.clone()),
                        )
                        .child(div().text_size(px(12.)).text_color(theme.helper).child("/"))
                        .child(
                            div()
                                .text_size(px(12.5))
                                .text_color(theme.description)
                                .flex_shrink_0()
                                .child(project),
                        )
                        .child(div().text_size(px(12.)).text_color(theme.helper).child("/"))
                        .child(
                            div()
                                .text_size(px(13.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(theme.title)
                                .truncate()
                                .child(s.title.clone()),
                        )
                        .child(neutral_chip(workspace_mode_label(s.workspace_mode), theme))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(4.))
                                .h(px(22.))
                                .px(px(7.))
                                .rounded_full()
                                .bg(theme.fill_weak)
                                .flex_shrink_0()
                                .child(lucide_icon(IconName::Lock, px(11.), theme.success_fg))
                                .child(
                                    div()
                                        .text_size(px(11.))
                                        .text_color(theme.description)
                                        .child("E2EE"),
                                ),
                        )
                } else {
                    div()
                        .text_size(px(13.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.title)
                        .child("工作台")
                }
            }
            AppView::NewThread => div()
                .text_size(px(13.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.title)
                .child("新线程"),
            AppView::Usage => div()
                .text_size(px(13.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.title)
                .child("用量与限制"),
            AppView::Tasks => div()
                .text_size(px(13.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.title)
                .child("任务看板"),
            AppView::Onboarding => div().child("初始化引导"),
            AppView::Settings => div().child("设置"),
        };

        let in_workspace = self.active_view == AppView::Workspace;

        div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(48.))
            .pl(left_padding)
            .pr(px(14.))
            .bg(theme.background)
            .border_b_1()
            .border_color(theme.hairline)
            .flex_shrink_0()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .min_w_0()
                    .flex_1()
                    .when(!self.sidebar_open, |this| {
                        this.child(icon_button(
                            "topbar-open-sidebar",
                            IconName::PanelLeft,
                            false,
                            None,
                            theme,
                            cx.listener(|this, _, _, cx| {
                                this.sidebar_open = true;
                                cx.notify();
                            }),
                        ))
                    })
                    .child(breadcrumb),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .flex_shrink_0()
                    .when(in_workspace, |this| {
                        this.child(ghost_button(
                            "top-files-toggle",
                            "文件与 Diff",
                            self.split_open && self.split_tab == SplitTab::Files,
                            theme,
                            cx.listener(|this, _, _, cx| {
                                if this.split_open && this.split_tab == SplitTab::Files {
                                    this.split_open = false;
                                } else {
                                    this.split_open = true;
                                    this.split_tab = SplitTab::Files;
                                }
                                cx.notify();
                            }),
                        ))
                        .child(ghost_button(
                            "top-term-toggle",
                            "终端",
                            self.split_open && self.split_tab == SplitTab::Terminal,
                            theme,
                            cx.listener(|this, _, _, cx| {
                                if this.split_open && this.split_tab == SplitTab::Terminal {
                                    this.split_open = false;
                                } else {
                                    this.split_open = true;
                                    this.split_tab = SplitTab::Terminal;
                                }
                                cx.notify();
                            }),
                        ))
                        .child(ghost_button(
                            "top-details-toggle",
                            "线程详情",
                            self.split_open && self.split_tab == SplitTab::Details,
                            theme,
                            cx.listener(|this, _, _, cx| {
                                if this.split_open && this.split_tab == SplitTab::Details {
                                    this.split_open = false;
                                } else {
                                    this.split_open = true;
                                    this.split_tab = SplitTab::Details;
                                }
                                cx.notify();
                            }),
                        ))
                    })
                    .when(self.web_host.is_some(), |this| {
                        this.child(ghost_button(
                            "top-shared-web-btn",
                            "共享 Web UI",
                            self.ui_shell_mode == UiShellMode::Web,
                            theme,
                            cx.listener(|this, _, window, cx| {
                                this.set_ui_shell_mode(UiShellMode::Web, window, cx);
                            }),
                        ))
                    })
                    .child(ghost_button(
                        "top-tasks-btn",
                        "任务看板",
                        self.active_view == AppView::Tasks,
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.close_popovers();
                            this.active_view = if this.active_view == AppView::Tasks {
                                AppView::Workspace
                            } else {
                                AppView::Tasks
                            };
                            cx.notify();
                        }),
                    ))
                    .child(icon_button(
                        "top-theme-toggle",
                        if theme.is_dark {
                            IconName::Sun
                        } else {
                            IconName::Moon
                        },
                        false,
                        None,
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.toggle_theme_quick(cx);
                        }),
                    )),
            )
    }
}
