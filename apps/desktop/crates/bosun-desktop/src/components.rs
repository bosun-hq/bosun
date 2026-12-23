//! Reusable warm-neutral Bosun UI primitives strictly following `skills/design-system/SKILL.md`.
//! Zero gradients, zero glow, zero emojis, unified 8px/6px segmented tabs, 1px hairline separation.

use gpui::{
    App, ClickEvent, Div, ElementId, FontWeight, Hsla, InteractiveElement, IntoElement,
    ParentElement, Pixels, SharedString, Stateful, StatefulInteractiveElement, Styled, Window, div,
    prelude::FluentBuilder as _, px, svg,
};
use gpui_kit_assets::IconName;

use crate::theme::BosunTheme;

/// Renders a Lucide SVG icon from `gpui_kit_assets::AllAssets`.
pub fn lucide_icon(icon: IconName, size: Pixels, color: Hsla) -> impl IntoElement {
    svg()
        .path(icon.path())
        .size(size)
        .text_color(color)
        .flex_shrink_0()
}

/// 6px (or custom size) colored status / category dot. Color lives only on the dot.
pub fn status_dot(color: Hsla, size: Pixels) -> Div {
    div()
        .size(size)
        .rounded_full()
        .bg(color)
        .flex_shrink_0()
}

/// Horizontal 1px hairline divider.
pub fn hairline_h(theme: &BosunTheme) -> Div {
    div().w_full().h(px(1.)).bg(theme.hairline).flex_shrink_0()
}

/// Vertical 1px hairline divider.
pub fn hairline_v(theme: &BosunTheme, height: Pixels) -> Div {
    div().w(px(1.)).h(height).bg(theme.hairline).flex_shrink_0()
}

/// Unified soft-rounded Segmented Control track (`8px` radius, `fill_weak`, `2px` padding).
pub fn segmented_track(theme: &BosunTheme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(2.))
        .p(px(2.))
        .rounded(px(8.))
        .bg(theme.fill_weak)
        .flex_shrink_0()
}

/// Unified Segmented Control item (`6px` radius raised `surface_strong` thumb when active).
pub fn segmented_item(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    active: bool,
    theme: &BosunTheme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let hover_bg = theme.fill_weak;
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .h(px(26.))
        .px(px(10.))
        .rounded(px(6.))
        .flex_shrink_0()
        .cursor_pointer()
        .text_size(px(12.5))
        .font_weight(FontWeight::MEDIUM)
        .when(active, |this| {
            this.bg(theme.surface_strong)
                .text_color(theme.title)
                .shadow(theme.segment_thumb_shadow())
        })
        .when(!active, |this| {
            this.text_color(theme.description)
                .hover(move |s| s.bg(hover_bg))
        })
        .child(label.into())
        .on_click(on_click)
}

/// Primary pill button (near-black in Light, near-white in Dark — never brand color).
pub fn primary_button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    theme: &BosunTheme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let hover_bg = theme.primary_hover;
    let active_bg = theme.primary_pressed;
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.))
        .h(px(32.))
        .px(px(14.))
        .rounded_full()
        .bg(theme.primary)
        .text_color(theme.primary_foreground)
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .flex_shrink_0()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .child(label.into())
        .on_click(on_click)
}

/// Secondary pill button (`fill` background, neutral body ink).
pub fn secondary_button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    theme: &BosunTheme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let hover_bg = theme.fill_medium;
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.))
        .h(px(30.))
        .px(px(12.))
        .rounded_full()
        .bg(theme.fill)
        .text_color(theme.body)
        .text_size(px(12.5))
        .font_weight(FontWeight::MEDIUM)
        .flex_shrink_0()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .child(label.into())
        .on_click(on_click)
}

