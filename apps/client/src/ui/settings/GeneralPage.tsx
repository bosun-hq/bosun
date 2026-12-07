// 通用: the keyboard shortcuts this client binds, read from the shortcut registry. Rows follow the board pattern (label left, value right).
// There are no other device-wide preferences with a working operation on this client, so nothing else is drawn
// (keep-awake is not bound to the power module yet; the default editor can only be chosen in the editor menu).
import { platform, Text, View } from "nsh";
import { shortcutRows, type ShortcutRow } from "../../data/shortcuts";
import type { Store } from "../../store";
import { Section, SettingRow } from "./parts";

/** Read the platform at render time so the keys match the window the page is shown in. The rows come from the shortcut
 * registry (data/shortcuts.ts), the keys the window binds. The sending rows follow the chat preference (`commandEnter`: ⌘↵
 * sends and Return breaks the line), which only desktops have. */
export function shortcuts(commandEnter = false): ShortcutRow[] {
  return shortcutRows(platform.os, { commandEnter });
}

export function GeneralPage(props: { store: Store }) {
  const list = () => shortcuts(platform.desktop && props.store.preferences.state().value.device.sendShortcut === "command_enter");
  return <View testID="settings-general-page" class="gap-7">
    <Section title="快捷键">
      <Each of={list()}>{(item, index) => <SettingRow label={item().label} last={index() === list().length - 1}>
        <Text testID={`shortcut:${item().id}`} class="font-mono text-[13px] text-subtitle">{item().keys}</Text>
      </SettingRow>}</Each>
    </Section>
  </View>;
}
