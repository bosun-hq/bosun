//! Parent-grouped Cross-Machine Task Orchestration view (`tasks_view.rs`).
//! Collapses routine/completed subtasks by default to avoid card spam while highlighting
//! blocked, failed, waiting, or offline-target subtasks with dependencies, progress,
//! machine online status, expand details, cancel, retry, and thread jump actions.

use std::collections::BTreeMap;

use bosun_client_core::{ClientAction, SubtaskStatus, SubtaskView};
use gpui::{
    AnyElement, Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_component::input::Input;
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{
    lucide_icon, neutral_chip, primary_button, secondary_button, status_badge, status_dot,
};
use crate::config::runtime_short_label;
use crate::theme::BosunTheme;

fn subtask_needs_attention(task: &SubtaskView) -> bool {
    matches!(
        task.status,
        SubtaskStatus::WaitingInput | SubtaskStatus::Failed
    ) || !task.machine_online
}

impl BosunApp {
    pub fn render_tasks_view(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut by_parent: BTreeMap<String, (String, Vec<SubtaskView>)> = BTreeMap::new();
        for task in &self.state.subtasks {
            by_parent
                .entry(task.thread_id.clone())
                .or_insert_with(|| (task.thread_title.clone(), Vec::new()))
                .1
                .push(task.clone());
        }

        let mut groups: Vec<(String, String, Vec<SubtaskView>)> = by_parent
            .into_iter()
            .map(|(tid, (title, tasks))| (tid, title, tasks))
            .collect();
        groups.sort_by_key(|(_, _, tasks)| {
            let has_attn = tasks.iter().any(subtask_needs_attention);
            let latest = tasks.iter().map(|t| t.updated_at_ms).max().unwrap_or(0);
            (!has_attn, std::cmp::Reverse(latest))
        });

        let total_attention = self
            .state
            .subtasks
            .iter()
            .filter(|t| subtask_needs_attention(t))
            .count();
        let machines = self.state.machines.clone();
        let rendered_groups: Vec<AnyElement> = groups
            .into_iter()
            .map(|(parent_id, parent_title, tasks)| {
                self.render_parent_task_group(parent_id, parent_title, tasks, theme, cx)
            })
            .collect();

        div()
            .id("tasks-view-scroll")
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.tasks_scroll)
            .bg(theme.background)
            .px(px(32.))
            .py(px(24.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .w_full()
                    .max_w(px(960.))
                    .gap(px(20.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .pb(px(12.))
                            .border_b_1()
                            .border_color(theme.hairline)
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(
                                        div()
                                            .text_size(px(22.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child("跨机器任务编排"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .text_color(theme.description)
                                            .child("按父任务聚合展示；常规/已完成子任务默认折叠，异常与阻塞项高亮展开。"),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .when(total_attention > 0, |el| {
                                        el.child(status_badge(
                                            format!("{total_attention} 项需处理"),
                                            theme.warning_bg,
                                            theme.warning_border,
                                            theme.warning_fg,
                                        ))
                                    })
                                    .child(neutral_chip(
                                        format!("共 {} 项", self.state.subtasks.len()),
                                        theme,
                                    )),
                            ),
                    )
                    // Cross-machine online status pills
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(8.))
                            .children(machines.into_iter().map(|m| {
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .h(px(26.))
                                    .px(px(10.))
                                    .rounded_full()
                                    .bg(if m.online {
                                        theme.fill_weak
                                    } else {
                                        theme.danger_bg
                                    })
                                    .border_1()
                                    .border_color(if m.online {
                                        theme.hairline
                                    } else {
                                        theme.danger_border
                                    })
                                    .text_size(px(12.))
                                    .text_color(if m.online {
                                        theme.subtitle
                                    } else {
                                        theme.danger
                                    })
                                    .child(status_dot(
                                        if m.online { theme.success } else { theme.danger },
                                        px(6.),
                                    ))
                                    .child(format!(
                                        "{} · {}",
                                        m.name,
                                        if m.online { "在线" } else { "离线" }
                                    ))
                            })),
                    )
                    .when(rendered_groups.is_empty(), |el| {
                        el.child(
                            div()
                                .py(px(20.))
                                .text_size(px(13.))
                                .text_color(theme.helper)
                                .child("当前没有跨线程派发的子任务。"),
                        )
                    })
                    .children(rendered_groups),
            )
    }

    fn render_parent_task_group(
        &self,
        parent_id: String,
        parent_title: String,
        tasks: Vec<SubtaskView>,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let attention: Vec<SubtaskView> = tasks
            .iter()
            .filter(|t| subtask_needs_attention(t))
            .cloned()
            .collect();
        let routine: Vec<SubtaskView> = tasks
            .iter()
            .filter(|t| !subtask_needs_attention(t))
            .cloned()
            .collect();
        let running_count = routine
            .iter()
            .filter(|t| matches!(t.status, SubtaskStatus::Running | SubtaskStatus::Queued))
            .count();
        let done_count = routine
            .iter()
            .filter(|t| t.status == SubtaskStatus::Completed)
            .count();

        let routine_key = format!("tasks-routine:{parent_id}");
        let routine_expanded = self.expanded_items.contains(&routine_key);
        let tid_jump = parent_id.clone();
        let hover_weak = theme.fill_weak;
        let has_attention = !attention.is_empty();
        let attention_len = attention.len();
        let routine_len = routine.len();

        let attention_rows: Vec<AnyElement> = attention
            .into_iter()
            .map(|task| self.render_subtask_orchestration_row(task, theme, cx))
            .collect();
        let routine_rows: Vec<AnyElement> = if routine_expanded {
            routine
                .into_iter()
                .map(|task| self.render_subtask_orchestration_row(task, theme, cx))
                .collect()
        } else {
            Vec::new()
        };

        div()
            .flex()
            .flex_col()
            .rounded(px(16.))
            .bg(theme.surface)
            .border_1()
            .border_color(if has_attention {
                theme.warning_border
            } else {
                theme.hairline
            })
            .shadow(theme.card_shadow())
            .overflow_hidden()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.))
                    .px(px(16.))
                    .py(px(12.))
                    .bg(theme.background_medium)
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .min_w_0()
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(parent_title),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .when(has_attention, |el| {
                                        el.child(status_badge(
                                            format!("{attention_len} 需处理"),
                                            theme.warning_bg,
                                            theme.warning_border,
                                            theme.warning_fg,
                                        ))
                                    })
                                    .when(running_count > 0, |el| {
                                        el.child(status_badge(
                                            format!("{running_count} 执行中"),
                                            theme.info_bg,
                                            theme.info_border,
                                            theme.info_fg,
                                        ))
                                    })
                                    .when(done_count > 0, |el| {
                                        el.child(status_badge(
                                            format!("{done_count} 已完成"),
                                            theme.success_bg,
                                            theme.success_border,
                                            theme.success_fg,
                                        ))
                                    }),
                            ),
                    )
                    .child(secondary_button(
                        ElementId::Name(format!("tb-parent-jump-{parent_id}").into()),
                        "定位父会话",
                        theme,
                        cx.listener(move |this, _, window, cx| {
                            this.select_thread(tid_jump.clone(), window, cx);
                        }),
                    )),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .p(px(12.))
                    .children(attention_rows)
                    .when(routine_len > 0, |el| {
                        let key_click = routine_key.clone();
                        el.child(
                            div()
                                .id(ElementId::Name(format!("tb-toggle-{parent_id}").into()))
                                .flex()
                                .items_center()
                                .justify_between()
                                .px(px(12.))
                                .py(px(8.))
                                .rounded(px(10.))
                                .bg(theme.fill_weak)
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover_weak))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(6.))
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme.subtitle)
                                        .child(lucide_icon(
                                            if routine_expanded {
                                                IconName::ChevronDown
                                            } else {
                                                IconName::ChevronRight
                                            },
                                            px(14.),
                                            theme.subtitle,
                                        ))
                                        .child(format!(
                                            "{} {routine_len} 项常规/已完成子任务",
                                            if routine_expanded { "收起" } else { "展开" }
                                        )),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(theme.description)
                                        .child(format!("{running_count} 运行 · {done_count} 完成")),
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if !this.expanded_items.remove(&key_click) {
                                        this.expanded_items.insert(key_click.clone());
                                    }
                                    cx.notify();
                                })),
                        )
                        .when(routine_expanded, |inner| inner.children(routine_rows))
                    }),
            )
            .into_any_element()
    }

    fn render_subtask_orchestration_row(
        &self,
        task: SubtaskView,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let active = matches!(
            task.status,
            SubtaskStatus::WaitingInput | SubtaskStatus::Running | SubtaskStatus::Queued
        );
        let can_retry = task.can_retry
            || matches!(task.status, SubtaskStatus::Failed | SubtaskStatus::Cancelled);
        let replying = self.active_subtask_reply_id.as_deref() == Some(task.id.as_str());
        let detail_key = format!("subtask-detail:{}", task.id);
        let detail_open = self.expanded_items.contains(&detail_key) || subtask_needs_attention(&task);

        let (dot_color, status_label) = match task.status {
            SubtaskStatus::Queued => (theme.helper, "排队中"),
            SubtaskStatus::Running => (theme.info_fg, "执行中"),
            SubtaskStatus::WaitingInput => (theme.warning, "待回复"),
            SubtaskStatus::Paused => (theme.helper, "已暂停"),
            SubtaskStatus::Completed => (theme.success, "已完成"),
            SubtaskStatus::Cancelled => (theme.helper, "已取消"),
            SubtaskStatus::Failed => (theme.danger, "失败"),
        };

        let tid_jump = task
            .child_thread_id
            .clone()
            .unwrap_or_else(|| task.thread_id.clone());
        let tid_cancel = task.thread_id.clone();
        let sid_cancel = task.id.clone();
        let tid_retry = task.thread_id.clone();
        let sid_retry = task.id.clone();
        let tid_reply = task.thread_id.clone();
        let sid_reply = task.id.clone();
        let sid_toggle = task.id.clone();
        let key_detail = detail_key.clone();

        let progress_text = if task.progress_total > 0 {
            Some(format!("{}/{}", task.progress_completed, task.progress_total))
        } else {
            None
        };

        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(12.))
            .rounded(px(12.))
            .bg(theme.background)
            .border_1()
            .border_color(if task.status == SubtaskStatus::Failed {
                theme.danger_border
            } else if subtask_needs_attention(&task) {
                theme.warning_border
            } else {
                theme.hairline
            })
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
                            .min_w_0()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(status_dot(dot_color, px(6.)))
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .truncate()
                                            .child(task.title.clone()),
                                    )
                                    .child(neutral_chip(status_label, theme))
                                    .when_some(progress_text, |el, prog| {
                                        el.child(
                                            div()
                                                .font_family("Menlo")
                                                .text_size(px(11.5))
                                                .text_color(theme.description)
                                                .child(prog),
                                        )
                                    }),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .text_size(px(12.))
                                    .text_color(theme.description)
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .child(status_dot(
                                                if task.machine_online {
                                                    theme.success
                                                } else {
                                                    theme.danger
                                                },
                                                px(6.),
                                            ))
                                            .child(format!(
                                                "{}{}",
                                                if task.machine_name.is_empty() {
                                                    "本机"
                                                } else {
                                                    &task.machine_name
                                                },
                                                if task.machine_online { "" } else { "（离线）" }
                                            )),
                                    )
                                    .child("·")
                                    .child(runtime_short_label(task.runtime))
                                    .when(!task.depends_on.is_empty(), |el| {
                                        el.child(format!("· 依赖: {}", task.depends_on.join(", ")))
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .flex_shrink_0()
                            .when(can_retry, |d| {
                                d.child(secondary_button(
                                    ElementId::Name(format!("tb-retry-{}", task.id).into()),
                                    "重试",
                                    theme,
                                    cx.listener(move |this, _, _, _| {
                                        this.bridge.dispatch(ClientAction::RetrySubtask {
                                            thread_id: tid_retry.clone(),
                                            subtask_id: sid_retry.clone(),
                                        });
                                    }),
                                ))
                            })
                            .when(active, |d| {
                                d.child(secondary_button(
                                    ElementId::Name(format!("tb-reply-toggle-{}", task.id).into()),
                                    "回复",
                                    theme,
                                    cx.listener(move |this, _, _, cx| {
                                        this.active_subtask_reply_id =
                                            if this.active_subtask_reply_id.as_deref()
                                                == Some(sid_toggle.as_str())
                                            {
                                                None
                                            } else {
                                                Some(sid_toggle.clone())
                                            };
                                        cx.notify();
                                    }),
                                ))
                                .child(secondary_button(
                                    ElementId::Name(format!("tb-cancel-{}", task.id).into()),
                                    "取消",
                                    theme,
                                    cx.listener(move |this, _, _, _| {
                                        this.bridge.dispatch(ClientAction::CancelSubtask {
                                            thread_id: tid_cancel.clone(),
                                            subtask_id: sid_cancel.clone(),
                                        });
                                    }),
                                ))
                            })
                            .child(secondary_button(
                                ElementId::Name(format!("tb-detail-{}", task.id).into()),
                                if detail_open { "收起" } else { "详情" },
                                theme,
                                cx.listener(move |this, _, _, cx| {
                                    if !this.expanded_items.remove(&key_detail) {
                                        this.expanded_items.insert(key_detail.clone());
                                    }
                                    cx.notify();
                                }),
                            ))
                            .child(secondary_button(
                                ElementId::Name(format!("tb-jump-{}", task.id).into()),
                                "定位",
                                theme,
                                cx.listener(move |this, _, window, cx| {
                                    this.select_thread(tid_jump.clone(), window, cx);
                                }),
                            )),
                    ),
            )
            .child(
                div()
                    .text_size(px(12.5))
                    .text_color(theme.body)
                    .child(if task.current_action.is_empty() {
                        task.latest_output.clone()
                    } else {
                        task.current_action.clone()
                    }),
            )
            .when_some(task.blocking_reason.clone(), |el, reason| {
                el.child(
                    div()
                        .px(px(10.))
                        .py(px(7.))
                        .rounded(px(8.))
                        .bg(theme.warning_bg)
                        .border_1()
                        .border_color(theme.warning_border)
                        .text_size(px(12.))
                        .text_color(theme.warning_fg)
                        .child(format!("阻塞：{reason}")),
                )
            })
            .when_some(task.error_detail.clone(), |el, err| {
                el.child(
                    div()
                        .px(px(10.))
                        .py(px(7.))
                        .rounded(px(8.))
                        .bg(theme.danger_bg)
                        .border_1()
                        .border_color(theme.danger_border)
                        .font_family("Menlo")
                        .text_size(px(11.5))
                        .text_color(theme.danger)
                        .child(err),
                )
            })
            .when(detail_open, |el| {
                el.child(
                    div()
                        .px(px(10.))
                        .py(px(7.))
                        .rounded(px(8.))
                        .bg(theme.surface)
                        .border_1()
                        .border_color(theme.hairline)
                        .text_size(px(12.))
                        .text_color(theme.description)
                        .child(
                            task.result_summary
                                .clone()
                                .unwrap_or_else(|| task.latest_output.clone()),
                        ),
                )
            })
            .when(replying, |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .pt(px(4.))
                        .child(div().flex_1().child(Input::new(&self.subtask_reply_input)))
                        .child(primary_button(
                            ElementId::Name(format!("tb-send-{}", task.id).into()),
                            "发送回复",
                            theme,
                            cx.listener(move |this, _, window, cx| {
                                let text = this.subtask_reply_input.read(cx).value().to_string();
                                if text.trim().is_empty() {
                                    return;
                                }
                                this.subtask_reply_input
                                    .update(cx, |i, cx| i.set_value("", window, cx));
                                this.active_subtask_reply_id = None;
                                this.bridge.dispatch(ClientAction::ReplySubtask {
                                    thread_id: tid_reply.clone(),
                                    subtask_id: sid_reply.clone(),
                                    text,
                                    question: None,
                                });
                            }),
                        )),
                )
            })
            .into_any_element()
    }
}
