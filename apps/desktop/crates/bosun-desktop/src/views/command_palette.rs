//! `⌘K` Command Palette & Global Search modal calling `ClientAction::SearchGlobal`
//! alongside quick navigation commands.

use gpui::{
    Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_component::input::Input;
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{hairline_h, lucide_icon};
use crate::config::AppView;
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_command_palette(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let hits = self.search_hits.clone();
        let hover_weak = theme.fill_weak;
        let has_attention = !self.state.attention.is_empty();

        div()
            .id("cmd-palette-backdrop")
            .absolute()
            .inset_0()
            .bg(theme.overlay)
            .flex()
            .justify_center()
            .pt(px(96.))
            .on_click(cx.listener(|this, _, _, cx| {
                this.command_palette_open = false;
                cx.notify();
            }))
            .child(
                div()
                    .id("cmd-palette-card")
                    .w(px(560.))
                    .max_h(px(520.))
                    .rounded(px(18.))
                    .bg(theme.popover)
                    .border_1()
                    .border_color(theme.hairline)
                    .shadow(theme.popover_shadow())
                    .overflow_hidden()
                    .flex()
                    .flex_col()
                    .on_click(|_, _, cx| cx.stop_propagation())
                    // Search Input Row
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .px(px(14.))
                            .py(px(10.))
                            .child(lucide_icon(IconName::Search, px(16.), theme.helper))
                            .child(
                                div()
                                    .flex_1()
                                    .child(
                                        Input::new(&self.search_input)
                                            .appearance(false)
                                            .bordered(false),
                                    ),
                            )
                            .child(
                                div()
                                    .id("cmd-palette-archived-toggle")
                                    .px(px(8.))
                                    .py(px(3.))
                                    .rounded(px(6.))
                                    .bg(if self.search_include_archived {
                                        theme.fill
                                    } else {
                                        theme.fill_weak
                                    })
                                    .cursor_pointer()
                                    .text_size(px(11.5))
                                    .text_color(theme.subtitle)
                                    .child("含归档")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.search_include_archived =
                                            !this.search_include_archived;
                                        let q = this.search_input.read(cx).value().to_string();
                                        this.run_global_search(q, cx);
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(hairline_h(theme))
                    // Quick Commands
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .p(px(8.))
                            .gap(px(2.))
                            .child(
                                div()
                                    .px(px(8.))
                                    .py(px(4.))
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.helper)
                                    .child("快捷命令"),
                            )
                            .child(cmd_row(
                                "cmd-new-thread",
                                IconName::Plus,
                                "新建线程",
                                "⌘N",
                                theme,
                                cx.listener(|this, _, window, cx| {
                                    this.command_palette_open = false;
                                    this.active_view = AppView::NewThread;
                                    this.composer_input
                                        .update(cx, |i, cx| i.focus(window, cx));
                                    cx.notify();
                                }),
                            ))
                            .when(has_attention, |el| {
                                el.child(cmd_row(
                                    "cmd-next-att",
                                    IconName::Shield,
                                    "跳转到下一条待处理项",
                                    "⇧⌘A",
                                    theme,
                                    cx.listener(|this, _, window, cx| {
                                        if let Some(first) = this.state.attention.first().cloned() {
                                            this.select_thread(first.thread_id, window, cx);
                                        }
                                    }),
                                ))
                            })
                            .child(cmd_row(
                                "cmd-usage",
                                IconName::ChartBar,
                                "查看用量与限制",
                                "",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.command_palette_open = false;
                                    this.active_view = AppView::Usage;
                                    cx.notify();
                                }),
                            ))
                            .child(cmd_row(
                                "cmd-settings",
                                IconName::Settings,
                                "打开设置",
                                "⌘,",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.command_palette_open = false;
                                    this.active_view = AppView::Settings;
                                    cx.notify();
                                }),
                            ))
                            .child(cmd_row(
                                "cmd-theme",
                                if theme.is_dark {
                                    IconName::Sun
                                } else {
                                    IconName::Moon
                                },
                                if theme.is_dark {
                                    "切换至浅色主题"
                                } else {
                                    "切换至深色主题"
                                },
                                "",
                                theme,
                                cx.listener(|this, _, _, cx| {
                                    this.toggle_theme_quick(cx);
                                    this.command_palette_open = false;
                                    cx.notify();
                                }),
                            )),
                    )
                    // Global Search Hits
                    .when(!hits.is_empty(), |this| {
                        this.child(hairline_h(theme)).child(
                            div()
                                .flex()
                                .flex_col()
                                .p(px(8.))
                                .gap(px(2.))
                                .child(
                                    div()
                                        .px(px(8.))
                                        .py(px(4.))
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme.helper)
                                        .child(format!("搜索结果 ({})", hits.len())),
                                )
                                .children(hits.into_iter().take(6).map(|hit| {
                                    let tid = hit.thread_id.clone();
                                    div()
                                        .id(ElementId::Name(
                                            format!("cmd-hit-{}-{}", hit.thread_id, hit.item_id)
                                                .into(),
                                        ))
                                        .flex()
                                        .flex_col()
                                        .gap(px(2.))
                                        .px(px(10.))
                                        .py(px(7.))
                                        .rounded(px(8.))
                                        .cursor_pointer()
                                        .hover(move |s| s.bg(hover_weak))
                                        .child(
                                            div()
                                                .text_size(px(13.))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(theme.title)
                                                .truncate()
                                                .child(hit.thread_title),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(12.))
                                                .text_color(theme.description)
                                                .truncate()
                                                .child(hit.snippet),
                                        )
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.select_thread(tid.clone(), window, cx);
                                        }))
                                })),
                        )
                    }),
            )
    }
}

fn cmd_row(
    id: &'static str,
    icon: IconName,
    label: &'static str,
    shortcut: &'static str,
    theme: &BosunTheme,
    on_click: impl Fn(&gpui::ClickEvent, &mut Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let hover_weak = theme.fill_weak;
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_between()
        .h(px(34.))
        .px(px(10.))
        .rounded(px(8.))
        .cursor_pointer()
        .hover(move |s| s.bg(hover_weak))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(lucide_icon(icon, px(14.), theme.subtitle))
                .child(
                    div()
                        .text_size(px(13.))
                        .text_color(theme.title)
                        .child(label),
                ),
        )
        .when(!shortcut.is_empty(), |d| {
            d.child(
                div()
                    .font_family("Menlo")
                    .text_size(px(11.5))
                    .text_color(theme.helper)
                    .child(shortcut),
            )
        })
        .on_click(on_click)
}