/// Subtle ghost text/icon button.
pub fn ghost_button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    active: bool,
    theme: &BosunTheme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let hover_bg = theme.fill_weak;
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(5.))
        .h(px(28.))
        .px(px(9.))
        .rounded(px(8.))
        .flex_shrink_0()
        .cursor_pointer()
        .text_size(px(12.5))
        .font_weight(FontWeight::MEDIUM)
        .when(active, |this| {
            this.bg(theme.fill).text_color(theme.title)
        })
        .when(!active, |this| {
            this.text_color(theme.subtitle)
                .hover(move |s| s.bg(hover_bg))
        })
        .child(label.into())
        .on_click(on_click)
}

/// Compact square icon-only ghost button (28x28px) with optional notification dot.
pub fn icon_button(
    id: impl Into<ElementId>,
    icon: IconName,
    active: bool,
    alert_dot: Option<Hsla>,
    theme: &BosunTheme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let hover_bg = theme.fill_weak;
    let color = if active { theme.title } else { theme.subtitle };
    div()
        .id(id)
        .relative()
        .flex()
        .items_center()
        .justify_center()
        .size(px(28.))
        .rounded(px(7.))
        .flex_shrink_0()
        .cursor_pointer()
        .when(active, |this| this.bg(theme.fill))
        .when(!active, |this| this.hover(move |s| s.bg(hover_bg)))
        .child(lucide_icon(icon, px(15.), color))
        .when_some(alert_dot, |this, dot_color| {
            this.child(
                div()
                    .absolute()
                    .top(px(4.))
                    .right(px(4.))
                    .size(px(6.))
                    .rounded_full()
                    .bg(dot_color),
            )
        })
        .on_click(on_click)
}

/// Neutral pill chip (`fill` background, muted subtitle ink).
pub fn neutral_chip(label: impl Into<SharedString>, theme: &BosunTheme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(5.))
        .h(px(22.))
        .px(px(8.))
        .rounded_full()
        .bg(theme.fill)
        .text_color(theme.subtitle)
        .text_size(px(11.5))
        .font_weight(FontWeight::MEDIUM)
        .flex_shrink_0()
        .child(label.into())
}

/// Tinted status badge (ONLY for states requiring attention).
pub fn status_badge(
    label: impl Into<SharedString>,
    bg: Hsla,
    border: Hsla,
    fg: Hsla,
) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(4.))
        .h(px(22.))
        .px(px(8.))
        .rounded_full()
        .bg(bg)
        .border_1()
        .border_color(border)
        .text_color(fg)
        .text_size(px(11.5))
        .font_weight(FontWeight::MEDIUM)
        .flex_shrink_0()
        .child(label.into())
}

/// Restrained Bosun pill switch matching Light/Dark tokens cleanly.
pub fn bosun_switch(
    id: impl Into<ElementId>,
    checked: bool,
    theme: &BosunTheme,
    on_toggle: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let track_bg = if checked {
        theme.primary
    } else {
        theme.fill_medium
    };
    let thumb_bg = if checked {
        theme.primary_foreground
    } else {
        theme.surface_strong
    };

    div()
        .id(id)
        .flex()
        .items_center()
        .w(px(36.))
        .h(px(20.))
        .p(px(2.))
        .rounded_full()
        .bg(track_bg)
        .flex_shrink_0()
        .cursor_pointer()
        .when(checked, |this| this.justify_end())
        .when(!checked, |this| this.justify_start())
        .child(
            div()
                .size(px(16.))
                .rounded_full()
                .bg(thumb_bg)
                .shadow(theme.segment_thumb_shadow()),
        )
        .on_click(on_toggle)
}

/// Formats a byte count cleanly (`412 B`, `18.4 KB`, `1.2 MB`).
pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Formats a millisecond duration compactly (`1.8s`, `420ms`).
pub fn format_duration_ms(ms: u64) -> String {
    if ms < 1000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else {
        let secs = ms / 1000;
        format!("{}m {}s", secs / 60, secs % 60)
    }
}

/// Formats a Unix millisecond timestamp as compact `HH:MM`.
pub fn format_time_hm(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|dt| dt.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_else(|| "--:--".to_owned())
}
