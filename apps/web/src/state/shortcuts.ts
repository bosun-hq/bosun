/**
 * The keys the window binds, as data: the handlers, the settings page and the hints in labels all read this list, so a key
 * that is shown is the key that works. Keys of an open menu stay with the menu.
 *
 * `mod` is Command on Apple devices and Control elsewhere.
 */
export interface ShortcutPrefs { modEnter: boolean }

interface Shortcut {
  id: string;
  label: string;
  chord: string | ((prefs: ShortcutPrefs) => string);
}

export const SHORTCUTS = [
  { id: "send", label: "发送消息", chord: (p: ShortcutPrefs) => (p.modEnter ? "mod+enter" : "enter") },
  { id: "newline", label: "换行", chord: (p: ShortcutPrefs) => (p.modEnter ? "enter" : "shift+enter") },
  { id: "alternate-send", label: "回复生成中对单条消息用另一种方式发送", chord: (p: ShortcutPrefs) => (p.modEnter ? "mod+shift+enter" : "mod+enter") },
  { id: "voice", label: "语音输入，再按一次完成", chord: "mod+shift+e" },
  { id: "search", label: "搜索线程、消息和命令", chord: "mod+k" },
  { id: "new-thread", label: "新线程", chord: "mod+n" },
  { id: "next-waiting", label: "下一个等你处理的事项", chord: "mod+shift+a" },
  { id: "find", label: "在当前线程中查找", chord: "mod+f" },
  { id: "file-search", label: "在文件面板中按文件名搜索", chord: "mod+shift+f" },
  { id: "settings-search", label: "在设置中搜索", chord: "mod+f" },
  { id: "sidebar", label: "显示或隐藏侧边栏", chord: "mod+b" },
  { id: "split", label: "显示或隐藏右侧分栏", chord: "mod+\\" },
  { id: "close-split", label: "关闭右侧分栏", chord: "mod+w" },
  { id: "terminal", label: "显示或隐藏终端", chord: "mod+j" },
  { id: "model", label: "切换模型", chord: "mod+." },
  { id: "project-picker", label: "新线程页选择项目", chord: "mod+p" },
  { id: "scratch", label: "新线程页选择无项目", chord: "alt+mod+n" },
  { id: "settings", label: "打开设置", chord: "mod+," },
  { id: "task-view", label: "任务视图：切换列表或编排图", chord: "mod+shift+m" },
  { id: "prompt-previous", label: "上一条提示词", chord: "alt+up" },
  { id: "prompt-next", label: "下一条提示词", chord: "alt+down" },
] as const satisfies readonly Shortcut[];

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];

const DEFAULTS: ShortcutPrefs = { modEnter: false };
const byId = new Map<ShortcutId, Shortcut>(SHORTCUTS.map(entry => [entry.id, entry]));

const chordOf = (id: ShortcutId, prefs: ShortcutPrefs = DEFAULTS) => {
  const { chord } = byId.get(id)!;
  return typeof chord === "function" ? chord(prefs) : chord;
};

function parse(chord: string): { mods: Set<string>; key: string } {
  const mods = chord.split("+");
  const key = mods.pop()!;
  return { mods: new Set(mods), key };
}

export const isApple = (): boolean =>
  typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);

const PUNCTUATION_CODE: Record<string, string> = { ".": "Period", ",": "Comma", "\\": "Backslash" };
const EVENT_KEY: Record<string, string> = { up: "arrowup", down: "arrowdown" };

/** Whether this key press is the shortcut, with exactly its modifiers. */
export function isShortcut(event: KeyboardEvent, id: ShortcutId, prefs?: ShortcutPrefs): boolean {
  const { mods, key } = parse(chordOf(id, prefs));
  // On Apple keyboards Control moves the cursor in a text field, so it is not the command key.
  const mod = isApple() ? event.metaKey && !event.ctrlKey : event.metaKey || event.ctrlKey;
  if (mods.has("mod") ? !mod : event.metaKey || event.ctrlKey) return false;
  if (event.shiftKey !== mods.has("shift") || event.altKey !== mods.has("alt")) return false;
  // Option changes the letter that an Apple keyboard types.
  return event.key.toLowerCase() === (EVENT_KEY[key] ?? key)
    || (event.altKey && event.code === `Key${key.toUpperCase()}`)
    // A Chinese input method types 。， and 、 with these keys.
    || (/[^\x00-\x7f]/.test(event.key) && event.code === PUNCTUATION_CODE[key]);
}

const APPLE: Record<string, string> = { mod: "⌘", alt: "⌥", shift: "⇧" };
const OTHER: Record<string, string> = { mod: "Ctrl", alt: "Alt", shift: "Shift" };
const KEY_NAME: Record<string, string> = { enter: "Enter", up: "↑", down: "↓" };

/** The keys apart, as a settings row shows them: "⌘ ⇧ A", "Ctrl Shift A". */
export function shortcutKeys(id: ShortcutId, prefs?: ShortcutPrefs, apple = isApple()): string {
  const { mods, key } = parse(chordOf(id, prefs));
  const names = apple ? APPLE : OTHER;
  return [...["mod", "alt", "shift"].filter(mod => mods.has(mod)).map(mod => names[mod]!), KEY_NAME[key] ?? key.toUpperCase()].join(" ");
}

/** The keys together, as a hint in a label: "⇧⌘A", "Ctrl+Shift+A". */
export function shortcutHint(id: ShortcutId, prefs?: ShortcutPrefs, apple = isApple()): string {
  const { mods, key } = parse(chordOf(id, prefs));
  if (!apple) return shortcutKeys(id, prefs, false).replaceAll(" ", "+");
  return [...["alt", "shift", "mod"].filter(mod => mods.has(mod)).map(mod => APPLE[mod]!), key === "enter" ? "↵" : KEY_NAME[key] ?? key.toUpperCase()].join("");
}

/** The rows of the settings page. The two keys that step through prompts share one. */
export function shortcutRows(prefs: ShortcutPrefs, apple = isApple()): { id: string; label: string; keys: string }[] {
  return SHORTCUTS.flatMap(({ id, label }) => {
    if (id === "prompt-next") return [];
    if (id === "prompt-previous") {
      return [{ id: "prompts", label: "上一条 / 下一条提示词", keys: `${shortcutKeys(id, prefs, apple)} / ${shortcutKeys("prompt-next", prefs, apple)}` }];
    }
    return [{ id, label, keys: shortcutKeys(id, prefs, apple) }];
  });
}
