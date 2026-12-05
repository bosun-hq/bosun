// 通用: the keyboard shortcuts this client binds. Rows follow the board pattern (label left, value right).
// There are no other device-wide preferences with a working operation on this client, so nothing else is drawn
// (keep-awake is not bound to the power module yet; the default editor can only be chosen in the editor menu).
import { platform, Text, View } from "nsh";
import { Section, SettingRow } from "./parts";

/** Read the platform at render time so the keys match the window the page is shown in. */
export function shortcuts(): { id: string; label: string; keys: string }[] {
  const apple = platform.os === "macos" || platform.os === "ios";
  const mod = apple ? "⌘" : "Ctrl";
  const alt = apple ? "⌥" : "Alt";
  const shift = apple ? "⇧" : "Shift";
  return [
    { id: "search", label: "搜索线程、消息和命令", keys: `${mod} K` },
    { id: "new-thread", label: "新线程", keys: `${mod} N` },
    { id: "find", label: "在当前线程中查找", keys: `${mod} F` },
    { id: "file-search", label: "在文件中搜索", keys: `${mod} ${shift} F` },
    { id: "sidebar", label: "显示或隐藏侧边栏", keys: `${mod} B` },
    { id: "split", label: "显示或隐藏右侧分栏", keys: `${mod} \\` },
    { id: "model", label: "切换模型", keys: `${mod} .` },
    { id: "settings", label: "打开设置", keys: `${mod} ,` },
    { id: "alternate-send", label: "回复生成中对单条消息用另一种方式发送", keys: `${mod} Enter` },
    { id: "prompts", label: "上一条 / 下一条提示词", keys: `${alt} ↑ / ${alt} ↓` },
  ];
}

export function GeneralPage() {
  const list = shortcuts();
  return <View testID="settings-general-page" class="gap-7">
    <Section title="快捷键">
      <Each of={list}>{(item, index) => <SettingRow label={item().label} last={index() === list.length - 1}>
        <Text testID={`shortcut:${item().id}`} class="font-mono text-[13px] text-subtitle">{item().keys}</Text>
      </SettingRow>}</Each>
    </Section>
  </View>;
}
