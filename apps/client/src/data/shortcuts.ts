// The app's keyboard shortcuts as data: one entry per action the window binds (its label, its default chord, where it applies,
// whether it fires while a text field has the focus and whether it repeats while the key is held). The bindings go through
// this list (ui/shortcuts.ts), and 设置 › 通用, the ⌘K command rows and the hints in labels and tooltips read it, so a key
// shown anywhere is the key that is bound. Keys that live and die with a popup (a menu's arrows, Enter, Tab and Esc, a
// question's digits) stay with their component; they are declared in `CONTEXT_KEYS` so a clash with them can be found.
//
// Chords use the keymap's syntax (`"mod+shift+f"`): `mod` is Command on Apple platforms and Control elsewhere. Pure
// TypeScript with no UI imports: the root `bun test` covers it (tests/client-shortcuts).

/** Where a key is live. `window` is anywhere in the main window; the others are parts of one of its three views. */
export type ShortcutContext =
  | "window"
  | "thread"
  | "new-thread"
  | "settings"
  | "right-pane"
  | "launcher"
  | "file-panel"
  | "details"
  | "question"
  | "card-focus"
  | "composer-menu"
  | "dispatch-menu"
  | "pr-panel"
  | "lightbox"
  | "palette"
  | "model-picker"
  | "project-picker"
  | "dialog"
  | "tasks"
  | "orchestration-map";

type View = "thread" | "new-thread" | "settings" | "tasks";

/** The views each context can be live in. Two contexts can be live together when they share a view, unless they are a
 * pair in `EXCLUSIVE` (both need the keyboard focus in different places, or one covers the other). */
const VIEWS: Record<ShortcutContext, readonly View[]> = {
  window: ["thread", "new-thread", "settings", "tasks"],
  thread: ["thread"],
  "new-thread": ["new-thread"],
  settings: ["settings"],
  "right-pane": ["thread"],
  launcher: ["thread"],
  "file-panel": ["thread"],
  details: ["thread"],
  question: ["thread"],
  "card-focus": ["thread"],
  "composer-menu": ["thread", "new-thread"],
  "dispatch-menu": ["thread"],
  "pr-panel": ["thread"],
  lightbox: ["thread"],
  palette: ["thread", "new-thread"],
  "model-picker": ["thread", "new-thread"],
  "project-picker": ["new-thread"],
  dialog: ["thread", "new-thread", "settings", "tasks"],
  // The 任务 view, and the 编排图 in it (its tiles take the arrows while one has the focus).
  tasks: ["tasks"],
  "orchestration-map": ["tasks"],
};

const EXCLUSIVE: readonly (readonly [ShortcutContext, ShortcutContext])[] = [
  // A focused card button and an open composer menu both need the keyboard focus.
  ["card-focus", "composer-menu"],
  // The composer shows one popup at a time: its mention or command menu, or the dispatch menu.
  ["composer-menu", "dispatch-menu"],
  // The launcher is the right pane's empty state: a panel it opens replaces it, and the pane shows one panel.
  ["launcher", "file-panel"],
  ["launcher", "pr-panel"],
  ["file-panel", "pr-panel"],
  // The model picker is a popover: opening another popup or the lightbox closes it, and the lightbox covers the composer.
  ["model-picker", "composer-menu"],
  ["model-picker", "dispatch-menu"],
  ["model-picker", "lightbox"],
  ["lightbox", "composer-menu"],
  ["lightbox", "dispatch-menu"],
];

/** Whether two contexts can be live at the same time. */
export function contextsOverlap(a: ShortcutContext, b: ShortcutContext): boolean {
  if (EXCLUSIVE.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) return false;
  return VIEWS[a].some((view) => VIEWS[b].includes(view));
}

/** When a binding fires while a text field has the keyboard focus (the keymap's `when`): `always`, `notEditing` (never in a
 * field), or `default` (in a field too, unless the field uses the keystroke itself). `inField` is a key of a popup that is
 * open only while its own text field has the focus (a composer menu, the ⌘K list): it is bound `always`, but never live
 * without a field focused. */
export type EditingRule = "always" | "notEditing" | "default" | "inField";

/** What the window binds for one action. `submits` marks an action that sends, answers or approves: it never fires while
 * an input method is composing, and it never repeats. */
