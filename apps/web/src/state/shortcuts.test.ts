import { expect, it } from "vitest";
import { isShortcut, shortcutHint, shortcutRows } from "./shortcuts.ts";

const press = (key: string, more: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, ...more });

it("answers a key only with exactly its modifiers", () => {
  expect(isShortcut(press("n", { ctrlKey: true }), "new-thread")).toBe(true);
  expect(isShortcut(press("n"), "new-thread")).toBe(false);
  expect(isShortcut(press("n", { ctrlKey: true, altKey: true }), "new-thread")).toBe(false);
  // Option types another letter on an Apple keyboard.
  expect(isShortcut(press("˜", { code: "KeyN", metaKey: true, altKey: true }), "scratch")).toBe(true);
  expect(isShortcut(press("ArrowUp", { altKey: true }), "prompt-previous")).toBe(true);
});

it("shows the keys as the platform writes them", () => {
  expect(shortcutHint("next-waiting", undefined, true)).toBe("⇧⌘A");
  expect(shortcutHint("next-waiting", undefined, false)).toBe("Ctrl+Shift+A");
  const rows = shortcutRows({ modEnter: true }, true);
  expect(rows.find(row => row.id === "send")!.keys).toBe("⌘ Enter");
  expect(rows.find(row => row.id === "prompts")!.keys).toBe("⌥ ↑ / ⌥ ↓");
});
