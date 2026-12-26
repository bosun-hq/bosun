import React from "react";
import type { ThemePreference } from "@bosun/client-core";
import { Toggle } from "../components/kit.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { shortcutHint, shortcutKeys, shortcutRows } from "../state/shortcuts.ts";
import { Row, Section } from "./parts.tsx";

const THEMES: readonly { id: ThemePreference; label: string; halves: readonly ("light" | "dark")[] }[] = [
  { id: "light", label: "浅色", halves: ["light"] },
  { id: "dark", label: "深色", halves: ["dark"] },
  { id: "system", label: "跟随系统", halves: ["light", "dark"] },
];

function ThemeCards({ value, onChange }: { value: ThemePreference; onChange: (next: ThemePreference) => void }) {
  return (
    <div role="radiogroup" aria-label="配色" data-testid="appearance-mode" className="bosun-theme-cards">
      {THEMES.map(({ id, label, halves }) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} data-testid={`appearance-mode:${id}`}
          className={`bosun-theme-card${value === id ? " bosun-theme-card--active" : ""}`} onClick={() => onChange(id)}>
          <span className={`bosun-theme-card__preview${value === id ? " bosun-theme-card__preview--active" : ""}`}>
            {halves.map(half => <span key={half} className="set-theme-half" data-theme={half}><i /><i /><i /></span>)}
          </span>
          <span className="bosun-theme-card__label">{label}</span>
        </button>
      ))}
    </div>
  );
}

/** 通用与外观: the colours, how a message is sent, and every key the window answers to. */
export function GeneralPage() {
  const { theme, setTheme, sendKey, setSendKey, chat, setChat } = usePreferences();
  const keys = { modEnter: sendKey === "mod_enter" };
  const rows = shortcutRows(keys);
  return (
    <div data-testid="settings-general-page" className="bosun-settings-body">
      <Section title="主题"><ThemeCards value={theme} onChange={setTheme} /></Section>
      <Section title="通用">
        <Row label="发送快捷键" detail={`${shortcutHint("send", keys)} 发送，${shortcutHint("newline", keys)} 换行`}>
          <DesktopSegGroup label="发送快捷键" testId="chat-setting:sendShortcut" value={sendKey} onChange={setSendKey}
            options={[{ id: "enter", label: "Enter 发送" }, { id: "mod_enter", label: `${shortcutKeys("send", { modEnter: true })} 发送` }]} />
        </Row>
        <Row label="把状态放进窗口标题" detail="例如「Bosun · 等你处理 · 2」，切换应用时先读到。Dock、共享屏幕也会显示。" last>
          <Toggle testId="chat-setting:windowTitle" label="把状态放进窗口标题" checked={chat.statusInTitle}
            onChange={statusInTitle => setChat({ statusInTitle })} />
        </Row>
      </Section>
      <Section title="快捷键">
        {rows.map((row, index) => (
          <Row key={row.id} label={row.label} last={index === rows.length - 1}>
            <kbd className="set-keys" data-testid={`shortcut:${row.id}`}>{row.keys}</kbd>
          </Row>
        ))}
      </Section>
    </div>
  );
}
