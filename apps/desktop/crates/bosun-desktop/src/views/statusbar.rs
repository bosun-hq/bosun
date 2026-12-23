//! 32px single-line bottom status bar strictly following `bosun-uxui/02-home-composer-statusbar.md`.
//! Enforces `shrink-0`, zero vertical wrapping, compact token formatting (`72.5k`),
//! responsive chip cap based on viewport width, and clickable quota popover.

use bosun_client_core::{
    ConnectionState, format_compact_number, format_percent, visible_runtimes,
};
use gpui::{
    Context, FontWeight, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement,
    Styled, Window, div, px,
};

use crate::app::BosunApp;
use crate::components::{hairline_h, hairline_v, status_dot};
use crate::config::{AppView, runtime_short_label};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_statusbar(
        &mut self,
        theme: &BosunTheme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let viewport_w: f32 = window.viewport_size().width.into();
        let main_w = if self.sidebar_open {
            (viewport_w - 272.0).max(400.0)
        } else {
            viewport_w
        };
        let max_chips: usize = if main_w >= 960.0 {
            3
        } else if main_w >= 720.0 {
            2
        } else {
            1
        };

        // Visible enabled+logged-in runtimes across online machines
        let mut enabled_runtimes = Vec::new();
        for machine in &self.state.machines {
            for rt in visible_runtimes(machine) {
                if !enabled_runtimes.contains(&rt.id) {
                    enabled_runtimes.push(rt.id);
                }
            }
        }

        // Filter quotas strictly to enabled & logged-in runtimes
        let visible_quotas: Vec<_> = self
            .state
            .usage
            .quotas
            .iter()
            .filter(|q| enabled_runtimes.contains(&q.runtime))
            .cloned()
            .collect();

        let total_chips = visible_quotas.len() + usize::from(self.state.active_thread.is_some());
        let shown_quotas = visible_quotas.iter().take(max_chips).cloned().collect::<Vec<_>>();
        let overflow_count = visible_quotas.len().saturating_sub(shown_quotas.len());

        let running_count: usize = self
            .state
            .threads
            .iter()
            .filter(|t| matches!(t.badge, bosun_client_core::ThreadBadge::Running))
            .count();
        let waiting_count = self.state.attention.len();
        let online_machines = self.state.machines.iter().filter(|m| m.online).count();
        let total_machines = self.state.machines.len();

        let (conn_text, conn_dot) = match &self.state.connection_state {
            ConnectionState::Connected => ("已加密连接", theme.success),
            ConnectionState::Connecting => ("连接中", theme.warning),
            ConnectionState::Reconnecting { .. } => ("重连中", theme.warning),
            ConnectionState::Demo => ("本地演示", theme.description),
            ConnectionState::Disconnected => ("离线", theme.helper),
        };

        let hover_weak = theme.fill_weak;
        let mut left_row = div()
            .id("statusbar-quota-trigger")
            .flex()
            .items_center()
            .gap(px(10.))
            .h(px(24.))
            .px(px(6.))
            .rounded(px(6.))
            .cursor_pointer()
            .flex_shrink_0()
            .hover(move |s| s.bg(hover_weak))
            .on_click(cx.listener(|this, _, _, cx| {
                let next = !this.quota_popover_open;
                this.close_popovers();
                this.quota_popover_open = next;
                cx.notify();
            }));

        for (idx, quota) in shown_quotas.iter().enumerate() {
            if idx > 0 {
                left_row = left_row.child(hairline_v(theme, px(11.)));
            }
            let low = quota.low_remaining_warning || quota.remaining_fraction <= 0.15;
            let bar_color = if low {
                theme.warning
            } else {
                theme.runtime_color(quota.runtime)
            };
            let pct_color = if low {
                theme.warning_fg
            } else {
                theme.body
            };
            let fill_w = (38.0 * quota.remaining_fraction.clamp(0.0, 1.0) as f32).max(2.0);
            let window_tag = if quota.label.contains("7d") || quota.label.contains("weekly") {
                "周"
            } else {
                "5h"
            };

            left_row = left_row.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .flex_shrink_0()
                    .child(status_dot(theme.runtime_color(quota.runtime), px(6.)))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .flex_shrink_0()
                            .child(runtime_short_label(quota.runtime)),
                    )
                    .child(
                        div()
                            .w(px(38.))
                            .h(px(4.))
                            .rounded_full()
                            .bg(theme.fill_medium)
                            .overflow_hidden()
                            .flex_shrink_0()
                            .child(div().h_full().w(px(fill_w)).rounded_full().bg(bar_color)),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(pct_color)
                            .flex_shrink_0()
                            .child(format_percent(quota.remaining_fraction)),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(theme.helper)
                            .flex_shrink_0()
                            .child(window_tag),
                    ),
            );
        }

        // Compact token count chip when active thread has context usage and viewport has space
        if let Some(detail) = &self.state.active_thread {
            if main_w >= 720.0 && detail.context_used_tokens > 0 {
                if !shown_quotas.is_empty() {
                    left_row = left_row.child(hairline_v(theme, px(11.)));
                }
                let formatted = format_compact_number(detail.context_used_tokens as f64);
                left_row = left_row.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .flex_shrink_0()
                        .child(status_dot(theme.description, px(5.)))
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(theme.subtitle)
                                .flex_shrink_0()
                                .child("上下文"),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(theme.body)
                                .flex_shrink_0()
                                .child(formatted),
                        ),
                );
            }
        }

        if overflow_count > 0 {
            left_row = left_row.child(hairline_v(theme, px(11.))).child(
                div()
                    .text_size(px(11.5))
                    .text_color(theme.description)
                    .flex_shrink_0()
                    .child(format!("+{overflow_count}")),
            );
        } else if total_chips == 0 {
            left_row = left_row.child(
                div()
                    .text_size(px(11.5))
                    .text_color(theme.helper)
                    .flex_shrink_0()
                    .child("无已启用运行时额度"),
            );
        }

        div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(32.))
            .px(px(12.))
            .bg(theme.background)
            .border_t_1()
            .border_color(theme.hairline)
            .flex_shrink_0()
            .overflow_hidden()
            .child(left_row)
            // Right system status cluster (always `shrink-0`, never wraps)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .flex_shrink_0()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .flex_shrink_0()
                            .child(status_dot(
                                if running_count > 0 {
                                    theme.success
                                } else {
                                    theme.helper
                                },
                                px(5.),
                            ))
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .flex_shrink_0()
                                    .child(format!("运行中 {running_count}")),
                            ),
                    )
                    .child(hairline_v(theme, px(11.)))
                    .child(
                        div()
                            .id("statusbar-waiting-jump")
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .flex_shrink_0()
                            .cursor_pointer()
                            .child(status_dot(
                                if waiting_count > 0 {
                                    theme.warning
                                } else {
                                    theme.helper
                                },
                                px(5.),
                            ))
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(if waiting_count > 0 {
                                        theme.warning_fg
                                    } else {
                                        theme.description
                                    })
                                    .flex_shrink_0()
                                    .child(format!("等你 {waiting_count}")),
                            )
                            .on_click(cx.listener(|this, _, window, cx| {
                                if let Some(first) = this.state.attention.first().cloned() {
                                    this.select_thread(first.thread_id, window, cx);
                                }
                            })),
                    )
                    .child(hairline_v(theme, px(11.)))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(theme.description)
                            .flex_shrink_0()
                            .child(format!("{online_machines}/{total_machines} 台机器")),
                    )
                    .child(hairline_v(theme, px(11.)))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .flex_shrink_0()
                            .child(status_dot(conn_dot, px(5.)))
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .flex_shrink_0()
                                    .child(conn_text),
                            ),
                    ),
            )
    }

    /// Structured popover opened by clicking the bottom-left status bar quota cluster.
    pub fn render_quota_popover(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let quotas = self.state.usage.quotas.clone();
        let hover_weak = theme.fill_weak;

        div()
            .id("quota-popover-backdrop")
            .absolute()
            .inset_0()
            .on_click(cx.listener(|this, _, _, cx| {
                this.quota_popover_open = false;
                cx.notify();
            }))
            .child(
                div()
                    .id("quota-popover-card")
                    .absolute()
                    .left(px(12.))
                    .bottom(px(40.))
                    .w(px(340.))
                    .rounded(px(14.))
                    .bg(theme.popover)
                    .border_1()
                    .border_color(theme.hairline)
                    .shadow(theme.popover_shadow())
                    .p(px(14.))
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .on_click(|_, _, cx| {
                        cx.stop_propagation();
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("已启用运行时额度"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(format!("{} 项", quotas.len())),
                            ),
                    )
                    .child(hairline_h(theme))
                    .children(quotas.into_iter().map(|q| {
                        let low = q.low_remaining_warning || q.remaining_fraction <= 0.15;
                        let bar_color = if low {
                            theme.warning
                        } else {
                            theme.runtime_color(q.runtime)
                        };
                        let pct = format_percent(q.remaining_fraction);
                        let fill_pct = (q.remaining_fraction.clamp(0.0, 1.0) * 100.0) as f32;
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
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
                                            .child(status_dot(theme.runtime_color(q.runtime), px(6.)))
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .text_color(theme.title)
                                                    .child(q.label),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(if low {
                                                theme.warning_fg
                                            } else {
                                                theme.body
                                            })
                                            .child(format!("剩余 {pct}")),
                                    ),
                            )
                            .child(
                                div()
                                    .w_full()
                                    .h(px(5.))
                                    .rounded_full()
                                    .bg(theme.fill_medium)
                                    .overflow_hidden()
                                    .child(
                                        div()
                                            .h_full()
                                            .w(gpui::relative(fill_pct / 100.0))
                                            .rounded_full()
                                            .bg(bar_color),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(theme.helper)
                                    .child(q.resets_in_label),
                            )
                    }))
                    .child(hairline_h(theme))
                    .child(
                        div()
                            .id("quota-popover-open-usage")
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(8.))
                            .py(px(6.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_weak))
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("查看完整用量与限制"),
                            )
                            .child(div().text_size(px(12.)).text_color(theme.helper).child("→"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.quota_popover_open = false;
                                this.active_view = AppView::Usage;
                                cx.notify();
                            })),
                    ),
            )
    }
}
