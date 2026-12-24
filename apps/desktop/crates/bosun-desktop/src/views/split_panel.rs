//! Collapsible 340px right split inspector (`详情 | 文件 | 终端`).
//! Wires `discover_editors()` + `open_in_editor`, changed files & unified diffs, and `#282c34` terminal view.

use bosun_client_core::{
    TimelineItemView, discover_editors, format_compact_number,
};
use gpui::{
    Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{
    hairline_h, icon_button, lucide_icon, neutral_chip, secondary_button, segmented_item,
    segmented_track, status_dot,
};
use crate::config::{SplitTab, permission_mode_label, runtime_short_label, workspace_mode_label};
use crate::theme::BosunTheme;
use crate::views::cards::render_unified_diff;

impl BosunApp {
    pub fn render_split_panel(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut tabs = segmented_track(theme);
        for tab in [SplitTab::Details, SplitTab::Files, SplitTab::Terminal] {
            let active = self.split_tab == tab;
            tabs = tabs.child(segmented_item(
                ElementId::Name(format!("split-tab-{tab:?}").into()),
                tab.label(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.split_tab = tab;
                    cx.notify();
                }),
            ));
        }

        let body = match self.split_tab {
            SplitTab::Details => self.render_split_details(theme, cx).into_any_element(),
            SplitTab::Files => self.render_split_files(theme).into_any_element(),
            SplitTab::Terminal => self.render_split_terminal(theme).into_any_element(),
        };

        div()
            .flex()
            .flex_col()
            .w(px(340.))
            .h_full()
            .flex_shrink_0()
            .bg(theme.background)
            .border_l_1()
            .border_color(theme.hairline)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(12.))
                    .py(px(8.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .flex_shrink_0()
                    .child(tabs)
                    .child(icon_button(
                        "split-close",
                        IconName::X,
                        false,
                        None,
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.split_open = false;
                            cx.notify();
                        }),
                    )),
            )
            .child(
                div()
                    .id("split-panel-scroll")
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.split_scroll)
                    .child(body),
            )
    }

    fn render_split_details(
        &self,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let Some(detail) = self.state.active_thread.as_ref() else {
            return div().p(px(16.)).text_size(px(13.)).text_color(theme.helper).child("未选中线程");
        };
        let summary = &detail.summary;
        let machine = self
            .state
            .machines
            .iter()
            .find(|m| m.id == summary.machine_id);
        let project = summary
            .project_id
            .as_ref()
            .and_then(|pid| self.state.projects.iter().find(|p| &p.id == pid));

        let discovery = discover_editors();
        let editors: Vec<_> = if !discovery.programs.installed().is_empty() {
            discovery
                .programs
                .installed()
                .into_iter()
                .map(|(id, _)| id)
                .collect()
        } else {
            self.state.settings.installed_editors.clone()
        };
        let target_path = project
            .map(|p| p.path.clone())
            .unwrap_or_else(|| ".".to_owned());

        let ctx_pct = if detail.context_limit_tokens > 0 {
            (detail.context_used_tokens as f64 / detail.context_limit_tokens as f64).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let subtasks: Vec<_> = self
            .state
            .subtasks
            .iter()
            .filter(|s| s.thread_id == summary.id)
            .cloned()
            .collect();

        div()
            .flex()
            .flex_col()
            .p(px(16.))
            .gap(px(16.))
            // Machine & Runtime metadata
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child("执行环境"),
                    )
                    .child(kv_row(
                        "机器",
                        &summary.machine_name,
                        Some(if machine.is_some_and(|m| m.online) {
                            theme.success
                        } else {
                            theme.helper
                        }),
                        theme,
                    ))
                    .child(kv_row(
                        "运行时",
                        &format!("{} · {}", runtime_short_label(summary.runtime), summary.model),
                        Some(theme.runtime_color(summary.runtime)),
                        theme,
                    ))
                    .child(kv_row(
                        "工作区",
                        workspace_mode_label(summary.workspace_mode),
                        None,
                        theme,
                    ))
                    .child(kv_row(
                        "权限模式",
                        permission_mode_label(summary.permission_mode),
                        None,
                        theme,
                    ))
                    .when_some(summary.branch.as_ref(), |el, b| {
                        el.child(kv_row("分支", b, None, theme))
                    }),
            )
            .child(hairline_h(theme))
            // Context usage meter
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child("上下文窗口"),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(format!(
                                        "{} / {}",
                                        format_compact_number(detail.context_used_tokens as f64),
                                        format_compact_number(detail.context_limit_tokens as f64),
                                    )),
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
                                    .w(gpui::relative(ctx_pct as f32))
                                    .rounded_full()
                                    .bg(theme.primary),
                            ),
                    ),
            )
            .child(hairline_h(theme))
            // Open in local editor (real `discover_editors()` + `open_in_editor`)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child("在本地编辑器中打开"),
                    )
                    .child(
                        div()
                            .font_family("Menlo")
                            .text_size(px(11.5))
                            .text_color(theme.helper)
                            .truncate()
                            .child(target_path.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap(px(6.))
                            .children(editors.into_iter().map(|ed| {
                                let p = target_path.clone();
                                secondary_button(
                                    ElementId::Name(format!("open-ed-{ed:?}").into()),
                                    ed.display_name(),
                                    theme,
                                    cx.listener(move |this, _, _, cx| {
                                        this.open_path_in_editor(ed, &p, cx);
                                    }),
                                )
                            })),
                    ),
            )
            .child(hairline_h(theme))
            // Active subtasks in thread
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
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child("关联子任务"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(subtasks.len().to_string()),
                            ),
                    )
                    .when(subtasks.is_empty(), |el| {
                        el.child(
                            div()
                                .text_size(px(12.))
                                .text_color(theme.helper)
                                .child("当前线程暂无子任务"),
                        )
                    })
                    .children(subtasks.into_iter().map(|sub| {
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(3.))
                            .p(px(10.))
                            .rounded(px(10.))
                            .bg(theme.surface)
                            .border_1()
                            .border_color(theme.hairline)
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(sub.title),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(sub.latest_output),
                            )
                    })),
            )
    }

    fn render_split_files(&self, theme: &BosunTheme) -> impl IntoElement {
        let Some(detail) = self.state.active_thread.as_ref() else {
            return div().p(px(16.)).text_size(px(13.)).text_color(theme.helper).child("暂无变更文件");
        };

        let diffs: Vec<(String, String, u32, u32)> = detail
            .timeline
            .iter()
            .filter_map(|item| match item {
                TimelineItemView::FileEdit {
                    path,
                    diff,
                    additions,
                    deletions,
                    ..
                } => Some((path.clone(), diff.clone(), *additions, *deletions)),
                _ => None,
            })
            .collect();

        div()
            .flex()
            .flex_col()
            .p(px(14.))
            .gap(px(12.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.subtitle)
                            .child("已更改文件"),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(theme.description)
                            .child(detail.changed_files.len().to_string()),
                    ),
            )
            .children(detail.changed_files.iter().map(|path| {
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(8.))
                    .py(px(5.))
                    .rounded(px(7.))
                    .bg(theme.fill_weak)
                    .child(lucide_icon(IconName::File, px(12.), theme.subtitle))
                    .child(
                        div()
                            .font_family("Menlo")
                            .text_size(px(11.5))
                            .text_color(theme.body)
                            .truncate()
                            .child(path.clone()),
                    )
            }))
            .when(!diffs.is_empty(), |el| {
                el.child(hairline_h(theme)).children(diffs.into_iter().map(
                    |(path, diff, add, del)| {
                        div()
                            .flex()
                            .flex_col()
                            .rounded(px(10.))
                            .border_1()
                            .border_color(theme.hairline)
                            .overflow_hidden()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .px(px(10.))
                                    .py(px(6.))
                                    .bg(theme.background_medium)
                                    .child(
                                        div()
                                            .font_family("Menlo")
                                            .text_size(px(11.5))
                                            .text_color(theme.title)
                                            .truncate()
                                            .child(path),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap(px(6.))
                                            .font_family("Menlo")
                                            .text_size(px(11.))
                                            .child(
                                                div()
                                                    .text_color(theme.diff_add_fg)
                                                    .child(format!("+{add}")),
                                            )
                                            .child(
                                                div()
                                                    .text_color(theme.diff_del_fg)
                                                    .child(format!("-{del}")),
                                            ),
                                    ),
                            )
                            .child(render_unified_diff(&diff, theme))
                    },
                ))
            })
    }

    fn render_split_terminal(&self, theme: &BosunTheme) -> impl IntoElement {
        let mut commands: Vec<(String, Option<String>, String)> = Vec::new();
        if let Some(detail) = self.state.active_thread.as_ref() {
            for item in &detail.timeline {
                if let TimelineItemView::ToolCall {
                    command: Some(cmd),
                    output,
                    status,
                    ..
                } = item
                {
                    commands.push((cmd.clone(), output.clone(), status.clone()));
                }
            }
        }

        div()
            .flex()
            .flex_col()
            .w_full()
            .min_h(px(460.))
            .p(px(14.))
            .gap(px(12.))
            .bg(theme.terminal_bg)
            .font_family("Menlo")
            .text_size(px(12.))
            .text_color(theme.terminal_fg)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .pb(px(8.))
                    .border_b_1()
                    .border_color(theme.terminal_line)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .child(lucide_icon(IconName::Terminal, px(14.), theme.terminal_dim))
                            .child(
                                div()
                                    .text_color(theme.terminal_dim)
                                    .child("会话命令输出 · E2EE 远端终端"),
                            ),
                    )
                    .child(neutral_chip(
                        format!("{} 条记录", commands.len()),
                        theme,
                    )),
            )
            .when(commands.is_empty(), |el| {
                el.child(
                    div()
                        .text_color(theme.terminal_dim)
                        .child("$ 等待命令执行..."),
                )
            })
            .children(commands.into_iter().map(|(cmd, out, status)| {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .pb(px(10.))
                    .border_b_1()
                    .border_color(theme.terminal_line)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(div().text_color(theme.terminal_fg).child(format!("$ {cmd}")))
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(theme.terminal_dim)
                                    .child(status),
                            ),
                    )
                    .when_some(out, |el, text| {
                        el.child(div().text_color(theme.terminal_dim).child(text))
                    })
            }))
    }
}

fn kv_row(
    label: &str,
    value: &str,
    dot: Option<gpui::Hsla>,
    theme: &BosunTheme,
) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .justify_between()
        .gap(px(8.))
        .text_size(px(12.5))
        .child(div().text_color(theme.description).child(label.to_owned()))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .min_w_0()
                .when_some(dot, |d, c| d.child(status_dot(c, px(6.))))
                .child(
                    div()
                        .text_color(theme.title)
                        .truncate()
                        .child(value.to_owned()),
                ),
        )
}
