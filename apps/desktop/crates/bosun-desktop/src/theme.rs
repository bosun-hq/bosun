//! Bosun warm-neutral semantic theme mapped 1:1 from `apps/client/theme.json`
//! and synchronized onto `gpui_component::Theme`.

use bosun_client_core::ThemeMode;
use bosun_client_core::bosun_protocol::RuntimeId;
use gpui::{App, BoxShadow, Hsla, point, px, rgb, rgba};

/// Exact semantic color tokens for Bosun Light and Dark themes.
/// Zero raw ad-hoc colors in views — every component consumes fields of `BosunTheme`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BosunTheme {
    pub is_dark: bool,

    // Surfaces & layers
    pub background: Hsla,
    pub background_medium: Hsla,
    pub surface: Hsla,
    pub surface_strong: Hsla,
    pub popover: Hsla,
    pub overlay: Hsla,
    pub segment_shadow: Hsla,

    // Typography hierarchy
    pub title: Hsla,
    pub body: Hsla,
    pub subtitle: Hsla,
    pub description: Hsla,
    pub helper: Hsla,

    // Interactive primary & neutral fills
    pub primary: Hsla,
    pub primary_hover: Hsla,
    pub primary_pressed: Hsla,
    pub primary_foreground: Hsla,
    pub fill_weak: Hsla,
    pub fill: Hsla,
    pub fill_medium: Hsla,
    pub fill_strong: Hsla,

    // Borders & focus
    pub hairline: Hsla,
    pub border: Hsla,
    pub ring: Hsla,
    pub focus: Hsla,

    // Status semantic sets
    pub success: Hsla,
    pub success_bg: Hsla,
    pub success_border: Hsla,
    pub success_fg: Hsla,
    pub warning: Hsla,
    pub warning_bg: Hsla,
    pub warning_border: Hsla,
    pub warning_fg: Hsla,
    pub info_bg: Hsla,
    pub info_border: Hsla,
    pub info_fg: Hsla,
    pub danger: Hsla,
    pub danger_bg: Hsla,
    pub danger_border: Hsla,

    // Diff & syntax tokens
    pub diff_add: Hsla,
    pub diff_del: Hsla,
    pub diff_add_gutter: Hsla,
    pub diff_del_gutter: Hsla,
    pub diff_add_emphasis: Hsla,
    pub diff_del_emphasis: Hsla,
    pub diff_add_bar: Hsla,
    pub diff_del_bar: Hsla,
    pub diff_add_fg: Hsla,
    pub diff_del_fg: Hsla,
    pub diff_gutter: Hsla,
    pub code_fg: Hsla,
    pub syntax_comment: Hsla,
    pub syntax_string: Hsla,
    pub syntax_number: Hsla,
    pub syntax_keyword: Hsla,
    pub syntax_title: Hsla,
    pub syntax_attr: Hsla,

    // Data visualization series & chart chrome
    pub series_claude: Hsla,
    pub series_codex: Hsla,
    pub series_agy: Hsla,
    pub chart_single: Hsla,
    pub chart_other: Hsla,
    pub chart_grid: Hsla,
    pub chart_baseline: Hsla,
    pub chart_hover: Hsla,
    pub trend_red: Hsla,
    pub trend_green: Hsla,

    // Terminal surface (intentionally dark in both Light & Dark)
    pub terminal_bg: Hsla,
    pub terminal_fg: Hsla,
    pub terminal_dim: Hsla,
    pub terminal_fill: Hsla,
    pub terminal_line: Hsla,
}

