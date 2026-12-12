import { platform, signal, Text, View } from "nsh";
import { shortcutRows, type ShortcutRow } from "../../data/shortcuts";
import type { Store } from "../../store";
import type { WindowTitlePreference } from "../../windowTitle";
import { shortcutHint, shortcutKeys } from "../shortcuts";
import { Section, Segments, SettingRow, Toggle } from "./parts";

/** Read the platform at render time so the keys match the window the page is shown in. The rows come from the shortcut
 * registry (data/shortcuts.ts), the keys the window binds. The sending rows follow the chat preference (`commandEnter`: ⌘↵
 * sends and Return breaks the line), which only desktops have. */
export function shortcuts(commandEnter = false): ShortcutRow[] {
  return shortcutRows(platform.os, { commandEnter });
}

export function GeneralPage(props: { store: Store; windowTitle?: WindowTitlePreference }) {
  const { state, actions } = props.store.preferences;
  const device = () => state().value.device;
  const deviceDisabled = () => !actions || !state().ready.device || state().busy.device;
  const sending = () => ({ commandEnter: device().sendShortcut === "command_enter" });
  const list = () => shortcuts(platform.desktop && sending().commandEnter);
  const titleError = signal(false);
  return <View testID="settings-general-page" class="gap-8">
    <If when={state().error || titleError()}>
      <Text testID="general-settings-error" class="text-sm text-danger">无法读取或保存部分设置。请重试。</Text>
    </If>
    <Section title="通用">
      <If when={platform.desktop}>
        <SettingRow label="发送快捷键" last={!props.windowTitle} detail={`${shortcutHint("send", sending())} 发送，${shortcutHint("newline", sending())} 换行`}>
          <Segments id="chat-setting:sendShortcut" label="发送快捷键" value={device().sendShortcut} disabled={deviceDisabled()}
            options={[{ value: "enter", label: "Enter 发送" }, { value: "command_enter", label: `${shortcutKeys("send", { commandEnter: true })} 发送` }]}
            onChange={sendShortcut => void actions?.setDevice({ sendShortcut })} />
        </SettingRow>
      </If>
      <If when={props.windowTitle}>
        <SettingRow label="把状态放进窗口标题" detail="例如「等你批准 · 支付回调偶发 500」，切换应用时先读到。Dock、共享屏幕也会显示。" last>
          <Toggle id="chat-setting:windowTitle" label="把状态放进窗口标题" value={props.windowTitle?.mode() === "status"}
            disabled={!props.windowTitle || props.windowTitle.mode() === null}
            onChange={value => { titleError.set(false); void props.windowTitle?.set(value ? "status" : "thread").catch(() => titleError.set(true)); }} />
        </SettingRow>
      </If>
    </Section>
    <Section title="快捷键">
      <Each of={list()}>{(item, index) => <SettingRow label={item().label} last={index() === list().length - 1}>
        <Text testID={`shortcut:${item().id}`} class="font-mono text-[13px] text-subtitle">{item().keys}</Text>
      </SettingRow>}</Each>
    </Section>
  </View>;
}