export type ShortcutAction = {
  id: ShortcutActionId;
  label: string;
  /** The default chord; the sending keys follow the chat preference (`commandEnter`: ⌘↵ sends, Return breaks the line). */
  chord: string | ((prefs: ShortcutPrefs) => string);
  contexts: readonly ShortcutContext[];
  when: EditingRule;
  repeat: boolean;
  submits?: true;
  /** Handled by the text field itself (Return in a multi-line field), not bound by the keymap: always, or only with some
   * preferences (Return sends when the preference says so). */
  native?: true | ((prefs: ShortcutPrefs) => boolean);
  /** Bound only while one control has the keyboard focus (a batch row): like the keymap's `forFocus`, it takes the key from
   * the window's own bindings while it has the focus, so it clashes only with other keys of focused controls. */
  focus?: true;
  /** Several bindings take this key in layers (Esc): the newest open layer handles it. Two layered keys never clash. */
  layered?: true;
  /** Only where the platform has it (the bottom terminal is not on iOS; the alternate send is a desktop key). */
  platforms?: (os: string) => boolean;
};

export type ShortcutPrefs = { commandEnter: boolean };

const notIos = (os: string) => os !== "ios";

/** The registry, in the order 设置 › 通用 lists it. */
export const SHORTCUTS = [
  { id: "send", label: "发送消息", chord: (p: ShortcutPrefs) => p.commandEnter ? "mod+enter" : "enter", contexts: ["thread", "new-thread"], when: "always", repeat: false, submits: true, native: (p: ShortcutPrefs) => !p.commandEnter },
  { id: "newline", label: "换行", chord: (p: ShortcutPrefs) => p.commandEnter ? "enter" : "shift+enter", contexts: ["thread", "new-thread"], when: "always", repeat: true, native: true },
  { id: "alternate-send", label: "回复生成中对单条消息用另一种方式发送", chord: (p: ShortcutPrefs) => p.commandEnter ? "mod+shift+enter" : "mod+enter", contexts: ["thread"], when: "always", repeat: false, submits: true },
  { id: "search", label: "搜索线程、消息和命令", chord: "mod+k", contexts: ["window"], when: "always", repeat: false },
  { id: "new-thread", label: "新线程", chord: "mod+n", contexts: ["window"], when: "always", repeat: false },
  { id: "next-waiting", label: "下一个等你处理的事项", chord: "mod+shift+a", contexts: ["window"], when: "always", repeat: false },
  { id: "find", label: "在当前线程中查找", chord: "mod+f", contexts: ["thread"], when: "always", repeat: false },
  { id: "settings-search", label: "在设置中搜索", chord: "mod+f", contexts: ["settings"], when: "always", repeat: false },
  { id: "file-search", label: "在文件中搜索", chord: "mod+shift+f", contexts: ["file-panel"], when: "always", repeat: false },
  { id: "sidebar", label: "显示或隐藏侧边栏", chord: "mod+b", contexts: ["window"], when: "always", repeat: false },
  { id: "split", label: "显示或隐藏右侧分栏", chord: "mod+\\", contexts: ["thread"], when: "always", repeat: false },
  { id: "close-split", label: "关闭右侧分栏", chord: "mod+w", contexts: ["right-pane"], when: "always", repeat: false },
  { id: "terminal", label: "显示或隐藏终端", chord: "mod+j", contexts: ["thread"], when: "always", repeat: false, platforms: notIos },
  { id: "model", label: "切换模型", chord: "mod+.", contexts: ["thread", "new-thread"], when: "always", repeat: false },
  { id: "project-picker", label: "新线程页选择项目", chord: "mod+p", contexts: ["new-thread"], when: "always", repeat: false },
  { id: "scratch", label: "新线程页选择无项目", chord: "alt+mod+n", contexts: ["project-picker"], when: "always", repeat: false },
  { id: "settings", label: "打开设置", chord: "mod+,", contexts: ["window"], when: "always", repeat: false },
  { id: "prompt-previous", label: "上一条提示词", chord: "alt+up", contexts: ["thread"], when: "default", repeat: false },
  { id: "prompt-next", label: "下一条提示词", chord: "alt+down", contexts: ["thread"], when: "default", repeat: false },
  { id: "approve-batch", label: "确认批准有焦点的一组", chord: "mod+shift+enter", contexts: ["card-focus"], when: "notEditing", repeat: false, submits: true, focus: true },
  { id: "task-view", label: "任务视图：切换列表或编排图", chord: "mod+shift+m", contexts: ["tasks"], when: "always", repeat: false },
  { id: "dismiss", label: "关闭最上层的菜单、弹窗或搜索", chord: "escape", contexts: ["window"], when: "always", repeat: false, layered: true },
] as const satisfies readonly (Omit<ShortcutAction, "id"> & { id: string })[];