impl BosunTheme {
    /// Exact Light tokens from `apps/client/theme.json`.
    pub fn light() -> Self {
        Self {
            is_dark: false,

            background: rgb(0xfbfaf9).into(),
            background_medium: rgb(0xf6f0ec).into(),
            surface: rgb(0xffffff).into(),
            surface_strong: rgb(0xffffff).into(),
            popover: rgb(0xffffff).into(),
            overlay: rgba(0x1616162e).into(),
            segment_shadow: rgba(0x0000000f).into(),

            title: rgb(0x161616).into(),
            body: rgb(0x1d1d1c).into(),
            subtitle: rgb(0x554f4c).into(),
            description: rgb(0x7a6f6b).into(),
            helper: rgb(0x9f928e).into(),

            primary: rgb(0x1d1d1c).into(),
            primary_hover: rgb(0x333130).into(),
            primary_pressed: rgb(0x3e3b3a).into(),
            primary_foreground: rgb(0xffffff).into(),
            fill_weak: rgba(0x60000008).into(),
            fill: rgba(0x60200010).into(),
            fill_medium: rgba(0x661f0019).into(),
            fill_strong: rgba(0x58200020).into(),

            hairline: rgba(0x60200010).into(),
            border: rgba(0x49150031).into(),
            ring: rgb(0x2a78d6).into(),
            focus: rgb(0x1d4f8f).into(),

            success: rgb(0x00b489).into(),
            success_bg: rgb(0xe6f6ef).into(),
            success_border: rgb(0xbfe8d6).into(),
            success_fg: rgb(0x00684f).into(),
            warning: rgb(0xff8e1d).into(),
            warning_bg: rgb(0xfff6e5).into(),
            warning_border: rgb(0xffe3b2).into(),
            warning_fg: rgb(0xc2670c).into(),
            info_bg: rgb(0xeef4fd).into(),
            info_border: rgb(0xc9dcf6).into(),
            info_fg: rgb(0x1d4f8f).into(),
            danger: rgb(0xb9241c).into(),
            danger_bg: rgb(0xfdeeed).into(),
            danger_border: rgb(0xf3c7c3).into(),

            diff_add: rgb(0xe8f6f0).into(),
            diff_del: rgb(0xffebe7).into(),
            diff_add_gutter: rgb(0xeef9f4).into(),
            diff_del_gutter: rgb(0xfff0ed).into(),
            diff_add_emphasis: rgba(0x00b48947).into(),
            diff_del_emphasis: rgba(0xf54b453d).into(),
            diff_add_bar: rgb(0x00b489).into(),
            diff_del_bar: rgb(0xf54b45).into(),
            diff_add_fg: rgb(0x13725c).into(),
            diff_del_fg: rgb(0xb9241c).into(),
            diff_gutter: rgb(0x7e899f).into(),
            code_fg: rgb(0x161616).into(),
            syntax_comment: rgb(0x756a66).into(),
            syntax_string: rgb(0x1d6bc0).into(),
            syntax_number: rgb(0x0f7480).into(),
            syntax_keyword: rgb(0x9a3b8f).into(),
            syntax_title: rgb(0x0f7480).into(),
            syntax_attr: rgb(0xb53519).into(),

            series_claude: rgb(0xeb6834).into(),
            series_codex: rgb(0x2a78d6).into(),
            series_agy: rgb(0xd6409f).into(),
            chart_single: rgb(0x25211e).into(),
            chart_other: rgb(0xc4b7b4).into(),
            chart_grid: rgba(0x6020000e).into(),
            chart_baseline: rgba(0x4915001a).into(),
            chart_hover: rgba(0x6020000a).into(),
            trend_red: rgb(0xc8322f).into(),
            trend_green: rgb(0x0f7a4d).into(),

            terminal_bg: rgb(0x282c34).into(),
            terminal_fg: rgb(0xffffff).into(),
            terminal_dim: rgb(0xa0a6b3).into(),
            terminal_fill: rgba(0xffffff1a).into(),
            terminal_line: rgba(0xffffff14).into(),
        }
    }

