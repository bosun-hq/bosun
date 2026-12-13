// The composer's permission mode pill and its menu (dropdown-menu.md): 只读 / 需审批 / 自动编辑 / 完全放行.
// The menu lists only what the thread's machine advertises and does not exceed its cap (modePicker in the
// store); a machine that advertises nothing keeps the legacy pill. A change takes effect on the next action
// and shows as pending until the thread reports it. 完全放行 asks once per thread, for this session.
import { effect, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Dialog, Menu, MenuItem } from "nsh/base";
import { codexFullAccessWarning, modeMenuDescription, modeMidTurnNotice, modeWaitingNotice } from "../data/modePicker";
import { MODE_LABEL, type PermissionMode } from "../data/permissions";
import type { Store } from "../store";
import { Button, Icon, ink, type IconName } from "./kit";

export const MODE_ICON: Record<PermissionMode, IconName> = {
  read_only: "eye",
  approval_required: "shield",
  auto_edit: "edit",
  full_access: "shieldOff",
};

/** Amber for 需审批 as before; the danger tone for 完全放行. */
export const modeTint = (mode: PermissionMode) => mode === "approval_required" ? ink.warningFg : mode === "full_access" ? ink.danger : undefined;

export function ModePicker(props: { store: Store; compact?: boolean; openRequest?: () => number }) {
  const s = props.store;
  const picker = () => s.modePicker();
  const menuOpen = signal(false);
  const asking = signal(false);
  const busy = signal(false);
  const failed = signal(false);
  const midTurnNote = signal(false);
  let lastOpenRequest = untracked(() => props.openRequest?.() ?? 0);
  effect(() => {
    const req = props.openRequest?.() ?? 0;
    if (req <= lastOpenRequest) return;
    lastOpenRequest = req;
    untracked(() => {
      if (picker()?.canChange) menuOpen.set(true);
    });
  });

  const apply = async (mode: PermissionMode): Promise<boolean> => {
    busy.set(true);
    failed.set(false);
    const pendingBefore = s.allDecidableApprovals().length;
    try {
      await s.changeMode(mode);
      asking.set(false);
      midTurnNote.set(s.supportsMidTurnModeSwitch() && pendingBefore > 0);
      return true;
    } catch {
      failed.set(true);
      if (!asking()) s.heldNotice.set("无法切换模式，当前模式未改变");
      return false;
    } finally { busy.set(false); }
  };
  const choose = (mode: PermissionMode) => {
    if (mode === "full_access" && picker()?.shown !== "full_access" && !s.fullAccessConfirmed()) {
      failed.set(false);
      asking.set(true);
    } else void apply(mode);
  };
  const description = (mode: PermissionMode) => modeMenuDescription(mode, s.supportsMidTurnModeSwitch(), s.summary()?.location.runtime);
  const fixedLabel = () => s.summary()?.location.mode ?? "需审批";
  const unavailable = () => s.readOnly() ? "只读会话无法切换权限模式" : "当前机器未提供此运行时的权限切换选项";
  const size = () => props.compact ? "h-7 px-3" : "h-8 px-3.5";

  return (
    <If
      when={picker()}
      else={
        <View testID="mode" accessible accessibilityLabel={`权限模式：${fixedLabel()}，${unavailable()}`} tooltip={unavailable()}
          class={`shrink-0 flex-row items-center justify-center gap-1.5 ${size()}`}>
          <Icon name="shield" size={15} color={fixedLabel() === "需审批" ? ink.warningFg : undefined} />
          <Text testID="mode-fixed" class="text-sm font-medium text-subtitle">{fixedLabel()}</Text>
        </View>
      }
    >
      {(view) => {
        const label = () => `${view().pending ? "待切换 " : ""}${MODE_LABEL[view().shown]}`;
        const content = () => (
          <>
            <View class="shrink-0"><Icon name={MODE_ICON[view().shown]} size={15} color={modeTint(view().shown)} /></View>
            <Text class="shrink-0 text-sm font-medium" classList={{ "text-subtitle": view().shown !== "full_access", "text-danger": view().shown === "full_access" }}>{label()}</Text>
          </>
        );
        return (
          <>
            <If
              when={view().canChange}
              else={<View testID="mode" accessibilityLabel={`权限模式：${label()}`} class={`shrink-0 flex-row items-center justify-center gap-1.5 rounded-full ${size()}`}>{content()}</View>}
            >
              <Menu placement="top" align="start" offset={6} open={menuOpen()} onOpenChange={({ open }) => menuOpen.set(open)}
                popupClass="min-w-[280px] max-w-[360px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
                trigger={
                  <View role="button" testID="mode" accessibilityLabel={`权限模式：${label()}`}
                    tooltip={view().waiting ? modeWaitingNotice(s.allDecidableApprovals().length) : undefined}
                    class={`shrink-0 flex-row items-center justify-center gap-1.5 rounded-full hover:bg-fill-weak active:bg-fill ${size()}`}
                    focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}>
                    {content()}
                    <View class="shrink-0"><Icon name="chevronDown" size={14} color={token("subtitle")} /></View>
                  </View>
                }>
                <Each of={view().options} key={(mode) => mode}>
                  {(mode) => (
                    <MenuItem testID={`mode-option:${mode()}`} role="menuitemradio" checked={view().shown === mode()} disabled={busy()}
                      accessibilityLabel={`${MODE_LABEL[mode()]}，${description(mode())}`}
                      onSelect={() => choose(mode())}
                      class="min-h-11 flex-row items-start gap-2 rounded-lg px-2 py-1.5 active:bg-fill-weak"
                      classList={{ "bg-fill-weak": view().shown === mode() }}>
                      <View class="mt-0.5 w-5 shrink-0 items-center"><Icon name={MODE_ICON[mode()]} size={16} color={mode() === "full_access" ? ink.danger : ink.subtitle} /></View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-sm font-medium text-title">{MODE_LABEL[mode()]}</Text>
                        <Text testID={`mode-desc:${mode()}`} class="text-xs leading-4 text-description">
                          {description(mode())}
                        </Text>
                      </View>
                      <View class="mt-0.5 w-5 shrink-0 items-center">
                        <If when={view().shown === mode()}><Icon name="check" size={16} color={ink.title} /></If>
                      </View>
                    </MenuItem>
                  )}
                </Each>
                <If when={view().waiting}>
                  <Text testID="mode-waiting" class="px-2 pb-1 pt-1.5 text-xs text-warning-fg">
                    {modeWaitingNotice(s.allDecidableApprovals().length)}
                  </Text>
                </If>
                <If when={!view().waiting && midTurnNote() && s.allDecidableApprovals().length > 0}>
                  <Text testID="mode-midturn-pending" class="px-2 pb-1 pt-1.5 text-xs text-description">
                    {modeMidTurnNotice(s.allDecidableApprovals().length)}
                  </Text>
                </If>
              </Menu>
            </If>
            <Dialog open={asking()} onOpenChange={({ open }) => { if (!open && !busy()) asking.set(false); }}
              accessibilityLabel="切换到完全放行" backdropClass="bg-overlay"
              style={{ width: Math.min(440, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 440) / 2), marginTop: Math.max(24, (windowSize().height - 220) / 2 + 16) }}
              class="max-w-full gap-4 rounded-2xl bg-surface p-6 shadow-lg">
              <Text class="text-base font-medium text-title">切换到完全放行</Text>
              <Text class="text-sm leading-6 text-body">{s.summary()?.location.runtime === "Codex" ? codexFullAccessWarning : "智能体会直接运行命令、修改文件，不再逐条询问。"}</Text>
              <If when={failed()}><Text testID="mode-confirm-error" class="text-sm text-danger">无法切换模式，当前模式未改变。</Text></If>
              <View class="flex-row justify-end gap-2">
                <Button testID="mode-full-cancel" label="取消" variant="tertiary" disabled={busy()} onPress={() => asking.set(false)} />
                <Button testID="mode-full-confirm" label="完全放行" variant="danger" disabled={busy()}
                  onPress={() => void apply("full_access").then((ok) => { if (ok) s.confirmFullAccess(); })} />
              </View>
            </Dialog>
          </>
        );
      }}
    </If>
  );
}
