//! Zero-layout-jump New Thread home screen strictly following `bosun-uxui/02-home-composer-statusbar.md`.
//! Anchored calmly in upper-center (`pt-[88px]`, `max-w-[640px]`) so opening/closing the ModelPicker
//! shifts the composer by strictly 0px.

use bosun_client_core::bosun_protocol::WorkspaceMode;
use gpui::{
    Context, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use gpui_kit_assets::IconName;

use crate::app::BosunApp;
use crate::components::{lucide_icon, segmented_item, segmented_track, status_dot};
use crate::config::{permission_mode_label, workspace_mode_label};
use crate::theme::BosunTheme;

impl BosunApp {
    pub fn render_new_thread(
        &mut self,
        theme: &BosunTheme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let machine = self
            .state
            .machines
            .iter()
            .find(|m| m.id == self.selected_machine_id)
            .or_else(|| self.state.machines.first())
            .cloned();

        let project = self
            .state
            .projects
            .iter()
            .find(|p| self.selected_project_id.as_deref() == Some(p.id.as_str()))
            .or_else(|| {
                machine.as_ref().and_then(|m| {
                    self.state
                        .projects
                        .iter()
                        .find(|p| p.machine_id == m.id)
                })
            })
            .cloned();

        let location_text = match (&machine, &project) {
            (Some(m), Some(p)) => format!("{} · {}", m.name, p.name),
            (Some(m), None) => m.name.clone(),
            _ => "本机工作区".to_owned(),
        };

        let hover_weak = theme.fill_weak;
        let hover_fill = theme.fill;

        let mut ws_track = segmented_track(theme);
        for mode in [
            WorkspaceMode::Worktree,
            WorkspaceMode::MainDir,
            WorkspaceMode::Scratch,
        ] {
            let active = self.draft_workspace_mode == mode;
            ws_track = ws_track.child(segmented_item(
                ElementId::Name(format!("nt-ws-{mode:?}").into()),
                workspace_mode_label(mode),
                active,
                theme,
                cx.listener(move |this, _, _, cx| {
                    this.draft_workspace_mode = mode;
                    cx.notify();
                }),
            ));
        }

        let machines_list = self.state.machines.clone();
        let projects_list = self.state.projects.clone();

        div()
            .relative()
            .flex()
            .flex_col()
            .items_center()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .bg(theme.background)
            // Fixed upper-center anchor: never shifts when model picker opens below!
            .pt(px(88.))
            .px(px(24.))
            .child(
                div()
                    .relative()
                    .flex()
                    .flex_col()
                    .w_full()
                    .max_w(px(640.))
                    .gap(px(14.))
                    // Quiet factual heading
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(22.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme.title)
                                    .child("新线程"),
                            )
                            .when_some(project.as_ref().and_then(|p| p.branch.clone()), |el, b| {
                                el.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(5.))
                                        .font_family("Menlo")
                                        .text_size(px(12.))
                                        .text_color(theme.description)
                                        .child(lucide_icon(
                                            IconName::GitBranch,
                                            px(13.),
                                            theme.helper,
                                        ))
                                        .child(b),
                                )
                            }),
                    )
                    // Composer card (0px vertical movement on ModelPicker open/close)
                    .child(self.render_composer(false, theme, window, cx))
                    // Controls bar below composer: Machine/Project pill, Permission pill, WorkspaceSegments
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .flex_wrap()
                            .gap(px(8.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .id("nt-location-pill")
                                            .flex()
                                            .items_center()
                                            .gap(px(6.))
                                            .h(px(30.))
                                            .px(px(10.))
                                            .rounded_full()
                                            .bg(theme.fill_weak)
                                            .cursor_pointer()
                                            .text_size(px(12.5))
                                            .text_color(theme.body)
                                            .hover(move |s| s.bg(hover_fill))
                                            .child(status_dot(
                                                if machine.as_ref().is_some_and(|m| m.online) {
                                                    theme.success
                                                } else {
                                                    theme.helper
                                                },
                                                px(6.),
                                            ))
                                            .child(location_text)
                                            .child(lucide_icon(
                                                IconName::ChevronDown,
                                                px(12.),
                                                theme.helper,
                                            ))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let next = !this.machine_picker_open;
                                                this.close_popovers();
                                                this.machine_picker_open = next;
                                                cx.notify();
                                            })),
                                    )
                                    .child(
                                        div()
                                            .id("nt-perm-pill")
                                            .flex()
                                            .items_center()
                                            .gap(px(5.))
                                            .h(px(30.))
                                            .px(px(10.))
                                            .rounded_full()
                                            .bg(theme.fill_weak)
                                            .cursor_pointer()
                                            .text_size(px(12.5))
                                            .text_color(theme.subtitle)
                                            .hover(move |s| s.bg(hover_fill))
                                            .child(lucide_icon(
                                                IconName::Shield,
                                                px(12.),
                                                theme.subtitle,
                                            ))
                                            .child(permission_mode_label(
                                                self.draft_permission_mode,
                                            ))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let next = !this.permission_picker_open;
                                                this.close_popovers();
                                                this.permission_picker_open = next;
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .child(ws_track),
                    )
                    // Machine & Project selector dropdown
                    .when(self.machine_picker_open, |this| {
                        this.child(
                            div()
                                .id("nt-machine-popover")
                                .absolute()
                                .left_0()
                                .top(px(210.))
                                .w(px(340.))
                                .rounded(px(14.))
                                .bg(theme.popover)
                                .border_1()
                                .border_color(theme.hairline)
                                .shadow(theme.popover_shadow())
                                .p(px(10.))
                                .flex()
                                .flex_col()
                                .gap(px(8.))
                                .children(machines_list.into_iter().map(|m| {
                                    let m_projects: Vec<_> = projects_list
                                        .iter()
                                        .filter(|p| p.machine_id == m.id)
                                        .cloned()
                                        .collect();
                                    let m_id = m.id.clone();
                                    let m_dot = if m.online {
                                        theme.success
                                    } else {
                                        theme.helper
                                    };
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(3.))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(6.))
                                                .px(px(6.))
                                                .py(px(3.))
                                                .child(status_dot(m_dot, px(6.)))
                                                .child(
                                                    div()
                                                        .text_size(px(12.))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(theme.subtitle)
                                                        .child(m.name),
                                                ),
                                        )
                                        .children(m_projects.into_iter().map(|p| {
                                            let pid = p.id.clone();
                                            let mid = m_id.clone();
                                            let active = self.selected_machine_id == mid
                                                && self.selected_project_id.as_deref()
                                                    == Some(pid.as_str());
                                            div()
                                                .id(ElementId::Name(
                                                    format!("nt-proj-{}", p.id).into(),
                                                ))
                                                .flex()
                                                .items_center()
                                                .justify_between()
                                                .px(px(10.))
                                                .py(px(6.))
                                                .rounded(px(8.))
                                                .cursor_pointer()
                                                .when(active, |d| d.bg(theme.fill_weak))
                                                .hover(move |s| s.bg(hover_weak))
                                                .child(
                                                    div()
                                                        .flex()
                                                        .flex_col()
                                                        .child(
                                                            div()
                                                                .text_size(px(12.5))
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(theme.title)
                                                                .child(p.name),
                                                        )
                                                        .child(
                                                            div()
                                                                .font_family("Menlo")
                                                                .text_size(px(11.))
                                                                .text_color(theme.helper)
                                                                .child(p.path),
                                                        ),
                                                )
                                                .when(active, |d| {
                                                    d.child(lucide_icon(
                                                        IconName::Check,
                                                        px(13.),
                                                        theme.title,
                                                    ))
                                                })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.selected_machine_id = mid.clone();
                                                    this.selected_project_id = Some(pid.clone());
                                                    this.machine_picker_open = false;
                                                    this.ensure_valid_draft_selection();
                                                    cx.notify();
                                                }))
                                        }))
                                })),
                        )
                    }),
            )
    }
}
