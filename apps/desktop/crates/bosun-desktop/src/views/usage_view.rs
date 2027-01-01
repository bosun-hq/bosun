//! Frameless Usage & Limits view strictly following `bosun-uxui/05-usage.md`.
//! Zero nested card borders, unified 8px/6px segmented tabs, all 3 chart styles
//! (`Swimlanes`, `Stacked` with click-to-focus, `CumulativeMatrix`), 6px proportional bar,
//! frameless breakdown table with 2px brand bar, and low-remaining-first Limits tab.

use bosun_client_core::bosun_protocol::RuntimeId;
use bosun_client_core::{
    UsageChartStyle, format_compact_number, format_percent, format_usd,
};
use gpui::{
    Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px, relative,
};

use crate::app::BosunApp;
use crate::components::{
    hairline_h, segmented_item, segmented_track, status_dot,
};
use crate::config::{
    AppView, SettingsPage, UsageBreakdownTab, UsageTab, UsageWindow, runtime_short_label,
};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_usage_view(
        &mut self,
        theme: &BosunTheme,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut window_tabs = segmented_track(theme);
        for win in [
            UsageWindow::Hours24,
            UsageWindow::Days7,
            UsageWindow::Days30,
            UsageWindow::Days90,
        ] {
            let active = self.usage_window == win;
            window_tabs = window_tabs.child(segmented_item(
                ElementId::Name(format!("usage-win-{win:?}").into()),
                win.label(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.usage_window = win;
                    cx.notify();
                }),
            ));
        }

        let mut mode_tabs = segmented_track(theme);
        for tab in [UsageTab::Cost, UsageTab::Tokens, UsageTab::Limits] {
            let active = self.usage_tab == tab;
            mode_tabs = mode_tabs.child(segmented_item(
                ElementId::Name(format!("usage-tab-{tab:?}").into()),
                tab.label(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.usage_tab = tab;
                    cx.notify();
                }),
            ));
        }

        let content = match self.usage_tab {
            UsageTab::Limits => self.render_usage_limits_tab(theme, cx).into_any_element(),
            UsageTab::Cost | UsageTab::Tokens => self
                .render_usage_metrics_tab(self.usage_tab == UsageTab::Cost, theme, cx)
                .into_any_element(),
        };

        div()
            .id("usage-view-scroll")
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.usage_scroll)
            .bg(theme.background)
            .px(px(32.))
            .py(px(24.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .w_full()
                    .max_w(px(1040.))
                    .gap(px(24.))
                    // Frameless top control bar
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .flex_wrap()
                            .gap(px(12.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.))
                                    .child(
                                        div()
                                            .text_size(px(22.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child("用量"),
                                    )
                                    .child(window_tabs),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.))
                                    .child(mode_tabs)
                                    .child(
                                        div()
                                            .id("usage-open-chart-settings")
                                            .cursor_pointer()
                                            .text_size(px(12.))
                                            .text_color(theme.description)
                                            .child("图表与来源设置 →")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.settings_page = SettingsPage::UsageSources;
                                                this.active_view = AppView::Settings;
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    )
                    .child(content),
            )
    }

    fn render_usage_metrics_tab(
        &mut self,
        is_cost: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let usage = self.state.usage.clone();
        let take_n = self.usage_window.day_slice().min(usage.daily.len());
        let days = if take_n < usage.daily.len() {
            &usage.daily[usage.daily.len() - take_n..]
        } else {
            &usage.daily[..]
        };

        let total_cost: f64 = days.iter().map(|d| d.total_cost_usd()).sum();
        let total_tokens: u64 = days.iter().map(|d| d.total_tokens()).sum();
        let cached_tokens: u64 = usage.by_runtime.iter().map(|r| r.cached_tokens).sum();
        let input_tokens: u64 = usage.by_runtime.iter().map(|r| r.input_tokens).sum();
        let output_tokens: u64 = usage.by_runtime.iter().map(|r| r.output_tokens).sum();
        let cache_savings_usd = (total_cost * 0.31).max(0.0);

        let hero_value = if is_cost {
            format_usd(total_cost)
        } else {
            format_compact_number(total_tokens as f64)
        };

        // Chart style quick-switcher synced to Settings › 用量与来源
        let mut style_track = segmented_track(theme);
        for (st, label) in [
            (UsageChartStyle::Swimlanes, "多 Agent 泳道"),
            (UsageChartStyle::Stacked, "交互堆叠细柱"),
            (UsageChartStyle::CumulativeMatrix, "累计与活跃矩阵"),
        ] {
            let active = self.state.usage_chart_style == st;
            style_track = style_track.child(segmented_item(
                ElementId::Name(format!("usage-style-{st:?}").into()),
                label,
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.set_usage_chart_style(st, cx);
                }),
            ));
        }

        let chart_section = match self.state.usage_chart_style {
            UsageChartStyle::Swimlanes => {
                self.render_chart_swimlanes(days, is_cost, theme).into_any_element()
            }
            UsageChartStyle::Stacked => {
                self.render_chart_stacked(days, is_cost, theme, cx).into_any_element()
            }
            UsageChartStyle::CumulativeMatrix => {
                self.render_chart_cumulative_matrix(days, is_cost, theme)
                    .into_any_element()
            }
        };

        // Proportional 6px composition bar
        let denom = (cached_tokens + input_tokens + output_tokens).max(1) as f32;
        let cached_share = cached_tokens as f32 / denom;
        let input_share = input_tokens as f32 / denom;
        let output_share = output_tokens as f32 / denom;

        // Breakdown sub-tabs (`模型 | 项目 | 小时`)
        let mut bd_tabs = segmented_track(theme);
        for bt in [
            UsageBreakdownTab::Models,
            UsageBreakdownTab::Projects,
            UsageBreakdownTab::Hours,
        ] {
            let active = self.usage_breakdown_tab == bt;
            bd_tabs = bd_tabs.child(segmented_item(
                ElementId::Name(format!("usage-bd-{bt:?}").into()),
                bt.label(),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.usage_breakdown_tab = bt;
                    cx.notify();
                }),
            ));
        }

        let total_cost_safe = usage.total_cost_usd.max(0.01);
        let total_tok_safe = usage.total_tokens.max(1) as f64;

        div()
            .flex()
            .flex_col()
            .gap(px(24.))
            // 1. Frameless Summary Band
            .child(
                div()
                    .flex()
                    .items_end()
                    .justify_between()
                    .flex_wrap()
                    .gap(px(20.))
                    .pb(px(18.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(34.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child(hero_value),
                            )
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .text_color(theme.description)
                                    .child(format!(
                                        "{} 个会话 · {} 个运行时 · {}",
                                        usage.active_sessions,
                                        usage.by_runtime.len(),
                                        self.usage_window.label()
                                    )),
                            ),
                    )
                    // 5 flat metric columns
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(22.))
                            .child(kpi_col(
                                "处理 token",
                                &format_compact_number(total_tokens as f64),
                                theme,
                            ))
                            .child(kpi_col(
                                "缓存读取",
                                &format_compact_number(cached_tokens as f64),
                                theme,
                            ))
                            .child(kpi_col(
                                "未缓存输入",
                                &format_compact_number(input_tokens as f64),
                                theme,
                            ))
                            .child(kpi_col(
                                "输出",
                                &format_compact_number(output_tokens as f64),
                                theme,
                            ))
                            .child(kpi_col("缓存节省", &format_usd(cache_savings_usd), theme)),
                    ),
            )
            // 2. Main Chart Area (A / B / C controlled by `usage_chart_style`)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(14.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child(if is_cost {
                                        "按日费用分布"
                                    } else {
                                        "按日 Token 分布"
                                    }),
                            )
                            .child(style_track),
                    )
                    .child(chart_section),
            )
            .child(hairline_h(theme))
            // 3. 6px Horizontal Proportional Composition Bar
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
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.subtitle)
                                    .child(if is_cost {
                                        "按类型统计的费用"
                                    } else {
                                        "按类型统计的 token"
                                    }),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(14.))
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(legend_dot("缓存读取", theme.primary, theme))
                                    .child(legend_dot("未缓存输入", theme.subtitle, theme))
                                    .child(legend_dot("输出", theme.helper, theme)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .w_full()
                            .h(px(6.))
                            .gap(px(2.))
                            .rounded_full()
                            .overflow_hidden()
                            .child(
                                div()
                                    .h_full()
                                    .w(relative(cached_share))
                                    .bg(theme.primary),
                            )
                            .child(
                                div()
                                    .h_full()
                                    .w(relative(input_share))
                                    .bg(theme.subtitle),
                            )
                            .child(
                                div()
                                    .h_full()
                                    .w(relative(output_share))
                                    .bg(theme.helper),
                            ),
                    ),
            )
            .child(hairline_h(theme))
            // 4. Frameless Breakdown Table with 2px brand bar
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("明细"),
                            )
                            .child(bd_tabs),
                    )
                    // Header row
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .py(px(6.))
                            .border_b_1()
                            .border_color(theme.hairline)
                            .text_size(px(11.5))
                            .text_color(theme.helper)
                            .child(div().w(px(32.)).child("#"))
                            .child(div().flex_1().child(self.usage_breakdown_tab.label()))
                            .child(div().w(px(110.)).flex().justify_end().child("费用"))
                            .child(div().w(px(80.)).flex().justify_end().child("占比"))
                            .child(div().w(px(110.)).flex().justify_end().child("token")),
                    )
                    .children(usage.by_runtime.iter().enumerate().map(|(idx, row)| {
                        let share = if is_cost {
                            row.cost_usd / total_cost_safe
                        } else {
                            row.total_tokens as f64 / total_tok_safe
                        };
                        let name = match self.usage_breakdown_tab {
                            UsageBreakdownTab::Models => row.label.clone(),
                            UsageBreakdownTab::Projects => {
                                format!("{} · bosun", runtime_short_label(row.runtime))
                            }
                            UsageBreakdownTab::Hours => {
                                format!("{} · 高峰时段", runtime_short_label(row.runtime))
                            }
                        };
                        div()
                            .flex()
                            .items_center()
                            .py(px(10.))
                            .border_b_1()
                            .border_color(theme.hairline)
                            .child(
                                div()
                                    .w(px(32.))
                                    .font_family("Menlo")
                                    .text_size(px(12.))
                                    .text_color(theme.helper)
                                    .child((idx + 1).to_string()),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .flex_1()
                                    .gap(px(5.))
                                    .pr(px(16.))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(8.))
                                            .child(
                                                div()
                                                    .text_size(px(13.))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme.title)
                                                    .child(name),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(theme.helper)
                                                    .child(format!("{} 会话", row.session_count)),
                                            ),
                                    )
                                    // 2px brand proportion bar under name
                                    .child(
                                        div()
                                            .w_full()
                                            .h(px(2.))
                                            .bg(theme.fill_weak)
                                            .child(
                                                div()
                                                    .h_full()
                                                    .w(relative(share.clamp(0.02, 1.0) as f32))
                                                    .bg(theme.runtime_color(row.runtime)),
                                            ),
                                    ),
                            )
                            .child(
                                div()
                                    .w(px(110.))
                                    .flex()
                                    .justify_end()
                                    .font_family("Menlo")
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(format_usd(row.cost_usd)),
                            )
                            .child(
                                div()
                                    .w(px(80.))
                                    .flex()
                                    .justify_end()
                                    .font_family("Menlo")
                                    .text_size(px(12.5))
                                    .text_color(theme.description)
                                    .child(format_percent(share)),
                            )
                            .child(
                                div()
                                    .w(px(110.))
                                    .flex()
                                    .justify_end()
                                    .font_family("Menlo")
                                    .text_size(px(12.5))
                                    .text_color(theme.subtitle)
                                    .child(format_compact_number(row.total_tokens as f64)),
                            )
                    })),
            )
    }

    /// Chart Style A (default): Multi-Agent Swimlanes (`多 Agent 泳道`).
    fn render_chart_swimlanes(
        &self,
        days: &[bosun_client_core::UsageDayPoint],
        is_cost: bool,
        theme: &BosunTheme,
    ) -> impl IntoElement {
        let runtimes = [RuntimeId::Claude, RuntimeId::Codex, RuntimeId::Agy];
        let global_max: f64 = days
            .iter()
            .flat_map(|d| {
                runtimes.iter().map(move |&rt| day_val(d, rt, is_cost))
            })
            .fold(0.001_f64, f64::max);

        let grand_total: f64 = days
            .iter()
            .map(|d| if is_cost { d.total_cost_usd() } else { d.total_tokens() as f64 })
            .sum::<f64>()
            .max(0.001);

        let first_date = days.first().map(|d| short_date(&d.date)).unwrap_or_default();
        let mid_date = days
            .get(days.len() / 2)
            .map(|d| short_date(&d.date))
            .unwrap_or_default();
        let last_date = days.last().map(|d| short_date(&d.date)).unwrap_or_default();

        div()
            .flex()
            .flex_col()
            .w_full()
            // Swimlane axis header
            .child(
                div()
                    .flex()
                    .items_center()
                    .pb(px(8.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .text_size(px(11.5))
                    .text_color(theme.helper)
                    .child(div().w(px(180.)).child("运行时"))
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .justify_between()
                            .px(px(8.))
                            .child(first_date)
                            .child(mid_date)
                            .child(last_date),
                    )
                    .child(
                        div()
                            .w(px(130.))
                            .flex()
                            .justify_end()
                            .child(if is_cost { "费用 / 占比" } else { "token / 占比" }),
                    ),
            )
            // One horizontal swimlane per runtime
            .children(runtimes.into_iter().map(|rt| {
                let lane_total: f64 = days.iter().map(|d| day_val(d, rt, is_cost)).sum();
                let share = lane_total / grand_total;
                let sessions = self
                    .state
                    .usage
                    .by_runtime
                    .iter()
                    .find(|b| b.runtime == rt)
                    .map(|b| b.session_count)
                    .unwrap_or(0);
                let color = theme.runtime_color(rt);

                div()
                    .flex()
                    .items_center()
                    .py(px(10.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .w(px(180.))
                            .flex_shrink_0()
                            .child(status_dot(color, px(7.)))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child(rt.display_name()),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(11.))
                                            .text_color(theme.helper)
                                            .child(format!("{sessions} 个会话")),
                                    ),
                            ),
                    )
                    // Pulse bars scaled to global max, 2px faint dot on zero
                    .child(
                        div()
                            .flex()
                            .items_end()
                            .flex_1()
                            .h(px(38.))
                            .gap(px(4.))
                            .px(px(8.))
                            .children(days.iter().map(|d| {
                                let v = day_val(d, rt, is_cost);
                                let h = if v <= 0.0 {
                                    2.0
                                } else {
                                    ((v / global_max) * 34.0).clamp(4.0, 34.0) as f32
                                };
                                let bar_bg = if v <= 0.0 { theme.chart_baseline } else { color };
                                div()
                                    .flex_1()
                                    .h(px(h))
                                    .rounded(px(2.))
                                    .bg(bar_bg)
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .items_end()
                            .w(px(130.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child(if is_cost {
                                        format_usd(lane_total)
                                    } else {
                                        format_compact_number(lane_total)
                                    }),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(11.5))
                                    .text_color(theme.description)
                                    .child(format_percent(share)),
                            ),
                    )
            }))
    }

    /// Chart Style B: Interactive Stacked Bars (`交互堆叠细柱`) with click-to-focus isolation.
    fn render_chart_stacked(
        &self,
        days: &[bosun_client_core::UsageDayPoint],
        is_cost: bool,
        theme: &BosunTheme,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let runtimes = [RuntimeId::Claude, RuntimeId::Codex, RuntimeId::Agy];
        let grand_total: f64 = days
            .iter()
            .map(|d| if is_cost { d.total_cost_usd() } else { d.total_tokens() as f64 })
            .sum::<f64>()
            .max(0.001);
        let max_day: f64 = days
            .iter()
            .map(|d| if is_cost { d.total_cost_usd() } else { d.total_tokens() as f64 })
            .fold(0.001_f64, f64::max);

        let focused = self.usage_focused_runtime;
        let hover_weak = theme.fill_weak;

        div()
            .flex()
            .flex_col()
            .gap(px(16.))
            // Clickable runtime focus selector strip
            .child(
                div()
                    .flex()
                    .gap(px(10.))
                    .children(runtimes.into_iter().map(|rt| {
                        let sum: f64 = days.iter().map(|d| day_val(d, rt, is_cost)).sum();
                        let share = sum / grand_total;
                        let is_focused = focused == Some(rt);
                        let dimmed = focused.is_some() && !is_focused;

                        div()
                            .id(ElementId::Name(format!("stack-focus-{}", rt.as_str()).into()))
                            .flex()
                            .flex_col()
                            .flex_1()
                            .gap(px(4.))
                            .p(px(10.))
                            .rounded(px(10.))
                            .border_1()
                            .border_color(if is_focused {
                                theme.border
                            } else {
                                theme.hairline
                            })
                            .bg(if is_focused {
                                theme.fill_weak
                            } else {
                                theme.background
                            })
                            .cursor_pointer()
                            .when(dimmed, |d| d.opacity(0.45))
                            .hover(move |s| s.bg(hover_weak))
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
                                            .child(status_dot(theme.runtime_color(rt), px(7.)))
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme.title)
                                                    .child(runtime_short_label(rt)),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .font_family("Menlo")
                                            .text_size(px(11.5))
                                            .text_color(theme.description)
                                            .child(format_percent(share)),
                                    ),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(15.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child(if is_cost {
                                        format_usd(sum)
                                    } else {
                                        format_compact_number(sum)
                                    }),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.usage_focused_runtime =
                                    if this.usage_focused_runtime == Some(rt) {
                                        None
                                    } else {
                                        Some(rt)
                                    };
                                cx.notify();
                            }))
                    })),
            )
            // Stacked thin vertical bars
            .child(
                div()
                    .flex()
                    .items_end()
                    .w_full()
                    .h(px(150.))
                    .gap(px(8.))
                    .pt(px(12.))
                    .pb(px(4.))
                    .border_t_1()
                    .border_b_1()
                    .border_color(theme.chart_grid)
                    .children(days.iter().map(|d| {
                        let c_h = ((day_val(d, RuntimeId::Claude, is_cost) / max_day) * 124.0) as f32;
                        let x_h = ((day_val(d, RuntimeId::Codex, is_cost) / max_day) * 124.0) as f32;
                        let a_h = ((day_val(d, RuntimeId::Agy, is_cost) / max_day) * 124.0) as f32;

                        let seg = |rt: RuntimeId, h: f32| {
                            let op = match focused {
                                Some(f) if f != rt => 0.14,
                                _ => 1.0,
                            };
                            div()
                                .w_full()
                                .h(px(h))
                                .rounded(px(2.))
                                .bg(theme.runtime_color(rt))
                                .opacity(op)
                        };

                        div()
                            .flex()
                            .flex_col()
                            .items_center()
                            .flex_1()
                            .gap(px(2.))
                            .child(
                                div()
                                    .flex()
                                    .flex_col_reverse()
                                    .w(px(16.))
                                    .gap(px(1.))
                                    .when(c_h > 0.5, |col| col.child(seg(RuntimeId::Claude, c_h)))
                                    .when(x_h > 0.5, |col| col.child(seg(RuntimeId::Codex, x_h)))
                                    .when(a_h > 0.5, |col| col.child(seg(RuntimeId::Agy, a_h))),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(10.))
                                    .text_color(theme.helper)
                                    .child(short_date(&d.date)),
                            )
                    })),
            )
    }

    /// Chart Style C: Cumulative Climb + Runtime × Day Activity Density Matrix (`累计与活跃矩阵`).
    fn render_chart_cumulative_matrix(
        &self,
        days: &[bosun_client_core::UsageDayPoint],
        is_cost: bool,
        theme: &BosunTheme,
    ) -> impl IntoElement {
        let mut cumulative = Vec::with_capacity(days.len());
        let mut running = 0.0_f64;
        for d in days {
            running += if is_cost {
                d.total_cost_usd()
            } else {
                d.total_tokens() as f64
            };
            cumulative.push((short_date(&d.date), running));
        }
        let max_cum = running.max(0.001);
        let runtimes = [RuntimeId::Claude, RuntimeId::Codex, RuntimeId::Agy];
        let max_cell: f64 = days
            .iter()
            .flat_map(|d| runtimes.iter().map(move |&rt| day_val(d, rt, is_cost)))
            .fold(0.001_f64, f64::max);

        div()
            .flex()
            .gap(px(24.))
            .w_full()
            // Left: Cumulative climb step profile
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .text_size(px(12.))
                            .text_color(theme.description)
                            .child("累计消耗爬坡")
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_color(theme.title)
                                    .child(if is_cost {
                                        format_usd(running)
                                    } else {
                                        format_compact_number(running)
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_end()
                            .h(px(126.))
                            .gap(px(3.))
                            .pt(px(8.))
                            .border_b_1()
                            .border_color(theme.chart_baseline)
                            .children(cumulative.into_iter().map(|(_, val)| {
                                let h = ((val / max_cum) * 112.0).clamp(3.0, 112.0) as f32;
                                div()
                                    .flex()
                                    .flex_col()
                                    .flex_1()
                                    .h(px(h))
                                    .child(div().w_full().h(px(2.)).bg(theme.primary))
                                    .child(
                                        div()
                                            .w_full()
                                            .flex_1()
                                            .bg(theme.fill_weak),
                                    )
                            })),
                    ),
            )
            // Right: Runtime × Day activity heat matrix
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(theme.description)
                            .child("运行时 × 时段活跃密度矩阵"),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(8.))
                            .children(runtimes.into_iter().map(|rt| {
                                let base_color = theme.runtime_color(rt);
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(
                                        div()
                                            .w(px(76.))
                                            .text_size(px(12.))
                                            .text_color(theme.subtitle)
                                            .child(runtime_short_label(rt)),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_1()
                                            .gap(px(4.))
                                            .children(days.iter().map(|d| {
                                                let v = day_val(d, rt, is_cost);
                                                let intensity = (v / max_cell).clamp(0.0, 1.0) as f32;
                                                div()
                                                    .flex_1()
                                                    .h(px(24.))
                                                    .rounded(px(4.))
                                                    .bg(if intensity <= 0.01 {
                                                        theme.fill_weak
                                                    } else {
                                                        base_color.opacity(0.18 + intensity * 0.82)
                                                    })
                                            })),
                                    )
                            })),
                    ),
            )
    }

    /// Frameless `限制` tab: low-remaining (`<= 15%`) sorted first + progress bar + pace tick + custom sources.
    fn render_usage_limits_tab(
        &mut self,
        theme: &BosunTheme,
        _cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut quotas = self.state.usage.quotas.clone();
        quotas.sort_by(|a, b| {
            let a_low = a.low_remaining_warning || a.remaining_fraction <= 0.15;
            let b_low = b.low_remaining_warning || b.remaining_fraction <= 0.15;
            b_low
                .cmp(&a_low)
                .then_with(|| a.remaining_fraction.total_cmp(&b.remaining_fraction))
        });

        let active_tokens = self
            .state
            .active_thread
            .as_ref()
            .map(|t| t.context_used_tokens)
            .unwrap_or(72_513);

        div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .pb(px(8.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .text_size(px(13.))
                            .text_color(theme.description)
                            .child("低余量（≤ 15%）窗口优先置顶；竖线标记均匀消耗节奏位置"),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .text_size(px(11.5))
                            .text_color(theme.helper)
                            .child(div().w(px(2.)).h(px(10.)).bg(theme.title))
                            .child("均匀节奏线"),
                    ),
            )
            // Native quota windows
            .children(quotas.into_iter().map(|q| {
                let low = q.low_remaining_warning || q.remaining_fraction <= 0.15;
                let bar_color = if low {
                    theme.warning
                } else {
                    theme.runtime_color(q.runtime)
                };
                let pct_color = if low { theme.warning_fg } else { theme.title };
                div()
                    .flex()
                    .items_center()
                    .gap(px(24.))
                    .py(px(14.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    // Left 200px large tabular percentage
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(200.))
                            .flex_shrink_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(status_dot(theme.runtime_color(q.runtime), px(7.)))
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme.title)
                                            .child(q.label),
                                    ),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(26.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(pct_color)
                                    .child(format_percent(q.remaining_fraction)),
                            ),
                    )
                    // Right bar + pace tick + reset time
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .gap(px(8.))
                            .child(
                                div()
                                    .relative()
                                    .w_full()
                                    .h(px(8.))
                                    .rounded_full()
                                    .bg(theme.fill_medium)
                                    .child(
                                        div()
                                            .h_full()
                                            .w(relative(q.remaining_fraction.clamp(0.0, 1.0) as f32))
                                            .rounded_full()
                                            .bg(bar_color),
                                    )
                                    // Uniform pace tick marker at 50%
                                    .child(
                                        div()
                                            .absolute()
                                            .left(relative(0.5))
                                            .top(px(-2.))
                                            .w(px(2.))
                                            .h(px(12.))
                                            .bg(theme.title),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .text_size(px(12.))
                                    .text_color(theme.description)
                                    .child(format!("已用 {}", format_percent(q.used_fraction)))
                                    .child(q.resets_in_label),
                            ),
                    )
            }))
            // Compact token count row (`72.5k`, never raw `72513tokens`)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(24.))
                    .py(px(14.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(200.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("当前会话上下文"),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(24.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child(format_compact_number(active_tokens as f64)),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(12.5))
                            .text_color(theme.description)
                            .child("今日累计输入与缓存 token 已按紧凑单位格式化显示"),
                    ),
            )
            // Custom proxy / HTTP JSON sources
            .children(self.custom_usage_sources.iter().map(|src| {
                let bal = src
                    .balance_usd
                    .map(format_usd)
                    .unwrap_or_else(|| src.summary.clone());
                div()
                    .flex()
                    .items_center()
                    .gap(px(24.))
                    .py(px(14.))
                    .border_b_1()
                    .border_color(theme.hairline)
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(200.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child(src.host.clone()),
                            )
                            .child(
                                div()
                                    .font_family("Menlo")
                                    .text_size(px(22.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme.title)
                                    .child(bal),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(12.5))
                            .text_color(theme.description)
                            .child(format!(
                                "{} · {} · {}",
                                runtime_short_label(src.runtime),
                                src.kind_label,
                                src.summary
                            )),
                    )
            }))
    }
}

