//! 272px left sidebar: traffic-light clearance, brand & quick navigation,
//! `等你处理` cross-machine attention list, collapsible project/machine tree,
//! and gentle bottom local-mode / sign-in banner.

use bosun_client_core::{AttentionKind, AuthState, ConnectionState, ThreadBadge};
use gpui::{
    Context, FontWeight, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement,
    Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{hairline_h, icon_button, lucide_icon, status_dot};
use crate::config::{AppView, SettingsPage, has_low_quota_warning, runtime_short_label};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_sidebar(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let low_quota = has_low_quota_warning(&self.state);
        let attention_count = self.state.attention.len();
        let active_thread_id = self.state.selected_thread_id.clone();

        let (conn_label, conn_dot_color) = match &self.state.connection_state {
            ConnectionState::Connected => ("已加密", theme.success),
            ConnectionState::Connecting | ConnectionState::Reconnecting { .. } => {
                ("重连中", theme.warning)
            }
            ConnectionState::Demo => ("演示", theme.description),
            ConnectionState::Disconnected => ("本地", theme.helper),
        };

        let mut tree_sections = Vec::new();
        for machine in &self.state.machines {
            let m_id = machine.id.clone();
            let collapsed = self.collapsed_machines.contains(&m_id);
            let m_dot = if machine.online {
                theme.success
            } else {
                theme.helper
            };

            let machine_projects: Vec<_> = self
                .state
                .projects
                .iter()
                .filter(|p| p.machine_id == machine.id)
                .collect();

            let machine_threads: Vec<_> = self
                .state
                .threads
                .iter()
                .filter(|t| t.machine_id == machine.id && !t.archived)
                .collect();

            let toggle_id = format!("toggle-machine-{}", machine.id);
            let m_id_for_click = m_id.clone();
            let hover_weak = theme.fill_weak;

            let mut machine_block = div().flex().flex_col().gap(px(2.)).child(
                div()
                    .id(gpui::ElementId::Name(toggle_id.into()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(28.))
                    .px(px(8.))
                    .rounded(px(7.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_weak))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .min_w_0()
                            .child(lucide_icon(
                                if collapsed {
                                    IconName::ChevronRight
                                } else {
                                    IconName::ChevronDown
                                },
                                px(13.),
                                theme.helper,
                            ))
                            .child(status_dot(m_dot, px(6.)))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if machine.online {
                                        theme.subtitle
                                    } else {
                                        theme.helper
                                    })
                                    .truncate()
                                    .child(machine.name.clone()),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(theme.description)
                            .child(machine_threads.len().to_string()),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.collapsed_machines.remove(&m_id_for_click) {
                            this.collapsed_machines.insert(m_id_for_click.clone());
                        }
                        cx.notify();
                    })),
            );

            if !collapsed {
                for project in machine_projects {
                    let proj_threads: Vec<_> = machine_threads
                        .iter()
                        .copied()
                        .filter(|t| t.project_id.as_deref() == Some(project.id.as_str()))
                        .collect();
                    if proj_threads.is_empty() {
                        continue;
                    }

                    let mut proj_col = div().flex().flex_col().pl(px(10.)).gap(px(2.)).child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .h(px(24.))
                            .px(px(8.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.))
                                    .min_w_0()
                                    .child(lucide_icon(IconName::Folder, px(12.), theme.helper))
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .text_color(theme.description)
                                            .truncate()
                                            .child(project.name.clone()),
                                    ),
                            )
                            .when_some(project.branch.clone(), |this, branch| {
                                this.child(
                                    div()
                                        .text_size(px(10.5))
                                        .text_color(theme.helper)
                                        .truncate()
                                        .child(branch),
                                )
                            }),
                    );

                    for thr in proj_threads {
                        let is_selected = self.active_view == AppView::Workspace
                            && active_thread_id.as_deref() == Some(thr.id.as_str());
                        let tid = thr.id.clone();
                        let badge_dot = match thr.badge {
                            ThreadBadge::Running => Some(theme.success),
                            ThreadBadge::Waiting(_) => Some(theme.warning),
                            ThreadBadge::Failed => Some(theme.danger),
                            ThreadBadge::Unread => Some(theme.ring),
                            ThreadBadge::Done => None,
                        };
                        let active_subtasks: Vec<_> = self
                            .state
                            .subtasks
                            .iter()
                            .filter(|s| s.thread_id == thr.id)
                            .collect();

                        let row_hover = theme.fill_weak;
                        let row = div()
                            .id(gpui::ElementId::Name(format!("thr-row-{}", thr.id).into()))
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .px(px(8.))
                            .py(px(6.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .when(is_selected, |this| this.bg(theme.fill))
                            .when(!is_selected, |this| this.hover(move |s| s.bg(row_hover)))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .min_w_0()
                                            .when_some(badge_dot, |this, c| {
                                                this.child(status_dot(c, px(6.)))
                                            })
                                            .child(
                                                div()
                                                    .text_size(px(13.))
                                                    .font_weight(if is_selected {
                                                        FontWeight::MEDIUM
                                                    } else {
                                                        FontWeight::NORMAL
                                                    })
                                                    .text_color(if is_selected {
                                                        theme.title
                                                    } else {
                                                        theme.body
                                                    })
                                                    .truncate()
                                                    .child(thr.title.clone()),
                                            ),
                                    )
                                    .when(thr.pending_attention_count > 0, |this| {
                                        this.child(
                                            div()
                                                .text_size(px(11.5))
                                                .text_color(theme.warning_fg)
                                                .flex_shrink_0()
                                                .child(thr.pending_attention_count.to_string()),
                                        )
                                    })
                                    .when(
                                        thr.pending_attention_count == 0 && thr.unread_count > 0,
                                        |this| {
                                            this.child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(theme.description)
                                                    .flex_shrink_0()
                                                    .child(thr.unread_count.to_string()),
                                            )
                                        },
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_size(px(11.5))
                                    .text_color(theme.helper)
                                    .child(runtime_short_label(thr.runtime))
                                    .child("·")
                                    .child(div().truncate().child(thr.preview.clone())),
                            )
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.select_thread(tid.clone(), window, cx);
                            }));

                        proj_col = proj_col.child(row);

                        // Nested active subtasks under parent thread
                        for sub in active_subtasks {
                            let sub_tid = sub.thread_id.clone();
                            let sub_color = match sub.status {
                                bosun_client_core::SubtaskStatus::WaitingInput => theme.warning,
                                bosun_client_core::SubtaskStatus::Running => theme.success,
                                bosun_client_core::SubtaskStatus::Failed => theme.danger,
                                _ => theme.helper,
                            };
                            proj_col = proj_col.child(
                                div()
                                    .id(gpui::ElementId::Name(format!("sub-row-{}", sub.id).into()))
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .pl(px(18.))
                                    .pr(px(8.))
                                    .py(px(4.))
                                    .rounded(px(6.))
                                    .cursor_pointer()
                                    .hover(move |s| s.bg(row_hover))
                                    .child(status_dot(sub_color, px(5.)))
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .text_color(theme.description)
                                            .truncate()
                                            .child(sub.title.clone()),
                                    )
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.select_thread(sub_tid.clone(), window, cx);
                                    })),
                            );
                        }
                    }
                    machine_block = machine_block.child(proj_col);
                }
            }
            tree_sections.push(machine_block);
        }

        let show_local_banner = !matches!(self.state.auth_state, AuthState::SignedIn { .. });
        let hover_fill = theme.fill;
        let hover_weak = theme.fill_weak;

        div()
            .flex()
            .flex_col()
            .w(px(272.))
            .h_full()
            .flex_shrink_0()
            .bg(theme.background_medium)
            .border_r_1()
            .border_color(theme.hairline)
            // Top macOS traffic-light clearance row (38px)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .h(px(38.))
                    .px(px(10.))
                    .flex_shrink_0()
                    .child(icon_button(
                        "sidebar-collapse",
                        IconName::PanelLeft,
                        false,
                        None,
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.sidebar_open = false;
                            cx.notify();
                        }),
                    )),
            )
            // Brand row + quick nav icons (任务 / 用量 / 设置)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(12.))
                    .pb(px(10.))
                    .flex_shrink_0()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_size(px(15.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child("Bosun"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.))
                                    .px(px(7.))
                                    .h(px(20.))
                                    .rounded_full()
                                    .bg(theme.fill_weak)
                                    .child(status_dot(conn_dot_color, px(5.)))
                                    .child(
                                        div()
                                            .text_size(px(11.))
                                            .text_color(theme.description)
                                            .child(conn_label),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(2.))
                            .child(icon_button(
                                "nav-tasks",
                                IconName::ListTodo,
                                self.active_view == AppView::Tasks,
                                None,
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.close_popovers();
                                    this.active_view = AppView::Tasks;
                                    cx.notify();
                                }),
                            ))
                            .child(icon_button(
                                "nav-usage",
                                IconName::ChartBar,
                                self.active_view == AppView::Usage,
                                low_quota.then_some(theme.warning),
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.close_popovers();
                                    this.active_view = AppView::Usage;
                                    cx.notify();
                                }),
                            ))
                            .child(icon_button(
                                "nav-settings",
                                IconName::Settings,
                                self.active_view == AppView::Settings,
                                None,
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.close_popovers();
                                    this.active_view = AppView::Settings;
                                    cx.notify();
                                }),
                            )),
                    ),
            )
            // Primary quick action buttons: 新线程 (⌘N) & 搜索 (⌘K)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(12.))
                    .pb(px(12.))
                    .flex_shrink_0()
                    .child(
                        div()
                            .id("sidebar-new-thread")
                            .flex()
                            .items_center()
                            .justify_between()
                            .flex_1()
                            .h(px(32.))
                            .px(px(10.))
                            .rounded(px(8.))
                            .bg(theme.surface)
                            .border_1()
                            .border_color(theme.hairline)
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_fill))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(lucide_icon(IconName::Plus, px(14.), theme.title))
                                    .child(
                                        div()
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child("新线程"),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(theme.helper)
                                    .child("⌘N"),
                            )
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.close_popovers();
                                this.active_view = AppView::NewThread;
                                this.composer_input
                                    .update(cx, |input, cx| input.focus(window, cx));
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .id("sidebar-search")
                            .flex()
                            .items_center()
                            .justify_center()
                            .gap(px(5.))
                            .h(px(32.))
                            .px(px(10.))
                            .rounded(px(8.))
                            .bg(theme.fill_weak)
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_fill))
                            .child(lucide_icon(IconName::Search, px(14.), theme.subtitle))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(theme.helper)
                                    .child("⌘K"),
                            )
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.close_popovers();
                                this.command_palette_open = true;
                                this.search_input
                                    .update(cx, |input, cx| input.focus(window, cx));
                                let q = this.search_input.read(cx).value().to_string();
                                this.run_global_search(q, cx);
                                cx.notify();
                            })),
                    ),
            )
            .child(hairline_h(theme))
            // Scrollable sidebar body: 等你处理 + Project/Machine tree
            .child(
                div()
                    .id("sidebar-scroll-body")
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.sidebar_scroll)
                    .px(px(8.))
                    .py(px(10.))
                    .gap(px(14.))
                    // 等你处理 section (plain numeric count — never a colored pill!)
                    .when(attention_count > 0, |this| {
                        let items: Vec<_> = self.state.attention.iter().take(5).cloned().collect();
                        this.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(4.))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .px(px(8.))
                                        .pb(px(2.))
                                        .child(
                                            div()
                                                .text_size(px(12.))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(theme.subtitle)
                                                .child("等你处理"),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(12.))
                                                .text_color(theme.description)
                                                .child(attention_count.to_string()),
                                        ),
                                )
                                .children(items.into_iter().map(|att| {
                                    let tid = att.thread_id.clone();
                                    let kind_label = match att.kind {
                                        AttentionKind::Approval => "审批",
                                        AttentionKind::Question => "提问",
                                        AttentionKind::PlanReview => "计划",
                                        AttentionKind::Secret => "密钥",
                                        AttentionKind::SubtaskInput => "子任务",
                                    };
                                    div()
                                        .id(gpui::ElementId::Name(
                                            format!("att-item-{}", att.id).into(),
                                        ))
                                        .flex()
                                        .flex_col()
                                        .gap(px(2.))
                                        .px(px(8.))
                                        .py(px(6.))
                                        .rounded(px(8.))
                                        .bg(theme.surface)
                                        .border_1()
                                        .border_color(theme.hairline)
                                        .cursor_pointer()
                                        .hover(move |s| s.bg(hover_weak))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(6.))
                                                .child(status_dot(theme.warning, px(6.)))
                                                .child(
                                                    div()
                                                        .text_size(px(12.5))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(theme.title)
                                                        .truncate()
                                                        .child(att.title),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(5.))
                                                .text_size(px(11.))
                                                .text_color(theme.description)
                                                .child(kind_label)
                                                .child("·")
                                                .child(div().truncate().child(att.machine_name)),
                                        )
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.select_thread(tid.clone(), window, cx);
                                        }))
                                })),
                        )
                    })
                    // Project / Machine collapsible tree
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(8.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .px(px(8.))
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.subtitle)
                                            .child("机器与线程"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .text_color(theme.description)
                                            .child(self.state.machines.len().to_string()),
                                    ),
                            )
                            .children(tree_sections),
                    ),
            )
            // Bottom gentle local-mode / sign-in banner
            .when(show_local_banner, |this| {
                this.child(hairline_h(theme)).child(
                    div()
                        .id("sidebar-signin-banner")
                        .flex()
                        .items_center()
                        .justify_between()
                        .px(px(12.))
                        .py(px(10.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover_weak))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .min_w_0()
                                .child(
                                    div()
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme.title)
                                        .child("本地模式 · 登录同步"),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.))
                                        .text_color(theme.description)
                                        .child("连接中继开启跨设备端到端同步"),
                                ),
                        )
                        .child(lucide_icon(IconName::ChevronRight, px(14.), theme.helper))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.close_popovers();
                            this.settings_page = SettingsPage::Account;
                            this.active_view = AppView::Settings;
                            cx.notify();
                        })),
                )
            })
    }
}
