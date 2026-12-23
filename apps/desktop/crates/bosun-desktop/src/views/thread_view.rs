//! Centered 808px workspace thread view with sticky pending-approval batch strip,
//! scrollable timeline rendering every `TimelineItemView`, streaming indicator, and composer.

use gpui::{
    Context, FontWeight, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement,
    Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{lucide_icon, primary_button, secondary_button, status_dot};
use crate::config::AppView;
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_thread_view(
        &mut self,
        theme: &BosunTheme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let Some(detail) = self.state.active_thread.clone() else {
            return div()
                .flex()
                .flex_col()
                .flex_1()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .child(lucide_icon(IconName::MessageSquare, px(24.), theme.helper))
                .child(
                    div()
                        .text_size(px(14.))
                        .text_color(theme.description)
                        .child("选择一个线程，或新建对话开始任务。"),
                )
                .child(primary_button(
                    "empty-new-thread",
                    "新建线程",
                    theme,
                    cx.listener(|this, _, window, cx| {
                        this.active_view = AppView::NewThread;
                        this.composer_input
                            .update(cx, |i, cx| i.focus(window, cx));
                        cx.notify();
                    }),
                ));
        };

        let pending_approvals = self.state.pending_approval_ids_in_active_thread();
        let pending_count = pending_approvals.len();
        let thread_id = detail.summary.id.clone();

        let rendered_items: Vec<_> = detail
            .timeline
            .iter()
            .map(|item| self.render_timeline_item(&thread_id, item, theme, window, cx))
            .collect();

        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .bg(theme.background)
            // Sticky approval banner + Batch Approve bar (`DecideApprovalsBatch`)
            .when(pending_count > 0, |this| {
                this.child(
                    div()
                        .flex()
                        .justify_center()
                        .w_full()
                        .px(px(20.))
                        .py(px(8.))
                        .bg(theme.warning_bg)
                        .border_b_1()
                        .border_color(theme.warning_border)
                        .flex_shrink_0()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .w_full()
                                .max_w(px(808.))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(8.))
                                        .child(status_dot(theme.warning, px(6.)))
                                        .child(
                                            div()
                                                .text_size(px(13.))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(theme.warning_fg)
                                                .child(format!(
                                                    "等待你审批 ({pending_count} 项待处理)"
                                                )),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(8.))
                                        .child(secondary_button(
                                            "sticky-jump-bottom",
                                            "定位到待处理",
                                            theme,
                                            cx.listener(|this, _, _, cx| {
                                                this.timeline_scroll.scroll_to_bottom();
                                                cx.notify();
                                            }),
                                        ))
                                        .child(primary_button(
                                            "sticky-approve-all",
                                            format!("全部批准 ({pending_count})"),
                                            theme,
                                            cx.listener(|this, _, _, cx| {
                                                this.approve_all_in_active_thread(cx);
                                            }),
                                        )),
                                ),
                        ),
                )
            })
            // Scrollable centered 808px timeline column
            .child(
                div()
                    .id("thread-timeline-scroll")
                    .flex()
                    .flex_col()
                    .items_center()
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.timeline_scroll)
                    .px(px(24.))
                    .py(px(20.))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w_full()
                            .max_w(px(808.))
                            .gap(px(16.))
                            .children(rendered_items)
                            // Live streaming block
                            .when(
                                detail.is_running
                                    || detail.streaming_text.is_some()
                                    || detail.streaming_reasoning.is_some(),
                                |col| {
                                    col.child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap(px(6.))
                                            .p(px(14.))
                                            .rounded(px(14.))
                                            .bg(theme.surface)
                                            .border_1()
                                            .border_color(theme.hairline)
                                            .child(
                                                div()
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(6.))
                                                    .child(status_dot(theme.success, px(6.)))
                                                    .child(
                                                        div()
                                                            .text_size(px(12.))
                                                            .font_weight(FontWeight::MEDIUM)
                                                            .text_color(theme.subtitle)
                                                            .child(
                                                                detail
                                                                    .streaming_reasoning
                                                                    .clone()
                                                                    .unwrap_or_else(|| {
                                                                        "正在响应...".into()
                                                                    }),
                                                            ),
                                                    ),
                                            )
                                            .when_some(detail.streaming_text.clone(), |el, st| {
                                                el.when(!st.is_empty(), |d| {
                                                    d.child(
                                                        div()
                                                            .text_size(px(14.))
                                                            .text_color(theme.body)
                                                            .child(st),
                                                    )
                                                })
                                            }),
                                    )
                                },
                            ),
                    ),
            )
            // Bottom centered 808px composer
            .child(
                div()
                    .flex()
                    .justify_center()
                    .w_full()
                    .px(px(24.))
                    .pt(px(8.))
                    .pb(px(16.))
                    .flex_shrink_0()
                    .child(self.render_composer(true, theme, window, cx)),
            )
    }
}