export type ShortcutActionId = (typeof SHORTCUTS)[number]["id"];

const byId = new Map<string, ShortcutAction>(SHORTCUTS.map((action) => [action.id, action as ShortcutAction]));

export function shortcutAction(id: ShortcutActionId): ShortcutAction {
  return byId.get(id)!;
}

/** The chord an action is bound to with these preferences. */
export function chordOf(id: ShortcutActionId, prefs: ShortcutPrefs = { commandEnter: false }): string {
  const { chord } = shortcutAction(id);
  return typeof chord === "function" ? chord(prefs) : chord;
}

/** Whether `os` has the action at all. */
export function availableOn(id: ShortcutActionId, os: string): boolean {
  return shortcutAction(id).platforms?.(os) ?? true;
}

// --- display ------------------------------------------------------------------------------------------------------------

export const isApple = (os: string) => os === "macos" || os === "ios";

const MODIFIERS = new Set(["mod", "cmd", "ctrl", "alt", "shift"]);
const ALIASES: Record<string, string> = {
  cmdorctrl: "mod", command: "cmd", meta: "cmd", super: "cmd", win: "cmd", control: "ctrl", option: "alt", opt: "alt",
};

/** A chord as its modifiers and its key, lower-case, with the keymap's aliases resolved. */
export function parseChord(chord: string): { mods: Set<string>; key: string } {
  // A chord ends with its key, which may itself be "+" written as `plus`: split on "+" and keep the last part as the key.
  const parts = chord.toLowerCase().split("+").filter(Boolean).map((part) => ALIASES[part] ?? part);
  const key = parts.pop() ?? "";
  return { mods: new Set(parts.filter((part) => MODIFIERS.has(part))), key };
}

/** The keyboard chord as the platform presses it: `mod` becomes Command on Apple platforms and Control elsewhere. */
export function normalizeChord(chord: string, apple: boolean): string {
  const { mods, key } = parseChord(chord);
  const out = new Set<string>();
  for (const mod of mods) out.add(mod === "mod" ? (apple ? "cmd" : "ctrl") : mod);
  return [...["cmd", "ctrl", "alt", "shift"].filter((mod) => out.has(mod)), key].join("+");
}