    /// Exact Dark tokens from `apps/client/theme.json`.
    pub fn dark() -> Self {
        Self {
            is_dark: true,

            background: rgb(0x1d1d1c).into(),
            background_medium: rgb(0x161616).into(),
            surface: rgb(0x242321).into(),
            surface_strong: rgb(0x333130).into(),
            popover: rgb(0x2b2a29).into(),
            overlay: rgba(0x00000099).into(),
            segment_shadow: rgba(0x0000000f).into(),

            title: rgb(0xe5dcd9).into(),
            body: rgb(0xdcd2ce).into(),
            subtitle: rgb(0xd0c4c0).into(),
            description: rgb(0xab9e9a).into(),
            helper: rgb(0x877a76).into(),

            primary: rgb(0xfaf7f7).into(),
            primary_hover: rgb(0xf6f0ec).into(),
            primary_pressed: rgb(0xebe3e0).into(),
            primary_foreground: rgb(0x000000).into(),
            fill_weak: rgba(0xffdbb70f).into(),
            fill: rgba(0xffdbc917).into(),
            fill_medium: rgba(0xffdcc61f).into(),
            fill_strong: rgba(0xffe4d326).into(),

            hairline: rgba(0xffdcc61f).into(),
            border: rgba(0xffe8dc38).into(),
            ring: rgb(0x6fb1ff).into(),
            focus: rgb(0x6fb1ff).into(),

            success: rgb(0x00b489).into(),
            success_bg: rgb(0x052e24).into(),
            success_border: rgb(0x0f3e33).into(),
            success_fg: rgb(0x2cc29d).into(),
            warning: rgb(0xff8e1d).into(),
            warning_bg: rgb(0x432507).into(),
            warning_border: rgb(0x7c4712).into(),
            warning_fg: rgb(0xf0a043).into(),
            info_bg: rgb(0x173654).into(),
            info_border: rgb(0x1e548a).into(),
            info_fg: rgb(0x9accff).into(),
            danger: rgb(0xf76e66).into(),
            danger_bg: rgb(0x450f0a).into(),
            danger_border: rgb(0x7f251d).into(),

            diff_add: rgb(0x2b3d34).into(),
            diff_del: rgb(0x4b2e28).into(),
            diff_add_gutter: rgb(0x29372f).into(),
            diff_del_gutter: rgb(0x412c26).into(),
            diff_add_emphasis: rgba(0x00b48947).into(),
            diff_del_emphasis: rgba(0xf54b453d).into(),
            diff_add_bar: rgb(0x00b489).into(),
            diff_del_bar: rgb(0xf54b45).into(),
            diff_add_fg: rgb(0x2cc29d).into(),
            diff_del_fg: rgb(0xf76e66).into(),
            diff_gutter: rgb(0x838b9f).into(),
            code_fg: rgb(0xe5dcd9).into(),
            syntax_comment: rgb(0x9d908c).into(),
            syntax_string: rgb(0x6fb1ff).into(),
            syntax_number: rgb(0x4cc3cf).into(),
            syntax_keyword: rgb(0xd48ccc).into(),
            syntax_title: rgb(0x4cc3cf).into(),
            syntax_attr: rgb(0xf67a60).into(),

            series_claude: rgb(0xe96834).into(),
            series_codex: rgb(0x176fc2).into(),
            series_agy: rgb(0xe05fb0).into(),
            chart_single: rgb(0xe5dcd9).into(),
            chart_other: rgb(0x615a57).into(),
            chart_grid: rgba(0xffdcc60f).into(),
            chart_baseline: rgba(0xffe8dc1f).into(),
            chart_hover: rgba(0xffdcc612).into(),
            trend_red: rgb(0xf2706a).into(),
            trend_green: rgb(0x2cc29d).into(),

            terminal_bg: rgb(0x282c34).into(),
            terminal_fg: rgb(0xffffff).into(),
            terminal_dim: rgb(0xa0a6b3).into(),
            terminal_fill: rgba(0xffffff1a).into(),
            terminal_line: rgba(0xffffff14).into(),
        }
    }

    pub fn for_mode(mode: ThemeMode, system_dark: bool) -> Self {
        match mode {
            ThemeMode::Light => Self::light(),
            ThemeMode::Dark => Self::dark(),
            ThemeMode::System => {
                if system_dark {
                    Self::dark()
                } else {
                    Self::light()
                }
            }
        }
    }

