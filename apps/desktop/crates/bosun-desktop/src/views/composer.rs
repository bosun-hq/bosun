//! Shared Composer (`ThreadView` 808px & `NewThread` 640px) with native `gpui-component`
//! `Textarea` (full CJK IME + multiline), `> 400 KB` paste-to-attachment rule via `classify_paste`,
//! queued message tray, Model & Effort picker strictly filtered by `visible_runtimes`, and Permission picker.

use bosun_client_core::bosun_protocol::{PermissionMode, RuntimeId};
use bosun_client_core::{ClientAction, NoticeTone, format_percent, visible_runtimes};
use gpui::{
    Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_component::input::Textarea;
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{
    format_bytes, hairline_h, lucide_icon, primary_button, secondary_button, segmented_item,
    segmented_track, status_dot,
};
use crate::config::{
    AppView, EffortLevel, SettingsPage, is_experimental_runtime, permission_mode_label,
    runtime_short_label,
};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_composer(
        &mut self,
        in_thread: bool,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let max_w = if in_thread { px(808.) } else { px(640.) };
        let is_running = in_thread
            && self
                .state
                .active_thread
                .as_ref()
                .is_some_and(|t| t.is_running);

        let queued = if in_thread {
            self.state
                .active_thread
                .as_ref()
                .map(|t| (t.summary.id.clone(), t.queued_messages.clone()))
                .unwrap_or_default()
        } else {
            (String::new(), Vec::new())
        };

        let visible_rts: Vec<_> = self
            .current_draft_machine()
            .map(|m| visible_runtimes(m).into_iter().cloned().collect())
            .unwrap_or_default();

        let active_rt = visible_rts
            .iter()
            .find(|rt| rt.id == self.draft_runtime)
            .or_else(|| visible_rts.first())
            .cloned();

        let model_label = active_rt
            .as_ref()
            .and_then(|rt| {
                rt.models
                    .iter()
                    .find(|m| m.id == self.draft_model)
                    .map(|m| m.label.clone())
            })
            .unwrap_or_else(|| self.draft_model.clone());

        let app_weak = cx.entity().downgrade();
        let hover_weak = theme.fill_weak;
        let hover_fill = theme.fill;
        let active_thread_id_for_stop = self.state.selected_thread_id.clone();

        div()
            .relative()
            .flex()
            .flex_col()
            .w_full()
            .max_w(max_w)
            .gap(px(8.))
            // Queued messages tray above composer
            .when(!queued.1.is_empty(), |this| {
                let tid = queued.0.clone();
                this.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .px(px(12.))
                        .py(px(8.))
                        .rounded(px(12.))
                        .bg(theme.background_medium)
                        .border_1()
                        .border_color(theme.hairline)
                        .child(
                            div()
                                .text_size(px(11.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(theme.subtitle)
                                .child(format!("待发送队列 ({})", queued.1.len())),
                        )
                        .children(queued.1.into_iter().map(|qmsg| {
                            let tid_rm = tid.clone();
                            let qid_rm = qmsg.id.clone();
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(8.))
                                .text_size(px(12.5))
                                .text_color(theme.body)
                                .child(div().truncate().child(qmsg.text))
                                .child(
                                    div()
                                        .id(ElementId::Name(format!("rm-q-{}", qmsg.id).into()))
                                        .px(px(6.))
                                        .py(px(2.))
                                        .rounded(px(5.))
                                        .cursor_pointer()
                                        .text_size(px(11.5))
                                        .text_color(theme.description)
                                        .hover(move |s| s.bg(hover_fill))
                                        .child("移除")
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            this.bridge.dispatch(ClientAction::RemoveQueued {
                                                thread_id: tid_rm.clone(),
                                                queued_id: qid_rm.clone(),
                                            });
                                        })),
                                )
                        })),
                )
            })
            // > 400 KB paste promotion inline notice
            .when_some(self.paste_notice.clone(), |this, notice| {
                this.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px(px(12.))
                        .py(px(6.))
                        .rounded(px(10.))
                        .bg(theme.info_bg)
                        .border_1()
                        .border_color(theme.info_border)
                        .text_size(px(12.))
                        .text_color(theme.info_fg)
                        .child(notice)
                        .child(
                            div()
                                .id("dismiss-paste-notice")
                                .cursor_pointer()
                                .child(lucide_icon(IconName::X, px(13.), theme.info_fg))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.paste_notice = None;
                                    cx.notify();
                                })),
                        ),
                )
            })
            // Main composer surface card
            .child(
                div()
                    .flex()
                    .flex_col()
                    .rounded(px(16.))
                    .bg(theme.surface)
                    .border_1()
                    .border_color(theme.border)
                    .shadow(theme.card_shadow())
                    .p(px(10.))
                    .gap(px(8.))
                    // Pending attachment chips
                    .when(!self.pending_attachments.is_empty(), |this| {
                        let atts = self.pending_attachments.clone();
                        this.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap(px(6.))
                                .children(atts.into_iter().map(|att| {
                                    let att_id = att.id.clone();
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(6.))
                                        .h(px(26.))
                                        .px(px(9.))
                                        .rounded_full()
                                        .bg(theme.fill_weak)
                                        .border_1()
                                        .border_color(theme.hairline)
                                        .text_size(px(12.))
                                        .text_color(theme.title)
                                        .child(lucide_icon(IconName::File, px(12.), theme.subtitle))
                                        .child(att.filename)
                                        .child(
                                            div()
                                                .text_size(px(11.))
                                                .text_color(theme.helper)
                                                .child(format_bytes(att.byte_len as u64)),
                                        )
                                        .child(
                                            div()
                                                .id(ElementId::Name(
                                                    format!("rm-att-{}", att.id).into(),
                                                ))
                                                .cursor_pointer()
                                                .child(lucide_icon(
                                                    IconName::X,
                                                    px(11.),
                                                    theme.helper,
                                                ))
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.pending_attachments
                                                        .retain(|a| a.id != att_id);
                                                    cx.notify();
                                                })),
                                        )
                                })),
                        )
                    })
                    // Real gpui-component Textarea (IME + clipboard + >400KB paste interception)
                    .child(
                        Textarea::new(&self.composer_input)
                            .appearance(false)
                            .bordered(false)
                            .on_paste(move |clip, _window, cx| {
                                app_weak
                                    .update(cx, |app, cx| app.handle_composer_paste(clip, cx))
                                    .unwrap_or(false)
                            }),
                    )
                    // Bottom toolbar inside composer
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.))
                            .pt(px(2.))
                            // Left: attachment button + permission mode pill
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .id("composer-attach-sample")
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .size(px(28.))
                                            .rounded(px(8.))
                                            .cursor_pointer()
                                            .hover(move |s| s.bg(hover_weak))
                                            .child(lucide_icon(
                                                IconName::Paperclip,
                                                px(15.),
                                                theme.subtitle,
                                            ))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.set_local_toast(
                                                    NoticeTone::Info,
                                                    "可直接粘贴 > 400 KB 大段文本自动转为 .txt 附件",
                                                    cx,
                                                );
                                            })),
                                    )
                                    .child({
                                        let is_agy_new = !in_thread && self.draft_runtime == RuntimeId::Agy;
                                        let active_mode = if is_agy_new {
                                            PermissionMode::ApprovalRequired
                                        } else if in_thread {
                                            self.state
                                                .active_thread
                                                .as_ref()
                                                .map(|t| t.summary.permission_mode)
                                                .unwrap_or(self.draft_permission_mode)
                                        } else {
                                            self.draft_permission_mode
                                        };
                                        let mode_label = if is_agy_new {
                                            "需确认 · 原生"
                                        } else {
                                            permission_mode_label(active_mode)
                                        };
                                        div()
                                            .id("composer-perm-trigger")
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .h(px(26.))
                                            .px(px(9.))
                                            .rounded_full()
                                            .bg(theme.fill_weak)
                                            .cursor_pointer()
                                            .text_size(px(12.))
                                            .text_color(theme.subtitle)
                                            .hover(move |s| s.bg(hover_fill))
                                            .child(lucide_icon(
                                                IconName::Shield,
                                                px(12.),
                                                theme.subtitle,
                                            ))
                                            .child(mode_label)
                                            .child(lucide_icon(
                                                IconName::ChevronDown,
                                                px(12.),
                                                theme.helper,
                                            ))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let next = !this.permission_picker_open;
                                                this.close_popovers();
                                                this.permission_picker_open = next;
                                                cx.notify();
                                            }))
                                    }),
                            )
                            // Right: model picker trigger (or empty-runtime redirect) + Send / Interrupt
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(if let Some(rt) = &active_rt {
                                        div()
                                            .id("composer-model-trigger")
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .h(px(28.))
                                            .px(px(10.))
                                            .rounded_full()
                                            .bg(theme.fill_weak)
                                            .cursor_pointer()
                                            .hover(move |s| s.bg(hover_fill))
                                            .child(status_dot(theme.runtime_color(rt.id), px(6.)))
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme.title)
                                                    .child(model_label),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(theme.description)
                                                    .child(self.draft_effort.label()),
                                            )
                                            .child(lucide_icon(
                                                IconName::ChevronDown,
                                                px(12.),
                                                theme.helper,
                                            ))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let next = !this.model_picker_open;
                                                this.close_popovers();
                                                this.model_picker_open = next;
                                                cx.notify();
                                            }))
                                    } else {
                                        // 0 visible runtimes -> honest empty trigger to Settings › Runtimes
                                        div()
                                            .id("composer-enable-runtime")
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .h(px(28.))
                                            .px(px(10.))
                                            .rounded_full()
                                            .bg(theme.warning_bg)
                                            .border_1()
                                            .border_color(theme.warning_border)
                                            .cursor_pointer()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.warning_fg)
                                            .child("启用或登录运行时 →")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.close_popovers();
                                                this.settings_page = SettingsPage::Runtimes;
                                                this.active_view = AppView::Settings;
                                                cx.notify();
                                            }))
                                    })
                                    .when(is_running, |el| {
                                        let tid_stop = active_thread_id_for_stop.clone();
                                        el.child(secondary_button(
                                            "composer-stop-run",
                                            "停止",
                                            theme,
                                            cx.listener(move |this, _, _, _| {
                                                if let Some(tid) = tid_stop.clone() {
                                                    this.bridge.dispatch(
                                                        ClientAction::InterruptRun {
                                                            thread_id: tid,
                                                        },
                                                    );
                                                }
                                            }),
                                        ))
                                    })
                                    .child(primary_button(
                                        "composer-send-btn",
                                        if is_running {
                                            if self.steer_while_running {
                                                "插话"
                                            } else {
                                                "排队"
                                            }
                                        } else {
                                            "发送"
                                        },
                                        theme,
                                        cx.listener(|this, _, window, cx| {
                                            this.submit_composer(window, cx);
                                        }),
                                    )),
                            ),
                    ),
            )
            // Model & Effort picker popover (in-thread opens upward, new-thread opens downward: 0px composer jump!)
            .when(self.model_picker_open, |this| {
                this.child(self.render_model_picker_popover(in_thread, theme, cx))
            })
            // Permission mode picker popover
            .when(self.permission_picker_open, |this| {
                this.child(self.render_permission_picker_popover(in_thread, theme, cx))
            })
    }

    /// Lightweight 388px Model & Effort popover strictly showing `visible_runtimes(machine)`.
    /// Zero truncation on runtime segmented tabs (`shrink-0`), unified `8px/6px` segmented track.
    fn render_model_picker_popover(
        &mut self,
        in_thread: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let visible_rts: Vec<_> = self
            .current_draft_machine()
            .map(|m| visible_runtimes(m).into_iter().cloned().collect())
            .unwrap_or_default();

        let selected_rt = visible_rts
            .iter()
            .find(|r| r.id == self.draft_runtime)
            .or_else(|| visible_rts.first())
            .cloned();

        let quota_hint = selected_rt.as_ref().and_then(|rt| {
            self.state
                .usage
                .quotas
                .iter()
                .find(|q| q.runtime == rt.id)
                .map(|q| format!("剩余 {}", format_percent(q.remaining_fraction)))
        });

        let hover_weak = theme.fill_weak;

        let mut card = div()
            .id("model-picker-popover")
            .absolute()
            .right_0()
            .w(px(388.))
            .rounded(px(16.))
            .bg(theme.popover)
            .border_1()
            .border_color(theme.hairline)
            .shadow(theme.popover_shadow())
            .p(px(12.))
            .flex()
            .flex_col()
            .gap(px(10.))
            .on_click(|_, _, cx| cx.stop_propagation());

        if in_thread {
            card = card.bottom(px(118.));
        } else {
            card = card.top(px(120.));
        }

        // Runtime segmented bar (only when >1 visible runtime; `shrink-0` prevents truncation!)
        if visible_rts.len() > 1 {
            let mut track = segmented_track(theme).w_full();
            for rt in &visible_rts {
                let rt_id = rt.id;
                let default_model = rt
                    .default_model
                    .clone()
                    .or_else(|| rt.models.first().map(|m| m.id.clone()))
                    .unwrap_or_default();
                let active = selected_rt.as_ref().is_some_and(|s| s.id == rt_id);
                track = track.child(
                    segmented_item(
                        ElementId::Name(format!("mp-rt-{}", rt_id.as_str()).into()),
                        runtime_short_label(rt_id),
                        active,
                        theme,
                        cx.listener(move |this, _, _, cx| {
                            this.draft_runtime = rt_id;
                            if !default_model.is_empty() {
                                this.draft_model = default_model.clone();
                            }
                            cx.notify();
                        }),
                    )
                    .gap(px(5.))
                    .child(status_dot(theme.runtime_color(rt_id), px(6.))),
                );
            }
            card = card.child(track);
        } else if let Some(rt) = &selected_rt {
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(4.))
                    .child(status_dot(theme.runtime_color(rt.id), px(6.)))
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child(rt.display_name.clone()),
                    ),
            );
        }

        // Single-line runtime metadata + "管理" link -> Settings › Runtimes
        if let Some(rt) = &selected_rt {
            let ver = rt.version.clone().unwrap_or_else(|| "v-".into());
            let experimental = is_experimental_runtime(rt.id);
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(4.))
                    .text_size(px(11.5))
                    .text_color(theme.description)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .child(div().font_family("Menlo").child(ver))
                            .when(experimental, |d| d.child("· 实验性"))
                            .when_some(quota_hint, |d, q| d.child(format!("· {q}"))),
                    )
                    .child(
                        div()
                            .id("mp-manage-runtimes")
                            .cursor_pointer()
                            .text_color(theme.subtitle)
                            .hover(move |s| s.bg(hover_weak))
                            .px(px(6.))
                            .py(px(2.))
                            .rounded(px(6.))
                            .child("管理")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.close_popovers();
                                this.settings_page = SettingsPage::Runtimes;
                                this.active_view = AppView::Settings;
                                cx.notify();
                            })),
                    ),
            );

            // Model list
            let mut models_col = div().flex().flex_col().gap(px(2.)).max_h(px(220.));
            for m in &rt.models {
                let is_cur = self.draft_model == m.id;
                let mid = m.id.clone();
                let ctx_label = m
                    .context_window
                    .map(|c| format!("{}k 上下文", c / 1000))
                    .unwrap_or_else(|| "标准上下文".into());

                models_col = models_col.child(
                    div()
                        .id(ElementId::Name(format!("mp-model-{}", m.id).into()))
                        .flex()
                        .items_center()
                        .justify_between()
                        .px(px(10.))
                        .py(px(8.))
                        .rounded(px(10.))
                        .cursor_pointer()
                        .when(is_cur, |d| d.bg(theme.fill_weak))
                        .hover(move |s| s.bg(hover_weak))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .child(
                                    div()
                                        .text_size(px(13.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme.title)
                                        .child(m.label.clone()),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(theme.description)
                                        .child(ctx_label),
                                ),
                        )
                        .when(is_cur, |d| {
                            d.child(lucide_icon(IconName::Check, px(15.), theme.title))
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.draft_model = mid.clone();
                            this.model_picker_open = false;
                            cx.notify();
                        })),
                );
            }
            card = card.child(models_col);
        }

        // Bottom effort segmented switcher + fast toggle
        let mut effort_track = segmented_track(theme);
        for level in EffortLevel::ALL {
            let active = self.draft_effort == level;
            effort_track = effort_track.child(segmented_item(
                ElementId::Name(format!("mp-effort-{level:?}").into()),
                level.label(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.draft_effort = level;
                    cx.notify();
                }),
            ));
        }

        card.child(hairline_h(theme)).child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.subtitle)
                        .child("思考强度"),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(effort_track)
                        .child(
                            div()
                                .id("mp-fast-toggle")
                                .flex()
                                .items_center()
                                .gap(px(4.))
                                .px(px(8.))
                                .h(px(26.))
                                .rounded(px(6.))
                                .cursor_pointer()
                                .bg(if self.draft_fast_mode {
                                    theme.fill
                                } else {
                                    theme.fill_weak
                                })
                                .text_size(px(11.5))
                                .text_color(if self.draft_fast_mode {
                                    theme.title
                                } else {
                                    theme.description
                                })
                                .child("快速")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.draft_fast_mode = !this.draft_fast_mode;
                                    cx.notify();
                                })),
                        ),
                ),
        )
    }

    fn render_permission_picker_popover(
        &mut self,
        in_thread: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        const MODES: [(PermissionMode, &str, &str); 4] = [
            (
                PermissionMode::AutoEdit,
                "Auto 自动编辑（默认）",
                "工作区内自动编辑并连续执行授权子任务，跨边界与高风险仍需确认",
            ),
            (
                PermissionMode::ReadOnly,
                "只读规划",
                "仅读取文件与搜索，不允许改动",
            ),
            (
                PermissionMode::ApprovalRequired,
                "严格审批",
                "每次命令、文件修改与子任务派发均需设备签名确认",
            ),
            (
                PermissionMode::FullAccess,
                "完全访问",
                "由运行时在沙箱策略下自主执行（高权限，请谨慎开启）",
            ),
        ];
        let hover_weak = theme.fill_weak;
        let current_mode = if in_thread {
            self.state
                .active_thread
                .as_ref()
                .map(|t| t.summary.permission_mode)
                .unwrap_or(self.draft_permission_mode)
        } else {
            self.draft_permission_mode
        };

        let mut pop = div()
            .id("perm-picker-popover")
            .absolute()
            .left(px(10.))
            .w(px(320.))
            .rounded(px(14.))
            .bg(theme.popover)
            .border_1()
            .border_color(theme.hairline)
            .shadow(theme.popover_shadow())
            .p(px(8.))
            .flex()
            .flex_col()
            .gap(px(2.))
            .on_click(|_, _, cx| cx.stop_propagation());

        if in_thread {
            pop = pop.bottom(px(118.));
        } else {
            pop = pop.top(px(158.));
        }

        if !in_thread && self.draft_runtime == RuntimeId::Agy {
            return pop.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .px(px(10.))
                    .py(px(8.))
                    .rounded(px(8.))
                    .bg(theme.info_bg)
                    .border_1()
                    .border_color(theme.info_border)
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.title)
                            .child("需确认（agy_native_default）"),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(theme.description)
                            .child("Antigravity (agy) 使用受控原生配置，建线程时固定以 approval_required 运行；Claude / Codex 默认 Auto 自动编辑。"),
                    ),
            );
        }

        pop.children(MODES.into_iter().map(|(mode, title, desc)| {
            let active = current_mode == mode
                || (mode == PermissionMode::AutoEdit && current_mode == PermissionMode::Auto);
            div()
                .id(ElementId::Name(format!("perm-opt-{mode:?}").into()))
                .flex()
                .items_center()
                .justify_between()
                .px(px(10.))
                .py(px(7.))
                .rounded(px(8.))
                .cursor_pointer()
                .when(active, |d| d.bg(theme.fill_weak))
                .hover(move |s| s.bg(hover_weak))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(1.))
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(theme.title)
                                .child(title),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(theme.description)
                                .child(desc),
                        ),
                )
                .when(active, |d| {
                    d.child(lucide_icon(IconName::Check, px(14.), theme.title))
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.draft_permission_mode = mode;
                    if in_thread {
                        if let Some(tid) = this.state.selected_thread_id.clone() {
                            this.bridge.dispatch(ClientAction::SetThreadPermissionMode {
                                thread_id: tid,
                                mode,
                            });
                        }
                    }
                    this.permission_picker_open = false;
                    cx.notify();
                }))
        }))
    }
}
