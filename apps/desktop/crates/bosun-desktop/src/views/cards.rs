//! Structured timeline cards rendering every `TimelineItemView` variant in Bosun's warm-neutral design.

use bosun_client_core::bosun_protocol::ArtifactKind;
use bosun_client_core::{
    ApprovalDecision, ApprovalStatus, ClientAction, NoticeTone, PlanDecision, PlanReviewStatus,
    QuestionReply, SecretRequestStatus, SubtaskStatus, TimelineItemView,
};
use gpui::{
    AnyElement, ClipboardItem, Context, ElementId, FontWeight, InteractiveElement, IntoElement,
    ParentElement, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _,
    px,
};
use gpui_component::input::Input;
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{
    format_bytes, format_duration_ms, format_time_hm, hairline_h, lucide_icon, neutral_chip,
    primary_button, secondary_button, status_badge, status_dot,
};
use crate::config::SplitTab;
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_timeline_item(
        &mut self,
        thread_id: &str,
        item: &TimelineItemView,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match item {
            TimelineItemView::UserMessage {
                text,
                attachments,
                ts_ms,
                ..
            } => self.render_user_message(text, attachments, *ts_ms, theme),

            TimelineItemView::AssistantMessage {
                id,
                markdown,
                streaming,
                model,
                ts_ms,
                ..
            } => self.render_assistant_message(
                id,
                markdown,
                *streaming,
                model.as_deref(),
                *ts_ms,
                theme,
                cx,
            ),

            TimelineItemView::Reasoning {
                id,
                summary,
                text,
                duration_ms,
                streaming,
                ..
            } => self.render_reasoning_card(id, summary, text, *duration_ms, *streaming, theme, cx),

            TimelineItemView::ToolCall {
                id,
                tool,
                title,
                command,
                output,
                status,
                duration_ms,
                ..
            } => self.render_tool_call_card(
                id,
                tool,
                title,
                command.as_deref(),
                output.as_deref(),
                status,
                *duration_ms,
                theme,
                cx,
            ),

            TimelineItemView::FileEdit {
                id,
                path,
                summary,
                diff,
                additions,
                deletions,
                ..
            } => self.render_file_edit_card(
                id, path, summary, diff, *additions, *deletions, theme, cx,
            ),

            TimelineItemView::ApprovalRequest {
                request_id,
                tool,
                title,
                command,
                reason,
                status,
                decision_id,
                ..
            } => self.render_approval_card(
                thread_id,
                request_id,
                tool,
                title,
                command.as_deref(),
                reason.as_deref(),
                *status,
                decision_id.as_deref(),
                theme,
                cx,
            ),

            TimelineItemView::QuestionCard {
                request_id,
                prompt,
                multi_select,
                options,
                selected,
                freeform_answer,
                questions,
                answered,
                skipped,
                ..
            } => self.render_question_card(
                thread_id,
                request_id,
                prompt,
                *multi_select,
                options,
                selected,
                freeform_answer.as_deref(),
                questions,
                *answered,
                *skipped,
                theme,
                cx,
            ),

            TimelineItemView::PlanReview {
                request_id,
                title,
                markdown,
                steps,
                continuous_auto_run,
                status,
                feedback,
                ..
            } => self.render_plan_review_card(
                thread_id,
                request_id,
                title,
                markdown,
                steps,
                *continuous_auto_run,
                *status,
                feedback.as_deref(),
                theme,
                cx,
            ),

            TimelineItemView::SecretRequest {
                request_id,
                env_name,
                description,
                status,
                ..
            } => self.render_secret_card(
                thread_id,
                request_id,
                env_name,
                description,
                *status,
                theme,
                cx,
            ),

            TimelineItemView::SubtaskCard {
                subtask_id,
                title,
                status,
                summary,
                ..
            } => self.render_subtask_card(thread_id, subtask_id, title, *status, summary, theme, cx),

            TimelineItemView::SubagentCard {
                agent_name,
                role,
                status,
                summary,
                ..
            } => self.render_subagent_card(agent_name, role, status, summary, theme, cx),

            TimelineItemView::ArtifactCard {
                artifact_id,
                title,
                artifact_kind,
                entry,
                byte_len,
                preview_url,
                version,
                deleted,
                ..
            } => self.render_artifact_card(
                thread_id,
                artifact_id,
                title,
                *artifact_kind,
                entry.as_deref(),
                *byte_len,
                preview_url.as_deref(),
                *version,
                *deleted,
                theme,
                cx,
            ),

            TimelineItemView::Notice { tone, text, .. } => {
                self.render_notice_card(*tone, text, theme)
            }
            TimelineItemView::StepList { .. } => {
                self.render_notice_card(NoticeTone::Info, &item.searchable_text(), theme)
            }
            TimelineItemView::ThreadResult { markdown, .. } => {
                self.render_notice_card(NoticeTone::Success, markdown, theme)
            }
        }
    }

    fn render_user_message(
        &self,
        text: &str,
        attachments: &[String],
        ts_ms: i64,
        theme: &BosunTheme,
    ) -> AnyElement {
        div()
            .flex()
            .justify_end()
            .w_full()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .items_end()
                    .gap(px(6.))
                    .max_w(px(600.))
                    .child(
                        div()
                            .px(px(14.))
                            .py(px(10.))
                            .rounded(px(16.))
                            .bg(theme.fill)
                            .text_size(px(14.))
                            .text_color(theme.title)
                            .child(text.to_owned()),
                    )
                    .when(!attachments.is_empty(), |this| {
                        this.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .justify_end()
                                .gap(px(6.))
                                .children(attachments.iter().map(|name| {
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(5.))
                                        .h(px(24.))
                                        .px(px(9.))
                                        .rounded_full()
                                        .bg(theme.surface)
                                        .border_1()
                                        .border_color(theme.hairline)
                                        .text_size(px(11.5))
                                        .text_color(theme.subtitle)
                                        .child(lucide_icon(IconName::File, px(12.), theme.helper))
                                        .child(name.clone())
                                })),
                        )
                    })
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(theme.helper)
                            .child(format_time_hm(ts_ms)),
                    ),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_assistant_message(
        &self,
        id: &str,
        markdown: &str,
        streaming: bool,
        model: Option<&str>,
        ts_ms: i64,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let blocks = render_markdown_blocks(id, markdown, theme, cx);
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .w_full()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child(model.unwrap_or("Assistant").to_owned()),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(theme.helper)
                            .child(format_time_hm(ts_ms)),
                    )
                    .when(streaming, |this| {
                        this.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(5.))
                                .child(status_dot(theme.success, px(6.)))
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(theme.description)
                                        .child("生成中"),
                                ),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .text_size(px(14.))
                    .text_color(theme.body)
                    .children(blocks),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_reasoning_card(
        &self,
        id: &str,
        summary: &str,
        text: &str,
        duration_ms: Option<u64>,
        streaming: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let expanded = self.expanded_items.contains(id);
        let item_id = id.to_owned();
        let hover_weak = theme.fill_weak;
        let label = match duration_ms {
            Some(ms) => format!("思考过程 · {}", format_duration_ms(ms)),
            None if streaming => "正在思考...".to_owned(),
            None => "思考过程".to_owned(),
        };

        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .w_full()
            .child(
                div()
                    .id(ElementId::Name(format!("reasoning-toggle-{id}").into()))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(8.))
                    .py(px(5.))
                    .rounded(px(8.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_weak))
                    .child(lucide_icon(
                        if expanded {
                            IconName::ChevronDown
                        } else {
                            IconName::ChevronRight
                        },
                        px(13.),
                        theme.helper,
                    ))
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child(label),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(theme.helper)
                            .truncate()
                            .child(summary.to_owned()),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.expanded_items.remove(&item_id) {
                            this.expanded_items.insert(item_id.clone());
                        }
                        cx.notify();
                    })),
            )
            .when(expanded, |this| {
                this.child(
                    div()
                        .ml(px(14.))
                        .pl(px(12.))
                        .border_l_2()
                        .border_color(theme.hairline)
                        .text_size(px(13.))
                        .text_color(theme.description)
                        .child(text.to_owned()),
                )
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_tool_call_card(
        &self,
        id: &str,
        tool: &str,
        title: &str,
        command: Option<&str>,
        output: Option<&str>,
        status: &str,
        duration_ms: Option<u64>,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let failed = status.eq_ignore_ascii_case("failed") || status.eq_ignore_ascii_case("error");
        let toggled = self.expanded_items.contains(id);
        // Failed tools auto-expand unless user explicitly collapsed them
        let expanded = if failed { !toggled } else { toggled };

        let dot_color = if failed {
            theme.danger
        } else if status.eq_ignore_ascii_case("running") {
            theme.warning
        } else {
            theme.success
        };

        let item_id = id.to_owned();
        let hover_weak = theme.fill_weak;

        div()
            .flex()
            .flex_col()
            .rounded(px(12.))
            .bg(theme.surface)
            .border_1()
            .border_color(if failed {
                theme.danger_border
            } else {
                theme.hairline
            })
            .overflow_hidden()
            .child(
                div()
                    .id(ElementId::Name(format!("tool-toggle-{id}").into()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(9.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_weak))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .min_w_0()
                            .child(lucide_icon(
                                if expanded {
                                    IconName::ChevronDown
                                } else {
                                    IconName::ChevronRight
                                },
                                px(13.),
                                theme.helper,
                            ))
                            .child(status_dot(dot_color, px(6.)))
                            .child(neutral_chip(tool.to_owned(), theme))
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(title.to_owned()),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .flex_shrink_0()
                            .when_some(duration_ms, |this, ms| {
                                this.child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(theme.helper)
                                        .child(format_duration_ms(ms)),
                                )
                            })
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(if failed {
                                        theme.danger
                                    } else {
                                        theme.description
                                    })
                                    .child(if failed {
                                        "失败"
                                    } else if status == "running" {
                                        "执行中"
                                    } else {
                                        "已完成"
                                    }),
                            ),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.expanded_items.remove(&item_id) {
                            this.expanded_items.insert(item_id.clone());
                        }
                        cx.notify();
                    })),
            )
            .when(expanded, |this| {
                this.child(hairline_h(theme)).child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(8.))
                        .p(px(12.))
                        .bg(theme.background_medium)
                        .when_some(command, |el, cmd| {
                            el.child(
                                div()
                                    .px(px(10.))
                                    .py(px(7.))
                                    .rounded(px(8.))
                                    .bg(theme.surface)
                                    .border_1()
                                    .border_color(theme.hairline)
                                    .font_family("Menlo")
                                    .text_size(px(12.))
                                    .text_color(theme.code_fg)
                                    .child(format!("$ {cmd}")),
                            )
                        })
                        .when_some(output, |el, out| {
                            el.child(
                                div()
                                    .px(px(10.))
                                    .py(px(8.))
                                    .rounded(px(8.))
                                    .bg(theme.terminal_bg)
                                    .font_family("Menlo")
                                    .text_size(px(12.))
                                    .text_color(theme.terminal_fg)
                                    .child(out.to_owned()),
                            )
                        }),
                )
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_file_edit_card(
        &self,
        id: &str,
        path: &str,
        summary: &str,
        diff: &str,
        additions: u32,
        deletions: u32,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let collapsed = self.expanded_items.contains(id); // default open for readability
        let item_id = id.to_owned();
        let hover_weak = theme.fill_weak;

        div()
            .flex()
            .flex_col()
            .rounded(px(14.))
            .bg(theme.surface)
            .border_1()
            .border_color(theme.hairline)
            .shadow(theme.card_shadow())
            .overflow_hidden()
            .child(
                div()
                    .id(ElementId::Name(format!("diff-toggle-{id}").into()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .px(px(14.))
                    .py(px(10.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_weak))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .min_w_0()
                            .child(lucide_icon(IconName::FileDiff, px(15.), theme.subtitle))
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(path.to_owned()),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(12.))
                                    .text_color(theme.diff_add_fg)
                                    .child(format!("+{additions}")),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(12.))
                                    .text_color(theme.diff_del_fg)
                                    .child(format!("-{deletions}")),
                            ),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.expanded_items.remove(&item_id) {
                            this.expanded_items.insert(item_id.clone());
                        }
                        cx.notify();
                    })),
            )
            .when(!collapsed, |this| {
                this.child(hairline_h(theme))
                    .when(!summary.is_empty(), |el| {
                        el.child(
                            div()
                                .px(px(14.))
                                .py(px(7.))
                                .bg(theme.background)
                                .text_size(px(12.))
                                .text_color(theme.description)
                                .child(summary.to_owned()),
                        )
                        .child(hairline_h(theme))
                    })
                    .child(render_unified_diff(diff, theme))
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_approval_card(
        &self,
        thread_id: &str,
        request_id: &str,
        tool: &str,
        title: &str,
        command: Option<&str>,
        reason: Option<&str>,
        status: ApprovalStatus,
        decision_id: Option<&str>,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_pending = status == ApprovalStatus::Pending;
        let tid1 = thread_id.to_owned();
        let req1 = request_id.to_owned();
        let tid2 = thread_id.to_owned();
        let req2 = request_id.to_owned();
        let tid3 = thread_id.to_owned();
        let req3 = request_id.to_owned();

        let status_pill = match status {
            ApprovalStatus::Pending => {
                status_badge("待审批", theme.warning_bg, theme.warning_border, theme.warning_fg)
            }
            ApprovalStatus::ApprovedOnce => {
                status_badge("已批准一次", theme.success_bg, theme.success_border, theme.success_fg)
            }
            ApprovalStatus::ApprovedSession => {
                status_badge("本会话已允许", theme.success_bg, theme.success_border, theme.success_fg)
            }
            ApprovalStatus::Denied => {
                status_badge("已拒绝", theme.danger_bg, theme.danger_border, theme.danger)
            }
            ApprovalStatus::Cancelled => status_badge("已取消", theme.fill, theme.hairline, theme.description),
        };

        div()
            .flex()
            .flex_col()
            .rounded(px(16.))
            .bg(theme.surface)
            .border_1()
            .border_color(if is_pending {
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
                    .px(px(16.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .min_w_0()
                            .child(lucide_icon(
                                IconName::Shield,
                                px(16.),
                                if is_pending {
                                    theme.warning_fg
                                } else {
                                    theme.subtitle
                                },
                            ))
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(title.to_owned()),
                            )
                            .child(neutral_chip(tool.to_owned(), theme)),
                    )
                    .child(status_pill),
            )
            .child(hairline_h(theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .p(px(16.))
                    .when_some(command, |el, cmd| {
                        el.child(
                            div()
                                .px(px(12.))
                                .py(px(9.))
                                .rounded(px(8.))
                                .bg(theme.background_medium)
                                .border_1()
                                .border_color(theme.hairline)
                                .font_family("Menlo")
                                .text_size(px(12.5))
                                .text_color(theme.code_fg)
                                .child(cmd.to_owned()),
                        )
                    })
                    .when_some(reason, |el, r| {
                        el.child(
                            div()
                                .text_size(px(12.5))
                                .text_color(theme.description)
                                .child(r.to_owned()),
                        )
                    })
                    .when_some(decision_id, |el, did| {
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .font_family("Menlo")
                                .text_size(px(11.5))
                                .text_color(theme.helper)
                                .child(lucide_icon(IconName::Check, px(12.), theme.success_fg))
                                .child(format!("Ed25519 回执：{did}")),
                        )
                    }),
            )
            .when(is_pending, |this| {
                this.child(hairline_h(theme)).child(
                    div()
                        .flex()
                        .items_center()
                        .justify_end()
                        .gap(px(8.))
                        .px(px(16.))
                        .py(px(10.))
                        .bg(theme.background)
                        .child(secondary_button(
                            ElementId::Name(format!("apr-deny-{request_id}").into()),
                            "拒绝",
                            theme,
                            cx.listener(move |this, _, _, _| {
                                this.bridge.dispatch(ClientAction::DecideApproval {
                                    thread_id: tid3.clone(),
                                    request_id: req3.clone(),
                                    decision: ApprovalDecision::Deny,
                                    feedback: None,
                                });
                            }),
                        ))
                        .child(secondary_button(
                            ElementId::Name(format!("apr-session-{request_id}").into()),
                            "本会话允许",
                            theme,
                            cx.listener(move |this, _, _, _| {
                                this.bridge.dispatch(ClientAction::DecideApproval {
                                    thread_id: tid2.clone(),
                                    request_id: req2.clone(),
                                    decision: ApprovalDecision::AllowForSession,
                                    feedback: None,
                                });
                            }),
                        ))
                        .child(primary_button(
                            ElementId::Name(format!("apr-once-{request_id}").into()),
                            "批准一次",
                            theme,
                            cx.listener(move |this, _, _, _| {
                                this.bridge.dispatch(ClientAction::DecideApproval {
                                    thread_id: tid1.clone(),
                                    request_id: req1.clone(),
                                    decision: ApprovalDecision::AllowOnce,
                                    feedback: None,
                                });
                            }),
                        )),
                )
            })
            .into_any_element()
    }

    /// Sends a question reply, keeping the picked options and typed text until it is accepted.
    fn reply_to_question(
        &mut self,
        thread_id: String,
        request_id: String,
        reply: QuestionReply,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let clears_input = matches!(&reply, QuestionReply::First { freeform: Some(_), .. });
        let rx = self.bridge.dispatch_for_result(ClientAction::AnswerQuestion {
            thread_id,
            request_id: request_id.clone(),
            reply,
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(res) = rx.recv().await {
                let _ = this.update_in(cx, |app, window, cx| match res {
                    Ok(_) => {
                        app.question_selections.remove(&request_id);
                        if clears_input {
                            app.question_freeform_input
                                .update(cx, |i, cx| i.set_value("", window, cx));
                        }
                        cx.notify();
                    }
                    Err(err) => {
                        app.set_local_toast(NoticeTone::Error, format!("提交回答失败：{err}"), cx);
                    }
                });
            }
        })
        .detach();
    }

    #[allow(clippy::too_many_arguments)]
    fn render_question_card(
        &self,
        thread_id: &str,
        request_id: &str,
        prompt: &str,
        multi_select: bool,
        options: &[bosun_client_core::QuestionOption],
        selected: &[String],
        freeform_answer: Option<&str>,
        questions: &[serde_json::Value],
        answered: bool,
        skipped: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let local_selected = self
            .question_selections
            .get(request_id)
            .cloned()
            .unwrap_or_else(|| selected.to_vec());
        let tid_submit = thread_id.to_owned();
        let req_submit = request_id.to_owned();
        let tid_skip = thread_id.to_owned();
        let req_skip = request_id.to_owned();
        // This card shows one question; the daemon needs an answer to each of them.
        let single = questions.len() <= 1;
        let allow_other = questions.first().is_none_or(|q| {
            q.get("allowOther")
                .or_else(|| q.get("allow_other"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false)
        });
        let hover_weak = theme.fill_weak;

        div()
            .flex()
            .flex_col()
            .rounded(px(16.))
            .bg(theme.surface)
            .border_1()
            .border_color(if answered {
                theme.hairline
            } else {
                theme.border
            })
            .shadow(theme.card_shadow())
            .overflow_hidden()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(16.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(lucide_icon(IconName::MessageSquare, px(15.), theme.subtitle))
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(prompt.to_owned()),
                            ),
                    )
                    .when(answered, |this| {
                        this.child(status_badge(
                            if skipped { "已跳过" } else { "已回答" },
                            theme.success_bg,
                            theme.success_border,
                            theme.success_fg,
                        ))
                    }),
            )
            .child(hairline_h(theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .p(px(16.))
                    .children(options.iter().map(|opt| {
                        let is_picked = local_selected.contains(&opt.id)
                            || local_selected.contains(&opt.label);
                        let req_id_opt = request_id.to_owned();
                        let opt_id = opt.id.clone();

                        div()
                            .id(ElementId::Name(
                                format!("qopt-{request_id}-{}", opt.id).into(),
                            ))
                            .flex()
                            .items_start()
                            .gap(px(10.))
                            .px(px(12.))
                            .py(px(10.))
                            .rounded(px(10.))
                            .border_1()
                            .border_color(if is_picked {
                                theme.primary
                            } else {
                                theme.hairline
                            })
                            .bg(if is_picked {
                                theme.fill_weak
                            } else {
                                theme.surface
                            })
                            .when(!answered, |el| {
                                el.cursor_pointer().hover(move |s| s.bg(hover_weak))
                            })
                            .child(
                                div()
                                    .mt(px(2.))
                                    .size(px(14.))
                                    .rounded_full()
                                    .border_1()
                                    .border_color(if is_picked {
                                        theme.primary
                                    } else {
                                        theme.border
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when(is_picked, |dot| {
                                        dot.child(status_dot(theme.primary, px(7.)))
                                    }),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child(opt.label.clone()),
                                    )
                                    .when_some(opt.description.clone(), |d, desc| {
                                        d.child(
                                            div()
                                                .text_size(px(12.))
                                                .text_color(theme.description)
                                                .child(desc),
                                        )
                                    }),
                            )
                            .when(!answered, |el| {
                                el.on_click(cx.listener(move |this, _, _, cx| {
                                    let entry = this
                                        .question_selections
                                        .entry(req_id_opt.clone())
                                        .or_default();
                                    if multi_select {
                                        if let Some(pos) =
                                            entry.iter().position(|x| x == &opt_id)
                                        {
                                            entry.remove(pos);
                                        } else {
                                            entry.push(opt_id.clone());
                                        }
                                    } else {
                                        entry.clear();
                                        entry.push(opt_id.clone());
                                    }
                                    cx.notify();
                                }))
                            })
                    }))
                    .when(!answered && !single, |el| {
                        el.child(
                            div()
                                .text_size(px(12.5))
                                .text_color(theme.description)
                                .child(format!(
                                    "共有 {} 个问题，请在网页或手机端回答。",
                                    questions.len()
                                )),
                        )
                    })
                    .when(!answered, |el| {
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .pt(px(4.))
                                .child(div().flex_1().when(single && allow_other, |d| {
                                    d.child(Input::new(&self.question_freeform_input))
                                }))
                                .child(secondary_button(
                                    ElementId::Name(format!("q-skip-{request_id}").into()),
                                    "跳过",
                                    theme,
                                    cx.listener(move |this, _, window, cx| {
                                        this.reply_to_question(
                                            tid_skip.clone(),
                                            req_skip.clone(),
                                            QuestionReply::Skip,
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .when(single, |row| {
                                    row.child(primary_button(
                                        ElementId::Name(format!("q-submit-{request_id}").into()),
                                        "提交回答",
                                        theme,
                                        cx.listener(move |this, _, window, cx| {
                                            let picked = this
                                                .question_selections
                                                .get(&req_submit)
                                                .cloned()
                                                .unwrap_or_default();
                                            let freeform = allow_other
                                                .then(|| {
                                                    this.question_freeform_input
                                                        .read(cx)
                                                        .value()
                                                        .to_string()
                                                })
                                                .filter(|free| !free.trim().is_empty());
                                            if picked.is_empty() && freeform.is_none() {
                                                this.set_local_toast(
                                                    NoticeTone::Warning,
                                                    "请选择一个选项或输入回答",
                                                    cx,
                                                );
                                                return;
                                            }
                                            this.reply_to_question(
                                                tid_submit.clone(),
                                                req_submit.clone(),
                                                QuestionReply::First {
                                                    selected: picked,
                                                    freeform,
                                                },
                                                window,
                                                cx,
                                            );
                                        }),
                                    ))
                                }),
                        )
                    })
                    .when(answered, |el| {
                        el.when_some(freeform_answer, |d, ans| {
                            d.child(
                                div()
                                    .text_size(px(12.5))
                                    .text_color(theme.description)
                                    .child(format!("补充说明：{ans}")),
                            )
                        })
                    }),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_plan_review_card(
        &self,
        thread_id: &str,
        request_id: &str,
        title: &str,
        markdown: &str,
        steps: &[String],
        continuous_auto_run: bool,
        status: PlanReviewStatus,
        feedback: Option<&str>,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_pending = status == PlanReviewStatus::Pending;
        let tid_ok = thread_id.to_owned();
        let req_ok = request_id.to_owned();
        let tid_rev = thread_id.to_owned();
        let req_rev = request_id.to_owned();

        let badge = match status {
            PlanReviewStatus::Pending => {
                status_badge("待确认计划", theme.info_bg, theme.info_border, theme.info_fg)
            }
            PlanReviewStatus::Approved => status_badge(
                if continuous_auto_run {
                    "已一次确认 · 连续执行"
                } else {
                    "已批准执行"
                },
                theme.success_bg,
                theme.success_border,
                theme.success_fg,
            ),
            PlanReviewStatus::ChangesRequested => {
                status_badge("已发回修改", theme.warning_bg, theme.warning_border, theme.warning_fg)
            }
        };

        let blocks = if steps.is_empty() {
            render_markdown_blocks(request_id, markdown, theme, cx)
        } else {
            Vec::new()
        };

        div()
            .flex()
            .flex_col()
            .rounded(px(16.))
            .bg(theme.surface)
            .border_1()
            .border_color(theme.hairline)
            .shadow(theme.card_shadow())
            .overflow_hidden()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(16.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(lucide_icon(IconName::ListChecks, px(16.), theme.subtitle))
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(title.to_owned()),
                            ),
                    )
                    .child(badge),
            )
            .child(hairline_h(theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .p(px(16.))
                    .text_size(px(13.5))
                    .text_color(theme.body)
                    .when(!steps.is_empty(), |el| {
                        el.children(steps.iter().enumerate().map(|(idx, step)| {
                            div()
                                .flex()
                                .items_start()
                                .gap(px(8.))
                                .child(
                                    div()
                                        .w(px(20.))
                                        .h(px(20.))
                                        .rounded_full()
                                        .bg(if status == PlanReviewStatus::Approved {
                                            theme.success_bg
                                        } else {
                                            theme.fill_weak
                                        })
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .flex_shrink_0()
                                        .text_size(px(11.5))
                                        .text_color(if status == PlanReviewStatus::Approved {
                                            theme.success_fg
                                        } else {
                                            theme.description
                                        })
                                        .child(format!("{}", idx + 1)),
                                )
                                .child(div().flex_1().child(step.clone()))
                        }))
                    })
                    .when(steps.is_empty(), |el| el.children(blocks))
                    .when(is_pending, |el| {
                        el.child(
                            div()
                                .pt(px(2.))
                                .text_size(px(12.))
                                .text_color(theme.description)
                                .child("确认一次后将在授权范围内连续推进，不再逐步弹出审批卡。"),
                        )
                    })
                    .when_some(feedback, |el, fb| {
                        el.child(
                            div()
                                .mt(px(4.))
                                .p(px(10.))
                                .rounded(px(8.))
                                .bg(theme.background_medium)
                                .text_size(px(12.5))
                                .text_color(theme.subtitle)
                                .child(format!("修改意见：{fb}")),
                        )
                    }),
            )
            .when(is_pending, |this| {
                this.child(hairline_h(theme)).child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(16.))
                        .py(px(10.))
                        .bg(theme.background)
                        .child(div().flex_1().child(Input::new(&self.plan_feedback_input)))
                        .child(secondary_button(
                            ElementId::Name(format!("plan-rev-{request_id}").into()),
                            "反馈重拟",
                            theme,
                            cx.listener(move |this, _, window, cx| {
                                this.decide_plan_for_request(
                                    tid_rev.clone(),
                                    req_rev.clone(),
                                    PlanDecision::RequestChanges,
                                    window,
                                    cx,
                                );
                            }),
                        ))
                        .child(primary_button(
                            ElementId::Name(format!("plan-ok-{request_id}").into()),
                            "确认并执行",
                            theme,
                            cx.listener(move |this, _, window, cx| {
                                this.decide_plan_for_request(
                                    tid_ok.clone(),
                                    req_ok.clone(),
                                    PlanDecision::Approve,
                                    window,
                                    cx,
                                );
                            }),
                        )),
                )
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_secret_card(
        &self,
        thread_id: &str,
        request_id: &str,
        env_name: &str,
        description: &str,
        status: SecretRequestStatus,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_pending = status == SecretRequestStatus::Pending;
        let tid = thread_id.to_owned();
        let req = request_id.to_owned();
        let tid_decline = thread_id.to_owned();
        let req_decline = request_id.to_owned();

        let badge = match status {
            SecretRequestStatus::Pending => {
                status_badge("待提供密钥", theme.warning_bg, theme.warning_border, theme.warning_fg)
            }
            SecretRequestStatus::Submitted => {
                status_badge("已加密投递", theme.success_bg, theme.success_border, theme.success_fg)
            }
            SecretRequestStatus::Cancelled => {
                status_badge("已取消", theme.fill, theme.hairline, theme.description)
            }
            SecretRequestStatus::Deleted => {
                status_badge("已删除", theme.fill, theme.hairline, theme.description)
            }
        };

        div()
            .flex()
            .flex_col()
            .rounded(px(16.))
            .bg(theme.surface)
            .border_1()
            .border_color(if is_pending {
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
                    .px(px(16.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(lucide_icon(IconName::Key, px(15.), theme.warning_fg))
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(env_name.to_owned()),
                            ),
                    )
                    .child(badge),
            )
            .child(hairline_h(theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .p(px(16.))
                    .child(
                        div()
                            .text_size(px(13.))
                            .text_color(theme.body)
                            .child(description.to_owned()),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(theme.description)
                            .child("密钥加密后只发送给目标机器，并按该请求提供的最小暴露方式投递（use 优先，其次运行时登录，最后文件）；本客户端不保存明文，也不写入本地缓存与日志。"),
                    )
                    .when(is_pending, |el| {
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .pt(px(4.))
                                .child(
                                    div()
                                        .flex_1()
                                        .child(Input::new(&self.secret_input).mask_toggle()),
                                )
                                .child(secondary_button(
                                    ElementId::Name(format!("secret-decline-{request_id}").into()),
                                    "拒绝",
                                    theme,
                                    cx.listener(move |this, _, window, cx| {
                                        this.decline_secret_for_request(
                                            tid_decline.clone(),
                                            req_decline.clone(),
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .child(primary_button(
                                    ElementId::Name(format!("secret-submit-{request_id}").into()),
                                    "加密提交",
                                    theme,
                                    cx.listener(move |this, _, window, cx| {
                                        this.submit_secret_for_request(
                                            tid.clone(),
                                            req.clone(),
                                            window,
                                            cx,
                                        );
                                    }),
                                )),
                        )
                    }),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_subtask_card(
        &self,
        thread_id: &str,
        subtask_id: &str,
        title: &str,
        status: SubtaskStatus,
        summary: &str,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (dot_color, status_label) = match status {
            SubtaskStatus::Queued => (theme.helper, "排队中"),
            SubtaskStatus::Running => (theme.success, "执行中"),
            SubtaskStatus::WaitingInput => (theme.warning, "等待回复"),
            SubtaskStatus::Paused => (theme.helper, "已暂停"),
            SubtaskStatus::Completed => (theme.success, "已完成"),
            SubtaskStatus::Cancelled => (theme.helper, "已取消"),
            SubtaskStatus::Failed => (theme.danger, "失败"),
        };
        let active = matches!(
            status,
            SubtaskStatus::Queued | SubtaskStatus::Running | SubtaskStatus::WaitingInput
        );
        let tid_cancel = thread_id.to_owned();
        let sid_cancel = subtask_id.to_owned();
        let tid_reply = thread_id.to_owned();
        let sid_reply = subtask_id.to_owned();
        let sid_toggle = subtask_id.to_owned();
        let replying = self.active_subtask_reply_id.as_deref() == Some(subtask_id);

        div()
            .flex()
            .flex_col()
            .rounded(px(14.))
            .bg(theme.surface)
            .border_1()
            .border_color(theme.hairline)
            .p(px(14.))
            .gap(px(8.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .min_w_0()
                            .child(status_dot(dot_color, px(6.)))
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(title.to_owned()),
                            )
                            .child(neutral_chip(status_label, theme)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .flex_shrink_0()
                            .when(active, |el| {
                                el.child(secondary_button(
                                    ElementId::Name(format!("sub-reply-btn-{subtask_id}").into()),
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
                                    ElementId::Name(format!("sub-stop-btn-{subtask_id}").into()),
                                    "停止",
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
                                ElementId::Name(format!("sub-split-btn-{subtask_id}").into()),
                                "侧栏查看",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.split_open = true;
                                    this.split_tab = SplitTab::Details;
                                    cx.notify();
                                }),
                            )),
                    ),
            )
            .child(
                div()
                    .text_size(px(12.5))
                    .text_color(theme.description)
                    .child(summary.to_owned()),
            )
            .when(replying, |this| {
                this.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .pt(px(4.))
                        .child(div().flex_1().child(Input::new(&self.subtask_reply_input)))
                        .child(primary_button(
                            ElementId::Name(format!("sub-send-{subtask_id}").into()),
                            "发送",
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

    fn render_subagent_card(
        &self,
        agent_name: &str,
        role: &str,
        status: &str,
        summary: &str,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let dot = if status == "running" {
            theme.warning
        } else {
            theme.success
        };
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
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(lucide_icon(IconName::Bot, px(15.), theme.subtitle))
                            .child(status_dot(dot, px(6.)))
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(agent_name.to_owned()),
                            )
                            .child(neutral_chip(role.to_owned(), theme)),
                    )
                    .child(secondary_button(
                        ElementId::Name(format!("sa-open-{agent_name}").into()),
                        "详情",
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.split_open = true;
                            this.split_tab = SplitTab::Details;
                            cx.notify();
                        }),
                    )),
            )
            .child(
                div()
                    .text_size(px(12.5))
                    .text_color(theme.description)
                    .child(summary.to_owned()),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_artifact_card(
        &self,
        thread_id: &str,
        artifact_id: &str,
        title: &str,
        kind: ArtifactKind,
        entry: Option<&str>,
        byte_len: u64,
        preview_url: Option<&str>,
        version: u64,
        deleted: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let kind_label = match kind {
            ArtifactKind::Html => "HTML",
            ArtifactKind::Site => "Site",
            ArtifactKind::Markdown => "Markdown",
            ArtifactKind::Text => "Text",
            ArtifactKind::Json => "JSON",
            ArtifactKind::Image => "Image",
            ArtifactKind::Pdf => "PDF",
            ArtifactKind::Binary => "Binary",
        };
        let tid = thread_id.to_owned();
        let aid = artifact_id.to_owned();

        div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.))
            .p(px(14.))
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
                    .min_w_0()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(lucide_icon(IconName::Layers, px(16.), theme.subtitle))
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .truncate()
                                    .child(title.to_owned()),
                            )
                            .child(neutral_chip(kind_label, theme)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .text_size(px(12.))
                            .text_color(theme.description)
                            .child(format_bytes(byte_len))
                            .when_some(entry, |el, e| {
                                el.child("·").child(
                                    div()
                                        .font_family("Menlo")
                                        .text_size(px(11.5))
                                        .child(e.to_owned()),
                                )
                            })
                            .child("·")
                            .child(if deleted {
                                format!("v{version} · 已删除")
                            } else {
                                format!("v{version} · 127.0.0.1 沙盒预览")
                            }),
                    )
                    .when_some(preview_url, |el, url| {
                        el.child(
                            div()
                                .font_family("Menlo")
                                .text_size(px(11.))
                                .text_color(theme.info_fg)
                                .truncate()
                                .child(url.to_owned()),
                        )
                    }),
            )
            .when(!deleted, |el| {
                el.child(
                    primary_button(
                        ElementId::Name(format!("artifact-open-{artifact_id}").into()),
                        "在浏览器中打开",
                        theme,
                        cx.listener(move |this, _, _, cx| {
                            this.open_artifact_in_browser(tid.clone(), aid.clone(), cx);
                        }),
                    )
                    .child(lucide_icon(
                        IconName::ExternalLink,
                        px(13.),
                        theme.primary_foreground,
                    )),
                )
            })
            .into_any_element()
    }

    fn render_notice_card(
        &self,
        tone: NoticeTone,
        text: &str,
        theme: &BosunTheme,
    ) -> AnyElement {
        let (bg, border, fg, icon) = match tone {
            NoticeTone::Info => (theme.info_bg, theme.info_border, theme.info_fg, IconName::Info),
            NoticeTone::Success => (
                theme.success_bg,
                theme.success_border,
                theme.success_fg,
                IconName::CircleCheck,
            ),
            NoticeTone::Warning => (
                theme.warning_bg,
                theme.warning_border,
                theme.warning_fg,
                IconName::TriangleAlert,
            ),
            NoticeTone::Error => (
                theme.danger_bg,
                theme.danger_border,
                theme.danger,
                IconName::CircleAlert,
            ),
        };
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(9.))
            .rounded(px(10.))
            .bg(bg)
            .border_1()
            .border_color(border)
            .text_size(px(12.5))
            .text_color(fg)
            .child(lucide_icon(icon, px(15.), fg))
            .child(text.to_owned())
            .into_any_element()
    }
}

/// Renders a unified diff string using Bosun's exact `--diff-*` tokens and line-number gutter.
pub fn render_unified_diff(diff: &str, theme: &BosunTheme) -> AnyElement {
    let mut rows = Vec::new();
    let mut old_ln: u32 = 1;
    let mut new_ln: u32 = 1;

    for line in diff.lines() {
        if line.starts_with("@@") {
            // Parse @@ -old,count +new,count @@
            if let Some((left, right)) = line.split_once('+') {
                if let Some(o) = left.split('-').nth(1) {
                    if let Some(n) = o.split([',', ' ']).next().and_then(|s| s.parse::<u32>().ok())
                    {
                        old_ln = n;
                    }
                }
                if let Some(n) = right
                    .split([',', ' '])
                    .next()
                    .and_then(|s| s.parse::<u32>().ok())
                {
                    new_ln = n;
                }
            }
            rows.push(
                div()
                    .flex()
                    .w_full()
                    .px(px(12.))
                    .py(px(4.))
                    .bg(theme.background_medium)
                    .font_family("Menlo")
                    .text_size(px(11.5))
                    .text_color(theme.diff_gutter)
                    .child(line.to_owned()),
            );
            continue;
        }

        let (row_bg, gutter_bg, bar_color, text_color, lnum, rnum) = if line.starts_with('+') {
            let n = new_ln;
            new_ln += 1;
            (
                theme.diff_add,
                theme.diff_add_gutter,
                Some(theme.diff_add_bar),
                theme.diff_add_fg,
                String::new(),
                n.to_string(),
            )
        } else if line.starts_with('-') {
            let o = old_ln;
            old_ln += 1;
            (
                theme.diff_del,
                theme.diff_del_gutter,
                Some(theme.diff_del_bar),
                theme.diff_del_fg,
                o.to_string(),
                String::new(),
            )
        } else {
            let o = old_ln;
            let n = new_ln;
            old_ln += 1;
            new_ln += 1;
            (
                theme.surface,
                theme.background,
                None,
                theme.code_fg,
                o.to_string(),
                n.to_string(),
            )
        };

        rows.push(
            div()
                .flex()
                .w_full()
                .bg(row_bg)
                .font_family("Menlo")
                .text_size(px(12.))
                .child(
                    div()
                        .w(px(3.))
                        .flex_shrink_0()
                        .when_some(bar_color, |d, c| d.bg(c)),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .w(px(68.))
                        .px(px(8.))
                        .py(px(2.))
                        .bg(gutter_bg)
                        .text_color(theme.diff_gutter)
                        .flex_shrink_0()
                        .child(div().w(px(24.)).child(lnum))
                        .child(div().w(px(24.)).child(rnum)),
                )
                .child(
                    div()
                        .flex_1()
                        .px(px(10.))
                        .py(px(2.))
                        .text_color(text_color)
                        .child(line.to_owned()),
                ),
        );
    }

    div()
        .flex()
        .flex_col()
        .w_full()
        .overflow_hidden()
        .children(rows)
        .into_any_element()
}

/// Structured lightweight Markdown block renderer supporting headings, fenced code blocks with
/// language header & Copy button, blockquotes, bullet/numbered lists, inline code chips, and tables.
pub fn render_markdown_blocks(
    scope_id: &str,
    markdown: &str,
    theme: &BosunTheme,
    cx: &mut Context<BosunApp>,
) -> Vec<AnyElement> {
    let mut elements: Vec<AnyElement> = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0;
    let mut code_idx = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Fenced code block
        if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.trim().to_owned();
            let mut body_lines = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                body_lines.push(lines[i]);
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            let code_text = body_lines.join("\n");
            let code_copy = code_text.clone();
            let copy_id = format!("copy-code-{scope_id}-{code_idx}");
            code_idx += 1;
            let hover_weak = theme.fill_weak;

            elements.push(
                div()
                    .flex()
                    .flex_col()
                    .rounded(px(10.))
                    .bg(theme.background_medium)
                    .border_1()
                    .border_color(theme.hairline)
                    .overflow_hidden()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(12.))
                            .py(px(6.))
                            .border_b_1()
                            .border_color(theme.hairline)
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(if lang.is_empty() {
                                        "text".to_owned()
                                    } else {
                                        lang
                                    }),
                            )
                            .child(
                                div()
                                    .id(ElementId::Name(copy_id.into()))
                                    .flex()
                                    .items_center()
                                    .gap(px(4.))
                                    .px(px(7.))
                                    .py(px(3.))
                                    .rounded(px(6.))
                                    .cursor_pointer()
                                    .text_size(px(11.5))
                                    .text_color(theme.subtitle)
                                    .hover(move |s| s.bg(hover_weak))
                                    .child(lucide_icon(IconName::Copy, px(12.), theme.subtitle))
                                    .child("复制")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            code_copy.clone(),
                                        ));
                                        this.set_local_toast(
                                            NoticeTone::Info,
                                            "已复制代码片段",
                                            cx,
                                        );
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .p(px(12.))
                            .font_family("Menlo")
                            .text_size(px(12.5))
                            .text_color(theme.code_fg)
                            .child(code_text),
                    )
                    .into_any_element(),
            );
            continue;
        }

        // Heading
        if let Some(h) = trimmed
            .strip_prefix("### ")
            .or_else(|| trimmed.strip_prefix("## "))
            .or_else(|| trimmed.strip_prefix("# "))
        {
            let size = if trimmed.starts_with("# ") {
                px(18.)
            } else if trimmed.starts_with("## ") {
                px(16.)
            } else {
                px(14.5)
            };
            elements.push(
                div()
                    .text_size(size)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme.title)
                    .child(h.to_owned())
                    .into_any_element(),
            );
            i += 1;
            continue;
        }

        // Blockquote
        if let Some(q) = trimmed.strip_prefix("> ") {
            elements.push(
                div()
                    .pl(px(12.))
                    .border_l_2()
                    .border_color(theme.border)
                    .text_size(px(13.5))
                    .text_color(theme.subtitle)
                    .child(q.to_owned())
                    .into_any_element(),
            );
            i += 1;
            continue;
        }

        // Markdown table
        if trimmed.starts_with('|') && trimmed.ends_with('|') {
            let mut table_rows = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with('|') {
                let row = lines[i].trim();
                let is_sep = row
                    .chars()
                    .all(|c| matches!(c, '|' | '-' | ':' | ' '));
                if !is_sep {
                    let cells: Vec<String> = row
                        .trim_matches('|')
                        .split('|')
                        .map(|c| c.trim().to_owned())
                        .collect();
                    table_rows.push(cells);
                }
                i += 1;
            }
            if !table_rows.is_empty() {
                elements.push(
                    div()
                        .flex()
                        .flex_col()
                        .w_full()
                        .border_t_1()
                        .border_color(theme.hairline)
                        .children(table_rows.into_iter().enumerate().map(|(ridx, cells)| {
                            div()
                                .flex()
                                .w_full()
                                .py(px(6.))
                                .border_b_1()
                                .border_color(theme.hairline)
                                .when(ridx == 0, |d| {
                                    d.font_weight(FontWeight::MEDIUM).text_color(theme.title)
                                })
                                .children(cells.into_iter().map(|cell| {
                                    div().flex_1().px(px(6.)).text_size(px(12.5)).child(cell)
                                }))
                        }))
                        .into_any_element(),
                );
            }
            continue;
        }

        // List item (- / * / 1. )
        if let Some(item_text) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            elements.push(
                div()
                    .flex()
                    .items_start()
                    .gap(px(8.))
                    .pl(px(4.))
                    .child(div().mt(px(7.)).child(status_dot(theme.helper, px(4.))))
                    .child(render_inline_spans(item_text, theme))
                    .into_any_element(),
            );
            i += 1;
            continue;
        }

        // Regular paragraph (supports inline `code` chips cleanly)
        elements.push(render_inline_spans(line, theme).into_any_element());
        i += 1;
    }

    elements
}

/// Splits text on backtick inline-code spans so `` `code` `` renders as a warm monospace chip.
fn render_inline_spans(line: &str, theme: &BosunTheme) -> impl IntoElement {
    if !line.contains('`') {
        return div().text_color(theme.body).child(line.to_owned());
    }
    let parts: Vec<&str> = line.split('`').collect();
    div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(2.))
        .children(parts.into_iter().enumerate().filter(|(_, s)| !s.is_empty()).map(
            |(idx, seg)| {
                if idx % 2 == 1 {
                    div()
                        .px(px(5.))
                        .py(px(1.))
                        .rounded(px(5.))
                        .bg(theme.fill_weak)
                        .border_1()
                        .border_color(theme.hairline)
                        .font_family("Menlo")
                        .text_size(px(12.5))
                        .text_color(theme.code_fg)
                        .child(seg.to_owned())
                } else {
                    div().text_color(theme.body).child(seg.to_owned())
                }
            },
        ))
}