    pub fn runtime_color(&self, runtime: RuntimeId) -> Hsla {
        match runtime {
            RuntimeId::Claude => self.series_claude,
            RuntimeId::Codex => self.series_codex,
            // The web page has the same colors (`tokens.css`).
            RuntimeId::Agy => self.series_agy,
            RuntimeId::Grok => rgb(0x0d9488).into(),
            RuntimeId::Dsh => rgb(0x4a3aa8).into(),
            RuntimeId::Devin => rgb(0x8b5cf6).into(),
        }
    }

    pub fn card_shadow(&self) -> Vec<BoxShadow> {
        vec![BoxShadow {
            color: rgba(0x0000000a).into(),
            offset: point(px(0.), px(1.)),
            blur_radius: px(3.),
            spread_radius: px(0.),
            inset: false,
        }]
    }

    pub fn popover_shadow(&self) -> Vec<BoxShadow> {
        vec![
            BoxShadow {
                color: rgba(0x00000010).into(),
                offset: point(px(0.), px(12.)),
                blur_radius: px(24.),
                spread_radius: px(-4.),
                inset: false,
            },
            BoxShadow {
                color: rgba(0x0000001a).into(),
                offset: point(px(0.), px(0.)),
                blur_radius: px(1.),
                spread_radius: px(0.),
                inset: false,
            },
        ]
    }

    pub fn segment_thumb_shadow(&self) -> Vec<BoxShadow> {
        vec![BoxShadow {
            color: self.segment_shadow,
            offset: point(px(0.), px(1.)),
            blur_radius: px(2.),
            spread_radius: px(0.),
            inset: false,
        }]
    }
}

/// Synchronizes `gpui_component::Theme` colors so inputs, scrollbars, and Markdown `TextView`
/// match Bosun's warm-neutral palette seamlessly.
pub fn sync_gpui_component_theme(bosun: &BosunTheme, cx: &mut App) {
    let target_mode = if bosun.is_dark {
        gpui_component::ThemeMode::Dark
    } else {
        gpui_component::ThemeMode::Light
    };

    if gpui_component::Theme::global(cx).mode != target_mode {
        gpui_component::Theme::change(target_mode, None, cx);
    }

    gpui_component::Theme::update(cx, |theme| {
        theme.colors.background = bosun.background;
        theme.colors.foreground = bosun.body;
        theme.colors.popover = bosun.popover;
        theme.colors.popover_foreground = bosun.body;
        theme.colors.primary = bosun.primary;
        theme.colors.primary_hover = bosun.primary_hover;
        theme.colors.primary_active = bosun.primary_pressed;
        theme.colors.primary_foreground = bosun.primary_foreground;
        theme.colors.secondary = bosun.fill;
        theme.colors.secondary_hover = bosun.fill_medium;
        theme.colors.secondary_active = bosun.fill_strong;
        theme.colors.secondary_foreground = bosun.body;
        theme.colors.muted = bosun.fill_weak;
        theme.colors.muted_foreground = bosun.description;
        theme.colors.accent = bosun.fill;
        theme.colors.accent_foreground = bosun.title;
        theme.colors.border = bosun.border;
        theme.colors.input = bosun.border;
        theme.colors.ring = bosun.ring;
        theme.colors.caret = bosun.primary;
        theme.colors.selection = bosun.info_bg;
        theme.colors.danger = bosun.danger;
        theme.colors.danger_foreground = bosun.primary_foreground;
        theme.colors.success = bosun.success;
        theme.colors.warning = bosun.warning;
        theme.colors.info = bosun.info_fg;
        theme.colors.sidebar = bosun.background;
        theme.colors.sidebar_border = bosun.hairline;
        theme.colors.sidebar_foreground = bosun.body;
        theme.colors.scrollbar = bosun.background;
        theme.colors.scrollbar_thumb = bosun.fill_strong;
        theme.colors.scrollbar_thumb_hover = bosun.border;
        theme.colors.link = bosun.info_fg;
        theme.colors.link_hover = bosun.focus;
        theme.radius = px(8.);
        theme.radius_lg = px(14.);
        theme.font_size = px(14.);
        theme.mono_font_size = px(13.);
    });
}
