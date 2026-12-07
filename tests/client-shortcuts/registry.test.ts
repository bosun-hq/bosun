// The shortcut registry (apps/client/src/data/shortcuts.ts): one definition per action, read by 设置 › 通用, ⌘K and the hints,
// and the rules every binding follows (no clash where two can be live, no repeat, nothing that submits or closes while an
// input method composes, no Shift-only chord). Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  allBindings, chordOf, CONTEXT_KEYS, contextsOverlap, detailsHoldsEscape, findClashes, firesNow, formatChord, normalizeChord,
  shiftOnly, shortcutAction, shortcutRows, SHORTCUTS, shortcutText, windowEscapeTarget, type Binding, type ShortcutAction,
  type ShortcutActionId,
} from "../../apps/client/src/data/shortcuts";
import { availableCommands, type PaletteState } from "../../apps/client/src/data/command-palette";

const PLATFORMS = ["macos", "ios", "linux", "windows", "android"];
const BOTH = [{ commandEnter: false }, { commandEnter: true }];

describe("one definition per action", () => {
  test("every action has one entry, a Chinese label and a chord", () => {
    const ids = SHORTCUTS.map((action) => action.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const action of SHORTCUTS) {
      expect(action.label).toMatch(/[一-鿿]/);
      for (const prefs of BOTH) expect(chordOf(action.id, prefs).length).toBeGreaterThan(0);
    }
  });

  test("设置 › 通用 keeps its row ids and lists the bound keys (macOS)", () => {
    const rows = Object.fromEntries(shortcutRows("macos", { commandEnter: false }).map((row) => [row.id, row.keys]));
    expect(rows).toMatchObject({
      send: "Enter", newline: "⇧ Enter", "alternate-send": "⌘ Enter", search: "⌘ K", "new-thread": "⌘ N", find: "⌘ F",
      "file-search": "⌘ ⇧ F", sidebar: "⌘ B", split: "⌘ \\", "close-split": "⌘ W", terminal: "⌘ J", model: "⌘ .",
      "project-picker": "⌘ P", settings: "⌘ ,", prompts: "⌥ ↑ / ⌥ ↓", "next-waiting": "⌘ ⇧ A",
    });
    // Keys bound in only one place but shown here too.
    expect(rows["settings-search"]).toBe("⌘ F");
    expect(rows.scratch).toBe("⌘ ⌥ N");
    // The batch row's key and Esc are described where they apply.
    expect(rows["approve-batch"]).toBeUndefined();
    expect(rows.dismiss).toBeUndefined();
  });

  test("the sending rows follow the send preference", () => {
    const rows = Object.fromEntries(shortcutRows("macos", { commandEnter: true }).map((row) => [row.id, row.keys]));
    expect(rows.send).toBe("⌘ Enter");
    expect(rows.newline).toBe("Enter");
    expect(rows["alternate-send"]).toBe("⌘ ⇧ Enter");
  });

  test("off Apple platforms the rows read Ctrl, Alt and Shift; iOS has no terminal row", () => {
    const rows = Object.fromEntries(shortcutRows("linux", { commandEnter: false }).map((row) => [row.id, row.keys]));
    expect(rows["new-thread"]).toBe("Ctrl N");
    expect(rows.prompts).toBe("Alt ↑ / Alt ↓");
    expect(rows["file-search"]).toBe("Ctrl Shift F");
    expect(rows.newline).toBe("Shift Enter");
    expect(shortcutRows("ios", { commandEnter: false }).some((row) => row.id === "terminal")).toBe(false);
  });

  test("⌘K's command rows show the registry's keys", () => {
    const state = (mod: string): PaletteState => ({
      query: "", includeArchived: false, threads: [], mod, sidebarOpen: true, threadOpen: true, splitOpen: false,
      terminalAvailable: true, terminalOpen: false, appearance: null, waiting: true, canArchiveCurrent: false,
    });
    const pairs: [string, ShortcutActionId][] = [
      ["new-thread", "new-thread"], ["settings", "settings"], ["toggle-sidebar", "sidebar"], ["toggle-split", "split"],
      ["toggle-terminal", "terminal"], ["next-waiting", "next-waiting"],
    ];
    for (const [mod, os] of [["⌘", "macos"], ["Ctrl", "linux"]] as const) {
      const shown = Object.fromEntries(availableCommands(state(mod)).map((command) => [command.id, command.shortcut]));
      for (const [command, action] of pairs) expect(shown[command]).toBe(shortcutText(action, os));
    }
  });
});