const APPLE_SYMBOL: Record<string, string> = { cmd: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" };
const OTHER_NAME: Record<string, string> = { cmd: "Win", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
const KEY_NAME: Record<string, string> = {
  enter: "Enter", escape: "Esc", tab: "Tab", space: "Space", backspace: "Backspace", delete: "Delete", insert: "Insert",
  up: "↑", down: "↓", left: "←", right: "→", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown", plus: "=", minus: "-",
};
const APPLE_COMPACT_KEY: Record<string, string> = { enter: "↵", escape: "⎋", tab: "⇥", backspace: "⌫", delete: "⌦" };

const keyName = (key: string) => KEY_NAME[key] ?? (/^f\d+$/.test(key) ? key.toUpperCase() : key.length === 1 ? key.toUpperCase() : key);

/**
 * A chord for display. `spaced` (settings rows, ⌘K): each part apart, the command key first, as "⌘ ⇧ F", "⌥ ↑", "Ctrl Shift F".
 * `compact` (hints inside labels and buttons): Apple's order and symbols run together, as "⇧⌘↵" and "⌥⌘N"; elsewhere joined
 * by "+", as "Ctrl+Shift+F".
 */
export function formatChord(chord: string, os: string, style: "spaced" | "compact" = "spaced"): string {
  const apple = isApple(os);
  const { mods, key } = parseChord(chord);
  const resolved = new Set([...mods].map((mod) => mod === "mod" ? (apple ? "cmd" : "ctrl") : mod));
  if (style === "compact" && apple) {
    const order = ["ctrl", "alt", "shift", "cmd"].filter((mod) => resolved.has(mod));
    return [...order.map((mod) => APPLE_SYMBOL[mod]), APPLE_COMPACT_KEY[key] ?? keyName(key)].join("");
  }
  const order = ["cmd", "ctrl", "alt", "shift"].filter((mod) => resolved.has(mod));
  const names = order.map((mod) => apple ? APPLE_SYMBOL[mod]! : OTHER_NAME[mod]!);
  return [...names, keyName(key)].join(style === "compact" ? "+" : " ");
}

/** An action's chord for display. */
export function shortcutText(id: ShortcutActionId, os: string, prefs?: ShortcutPrefs, style: "spaced" | "compact" = "spaced"): string {
  return formatChord(chordOf(id, prefs), os, style);
}

// --- 设置 › 通用 ----------------------------------------------------------------------------------------------------------

export type ShortcutRow = { id: string; label: string; keys: string };

/** The rows of 设置 › 通用 › 快捷键, in registry order. ⌥↑ and ⌥↓ share one row (`prompts`); actions that act on something
 * already focused (a batch row) or that every popup shares (Esc) are described where they apply, not here. */
export function shortcutRows(os: string, prefs: ShortcutPrefs): ShortcutRow[] {
  const rows: ShortcutRow[] = [];
  for (const action of SHORTCUTS as readonly ShortcutAction[]) {
    if (!availableOn(action.id, os) || action.id === "approve-batch" || action.id === "dismiss") continue;
    if (action.id === "prompt-next") continue;
    if (action.id === "prompt-previous") {
      rows.push({ id: "prompts", label: "上一条 / 下一条提示词", keys: `${shortcutText("prompt-previous", os)} / ${shortcutText("prompt-next", os)}` });
      continue;
    }
    rows.push({ id: action.id, label: action.label, keys: shortcutText(action.id, os, prefs) });
  }
  return rows;
}

// --- clashes --------------------------------------------------------------------------------------------------------------

/** A key that a component binds for as long as its popup or card is open. Declared here only so a clash with an action can be
 * found; the component keeps its own binding. A popup's own keys (↑↓, Return, Tab, Esc in a menu) are `layered`: the popup
 * opened last takes them, as the keymap runs the newest binding, so two popups never clash with each other, only with an
 * action or a key that is not a popup's. */
export type ContextKey = { owner: string; chord: string; contexts: readonly ShortcutContext[]; when: EditingRule; layered?: true; focus?: true };

const keys = (owner: string, chords: readonly string[], contexts: readonly ShortcutContext[], when: EditingRule, layered?: true, focus?: true): ContextKey[] =>
  chords.map((chord) => ({ owner, chord, contexts, when, ...(layered && { layered }), ...(focus && { focus }) }));
const digits = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);

export const CONTEXT_KEYS: readonly ContextKey[] = [
  ...keys("composer-menu", ["up", "down", "enter", "tab", "escape"], ["composer-menu"], "inField", true),
  ...keys("dispatch-menu", ["up", "down", "enter", "tab", "left", "right", "escape"], ["dispatch-menu"], "inField", true),
  ...keys("palette", ["up", "down"], ["palette"], "inField", true),
  ...keys("model-picker", ["left", "right", "escape"], ["model-picker"], "always", true),
  ...keys("model-picker", digits("alt+", 4), ["model-picker"], "always"),
  ...keys("project-picker", ["up", "down", "enter", "tab", "escape"], ["project-picker"], "always", true),
  ...keys("project-picker", digits("mod+", 9), ["project-picker"], "always"),
  ...keys("question", [...digits("", 9), "enter"], ["question"], "notEditing"),
  ...keys("approval-card", ["backspace"], ["card-focus"], "notEditing", undefined, true),
  ...keys("approval-card", ["escape"], ["card-focus"], "notEditing", true, true),
  ...keys("launcher", ["b", "t", "f", "d", "p", "l", "m", "s"], ["launcher"], "notEditing"),
  ...keys("details-scripts", digits("mod+", 4), ["details"], "default"),
  ...keys("pr-code", ["up", "down", "j", "k"], ["pr-panel"], "notEditing"),
  ...keys("lightbox", ["left", "right", "plus", "minus", "0"], ["lightbox"], "default"),
  ...keys("warning-copy", ["mod+c"], ["thread"], "notEditing"),
  ...keys("file-search", ["escape"], ["file-panel"], "always", true),
  ...keys("details", ["escape"], ["details"], "always", true),
  ...keys("dialog", ["escape"], ["dialog"], "always", true),
  ...keys("orchestration-map", ["up", "down", "left", "right"], ["orchestration-map"], "notEditing", undefined, true),
];

const editingWindows = (rule: EditingRule): readonly ("editing" | "idle")[] =>
  rule === "notEditing" ? ["idle"] : rule === "inField" ? ["editing"] : ["editing", "idle"];

export type Binding = { owner: string; chord: string; contexts: readonly ShortcutContext[]; when: EditingRule; layered?: boolean; focus?: boolean };

/** Every binding the window makes with these preferences: each action's chord the keymap binds (not a text field's own
 * keys), and every context key. */
export function allBindings(os: string, prefs: ShortcutPrefs): Binding[] {
  const out: Binding[] = [];
  for (const action of SHORTCUTS as readonly ShortcutAction[]) {
    if (!availableOn(action.id, os)) continue;
    const native = typeof action.native === "function" ? action.native(prefs) : !!action.native;
    if (native) continue;
    out.push({ owner: action.id, chord: chordOf(action.id, prefs), contexts: action.contexts, when: action.when,
      layered: !!action.layered, focus: !!action.focus });
  }
  for (const key of CONTEXT_KEYS) out.push({ ...key, layered: !!key.layered, focus: !!key.focus });
  return out;
}

export type Clash = { chord: string; a: string; b: string };

/** Pairs of bindings that can be live at the same time on `os` with the same chord, under either send preference: their
 * contexts overlap, they can both fire with (or without) a text field focused, and they are not both layers of the same
 * key. A key of a focused control takes its chord from the window's bindings while it has the focus, so it clashes only
 * with another focused control's key. */
export function findClashes(os: string, bindings?: readonly Binding[]): Clash[] {
  if (bindings) return clashesIn(os, bindings);
  const seen = new Set<string>();
  const out: Clash[] = [];
  for (const prefs of [{ commandEnter: false }, { commandEnter: true }]) {
    for (const clash of clashesIn(os, allBindings(os, prefs))) {
      const key = `${clash.chord}|${clash.a}|${clash.b}`;
      if (!seen.has(key)) out.push(clash);
      seen.add(key);
    }
  }
  return out;
}

function clashesIn(os: string, bindings: readonly Binding[]): Clash[] {
  const apple = isApple(os);
  const out: Clash[] = [];
  for (let i = 0; i < bindings.length; i++) {
    for (let j = i + 1; j < bindings.length; j++) {
      const a = bindings[i]!;
      const b = bindings[j]!;
      if (a.owner === b.owner) continue;
      if (normalizeChord(a.chord, apple) !== normalizeChord(b.chord, apple)) continue;
      if (!!a.layered && !!b.layered) continue;
      if (!!a.focus !== !!b.focus) continue;
      const live = a.contexts.some((x) => b.contexts.some((y) => contextsOverlap(x, y)));
      const editing = editingWindows(a.when).some((w) => editingWindows(b.when).includes(w));
      if (live && editing) out.push({ chord: normalizeChord(a.chord, apple), a: a.owner, b: b.owner });
    }
  }
  return out;
}

/** A chord a Chinese input method can take for itself: a bare Shift, or Shift with no Command/Control in front of a key. */
export function shiftOnly(chord: string): boolean {
  const { mods, key } = parseChord(chord);
  if (key === "shift") return true;
  return mods.has("shift") && !mods.has("mod") && !mods.has("cmd") && !mods.has("ctrl");
}

// --- rules the bindings follow ---------------------------------------------------------------------------------------------

/** Whether an action's binding may run now. An action that submits, approves or closes a layer waits while an input method
 * is composing: the Return or Esc that ends a composition belongs to the input method. */
export function firesNow(id: ShortcutActionId, state: { composing: boolean }): boolean {
  const action = shortcutAction(id);
  return !(state.composing && (action.submits || action.layered));
}

/** The window's own Esc layers: ⌘K's overlay and the find bar (never both at once), above the details card. */
export type WindowLayers = { search: boolean; find: boolean };

/** What one Esc at the window level closes: ⌘K's overlay, else the find bar, else nothing (the details card, a dialog or a
 * popup holds Esc then, bound by its own component). One layer per press. */
export function windowEscapeTarget(layers: WindowLayers): "search" | "find" | null {
  if (layers.search) return "search";
  if (layers.find) return "find";
  return null;
}

/** Whether the details card holds Esc: only while no window layer above it (⌘K, the find bar) is open. */
export const detailsHoldsEscape = (layers: WindowLayers): boolean => windowEscapeTarget(layers) === null;