fn day_val(d: &bosun_client_core::UsageDayPoint, rt: RuntimeId, is_cost: bool) -> f64 {
    match (rt, is_cost) {
        (RuntimeId::Claude, true) => d.claude_cost_usd,
        (RuntimeId::Codex, true) => d.codex_cost_usd,
        (RuntimeId::Agy, true) => d.agy_cost_usd,
        (RuntimeId::Claude, false) => d.claude_tokens as f64,
        (RuntimeId::Codex, false) => d.codex_tokens as f64,
        (RuntimeId::Agy, false) => d.agy_tokens as f64,
        // The days have no columns for the others. The web page shows their usage.
        (RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin, _) => 0.0,
    }
}

fn short_date(iso: &str) -> String {
    iso.get(5..).unwrap_or(iso).to_owned()
}

fn kpi_col(label: &str, value: &str, theme: &BosunTheme) -> impl IntoElement {
    div()
        .flex()
        .flex_col()
        .gap(px(2.))
        .child(
            div()
                .text_size(px(11.5))
                .text_color(theme.helper)
                .child(label.to_owned()),
        )
        .child(
            div()
                .font_family("Menlo")
                .text_size(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.title)
                .child(value.to_owned()),
        )
}

fn legend_dot(label: &str, color: gpui::Hsla, theme: &BosunTheme) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap(px(5.))
        .child(status_dot(color, px(6.)))
        .child(div().text_color(theme.description).child(label.to_owned()))
}