describe("display", () => {
  test("spaced: the command key first, then the others, as the settings rows show them", () => {
    expect(formatChord("mod+shift+f", "macos")).toBe("⌘ ⇧ F");
    expect(formatChord("mod+shift+enter", "macos")).toBe("⌘ ⇧ Enter");
    expect(formatChord("alt+up", "macos")).toBe("⌥ ↑");
    expect(formatChord("ctrl+alt+k", "macos")).toBe("⌃ ⌥ K");
    expect(formatChord("mod+shift+f", "linux")).toBe("Ctrl Shift F");
    expect(formatChord("alt+mod+n", "windows")).toBe("Ctrl Alt N");
    expect(formatChord("escape", "linux")).toBe("Esc");
  });

  test("compact: Apple's order and symbols run together, joined by + elsewhere", () => {
    expect(formatChord("mod+k", "macos", "compact")).toBe("⌘K");
    expect(formatChord("mod+shift+enter", "macos", "compact")).toBe("⇧⌘↵");
    expect(formatChord("alt+mod+n", "macos", "compact")).toBe("⌥⌘N");
    expect(formatChord("shift+enter", "ios", "compact")).toBe("⇧↵");
    expect(formatChord("mod+\\", "macos", "compact")).toBe("⌘\\");
    expect(formatChord("mod+shift+enter", "linux", "compact")).toBe("Ctrl+Shift+Enter");
    expect(formatChord("mod+k", "windows", "compact")).toBe("Ctrl+K");
  });

  test("the keymap's aliases and modifier order do not change a chord", () => {
    expect(normalizeChord("cmdorctrl+Shift+F", true)).toBe(normalizeChord("shift+mod+f", true));
    expect(normalizeChord("option+command+n", true)).toBe("cmd+alt+n");
    expect(normalizeChord("mod+k", false)).toBe("ctrl+k");
  });
});

describe("clashes", () => {
  test("no two bindings that can be live together share a chord, on any platform and with either send preference", () => {
    for (const os of PLATFORMS) expect(findClashes(os)).toEqual([]);
  });

  test("a new action on a key a popup or a card already uses where both can be live is found", () => {
    for (const os of ["macos", "linux"]) {
      const base = allBindings(os, { commandEnter: false });
      const add = (binding: Binding) => findClashes(os, [...base, binding]);
      // Return while no field has the focus answers a waiting question.
      expect(add({ owner: "test", chord: "enter", contexts: ["thread"], when: "notEditing" })).toContainEqual({ chord: "enter", a: "question", b: "test" });
      // ⌘N is the new-thread key everywhere in the window.
      expect(add({ owner: "test", chord: "mod+n", contexts: ["settings"], when: "always" }).map((c) => c.b)).toContain("test");
      // ⌘1 runs a script while the details show it, and picks a project on the new-thread page.
      expect(add({ owner: "test", chord: "mod+1", contexts: ["details"], when: "always" }).length).toBe(1);
      // On the new-thread page only: no thread is on screen there, so the details' ⌘1 is not live.
      expect(add({ owner: "test", chord: "mod+1", contexts: ["new-thread"], when: "always" }).map((c) => c.a)).toEqual(["project-picker"]);
    }
  });

  test("views that are never on screen together, keys that need a text field and keys that do not, and Esc layers do not clash", () => {
    expect(contextsOverlap("settings", "thread")).toBe(false);
    expect(contextsOverlap("window", "settings")).toBe(true);
    expect(contextsOverlap("launcher", "file-panel")).toBe(false);
    const a: Binding = { owner: "a", chord: "up", contexts: ["thread"], when: "notEditing" };
    expect(findClashes("macos", [a, { owner: "b", chord: "up", contexts: ["new-thread"], when: "always" }])).toEqual([]);
    expect(findClashes("macos", [a, { owner: "b", chord: "up", contexts: ["thread"], when: "inField" }])).toEqual([]);
    expect(findClashes("macos", [a, { owner: "b", chord: "up", contexts: ["thread"], when: "always" }])).toHaveLength(1);
    const esc = (owner: string): Binding => ({ owner, chord: "escape", contexts: ["thread"], when: "always", layered: true });
    expect(findClashes("macos", [esc("a"), esc("b")])).toEqual([]);
  });

  test("the batch row's ⇧⌘↵ takes the key only while the row has the focus", () => {
    const batch = shortcutAction("approve-batch");
    expect(batch.focus).toBe(true);
    expect(chordOf("approve-batch")).toBe(chordOf("alternate-send", { commandEnter: true }));
    // Two keys of focused controls would clash.
    const focused = (owner: string): Binding => ({ owner, chord: "mod+shift+enter", contexts: ["card-focus"], when: "notEditing", focus: true });
    expect(findClashes("macos", [focused("a"), focused("b")])).toHaveLength(1);
  });

  test("⌘↵ is one binding: the send key with ⌘↵ chosen and the other way of sending without it", () => {
    expect(chordOf("send", { commandEnter: true })).toBe("mod+enter");
    expect(chordOf("alternate-send", { commandEnter: false })).toBe("mod+enter");
    expect(chordOf("alternate-send", { commandEnter: true })).toBe("mod+shift+enter");
  });

  test("every context key's owner is named and its contexts are known", () => {
    for (const key of CONTEXT_KEYS) {
      expect(key.owner.length).toBeGreaterThan(0);
      for (const context of key.contexts) expect(() => contextsOverlap(context, "window")).not.toThrow();
    }
  });
});

describe("rules", () => {
  test("holding a key never repeats an action: sending, approving, new threads, toggles and the rest", () => {
    for (const action of SHORTCUTS as readonly ShortcutAction[]) {
      // Return in a multi-line field is the field's own key (a held Return breaks lines like any typed character).
      if (action.native === true) continue;
      expect({ id: action.id, repeat: action.repeat }).toEqual({ id: action.id, repeat: false });
    }
  });

  test("actions that send, answer or approve, and Esc, never fire while an input method is composing", () => {
    for (const id of ["send", "alternate-send", "approve-batch", "dismiss"] as const) {
      expect(firesNow(id, { composing: true })).toBe(false);
      expect(firesNow(id, { composing: false })).toBe(true);
    }
    for (const action of SHORTCUTS as readonly ShortcutAction[]) {
      if (action.submits) expect(firesNow(action.id, { composing: true })).toBe(false);
    }
    // Opening a panel or a search does not depend on it.
    expect(firesNow("search", { composing: true })).toBe(true);
  });

  test("no chord the keymap binds is Shift alone or Shift without ⌘/Ctrl (input methods switch language with Shift)", () => {
    for (const os of PLATFORMS) {
      for (const prefs of BOTH) {
        for (const binding of allBindings(os, prefs)) expect({ owner: binding.owner, chord: binding.chord, shiftOnly: shiftOnly(binding.chord) })
          .toEqual({ owner: binding.owner, chord: binding.chord, shiftOnly: false });
      }
    }
    expect(shiftOnly("shift")).toBe(true);
    expect(shiftOnly("shift+tab")).toBe(true);
    expect(shiftOnly("mod+shift+a")).toBe(false);
  });

  test("Esc at the window level closes one layer per press: ⌘K's overlay, then the find bar; the details card only after them", () => {
    expect(windowEscapeTarget({ search: true, find: true })).toBe("search");
    expect(windowEscapeTarget({ search: false, find: true })).toBe("find");
    expect(windowEscapeTarget({ search: false, find: false })).toBeNull();
    expect(detailsHoldsEscape({ search: true, find: false })).toBe(false);
    expect(detailsHoldsEscape({ search: false, find: true })).toBe(false);
    expect(detailsHoldsEscape({ search: false, find: false })).toBe(true);
  });

  test("the key to the next waiting item is free of the system's and of text editing's keys", () => {
    const chord = normalizeChord(chordOf("next-waiting"), true);
    // Kept by macOS or by text fields: ⌘H, ⌘M, ⌘Q, ⌘Tab, ⌘`, plain function keys, ⌘A (select all), ⌘Z (undo), and the rest.
    for (const taken of ["cmd+h", "cmd+m", "cmd+q", "cmd+tab", "cmd+`", "cmd+a", "cmd+shift+z", "cmd+c", "cmd+v", "cmd+x", "cmd+z"]) {
      expect(chord).not.toBe(taken);
    }
    expect(chord).not.toMatch(/^f\d+$/);
    expect(normalizeChord(chordOf("next-waiting"), false)).toBe("ctrl+shift+a");
    expect(shortcutAction("next-waiting").contexts).toEqual(["window"]);
  });
});

// Source rules: the bindings go through the registry, and ⌘W only closes the right pane.
const CLIENT = join(import.meta.dir, "../../apps/client");
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === "node_modules" || name === "testing" || name.startsWith(".") ? [] : sources(path);
  return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path] : [];
});
const files = [...sources(join(CLIENT, "src")), join(CLIENT, "Desktop.tsx")]
  .filter((path) => !path.includes("/src/ui/mobile/") && !path.includes("/src/data/"))
  .map((path) => ({ path: relative(CLIENT, path), text: readFileSync(path, "utf8") }));

describe("bindings", () => {
  test("no desktop view binds a registry chord directly: they bind through `bindShortcut`", () => {
    const registered = new Set<string>();
    for (const action of SHORTCUTS) for (const prefs of BOTH) registered.add(chordOf(action.id, prefs));
    // A popup's own Esc and a picker's ⌥⌘N (bound with its list keys, by the registry's chord) are the exceptions.
    registered.delete("escape");
    registered.delete("enter");
    const offenders: string[] = [];
    for (const { path, text } of files) {
      for (const match of text.matchAll(/keymap\.bind\(\s*(?:"([^"]+)"|\{([^}]*)\})/g)) {
        const chords = match[1] ? [match[1]] : [...(match[2] ?? "").matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]!);
        for (const chord of chords) if (registered.has(chord)) offenders.push(`${path}: ${chord}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Esc is bound directly only by popups and cards that close themselves; window layers bind the registry's", () => {
    const allowed = new Set(["src/ui/ComposerMenu.tsx", "src/ui/DispatchPicker.tsx", "src/ui/ModelPicker.tsx", "src/ui/ProjectPicker.tsx",
      "src/ui/cards/ApprovalCard.tsx"]);
    const direct = files.filter(({ text }) => /keymap\.bind\(\s*"escape"|\bescape\s*:/.test(text)).map(({ path }) => path);
    expect(direct.filter((path) => !allowed.has(path))).toEqual([]);
  });

  test("⌘W closes the right pane and nothing else", () => {
    const uses = files.flatMap(({ path, text }) => [...text.matchAll(/bindShortcut\("close-split",([^\n]*)/g)].map((m) => ({ path, rest: m[1]! })));
    expect(uses).toHaveLength(1);
    expect(uses[0]!.path).toBe("src/AppShell.tsx");
    expect(uses[0]!.rest).toContain("store.split.close()");
    expect(uses[0]!.rest).not.toMatch(/stop|archive|delete|remove/i);
    expect(shortcutAction("close-split").contexts).toEqual(["right-pane"]);
  });
});
