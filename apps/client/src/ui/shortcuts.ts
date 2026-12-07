// Binding and showing the app's shortcuts from the registry (data/shortcuts.ts): the chord, whether it fires in a text field
// and whether it repeats come from there, never from the caller, so the key a label or a settings row shows is the key bound.
import { keymap, platform, untracked } from "nsh";
import { chordOf, firesNow, shortcutAction, shortcutText, type EditingRule, type ShortcutActionId, type ShortcutPrefs } from "../data/shortcuts";
import { imeComposing } from "./ime";

/** Binds an action of the registry. An action that submits, approves or closes a layer does nothing while an input method
 * is composing. `when` overrides the registry's rule for a binding whose field rule depends on state (⌥↑ while the composer
 * is empty). Returns the function that removes the binding; a binding made while a component renders goes with it. */
export function bindShortcut(id: ShortcutActionId, handler: () => void,
  options: { prefs?: ShortcutPrefs; when?: Exclude<EditingRule, "inField"> } = {}): () => void {
  const action = shortcutAction(id);
  const rule = options.when ?? action.when;
  const run = () => { if (firesNow(id, { composing: untracked(imeComposing) })) handler(); };
  const when = rule === "inField" ? "always" : rule === "default" ? undefined : rule;
  return keymap.bind(chordOf(id, options.prefs), run, { repeat: action.repeat, ...(when && { when }) });
}

/** The action's chord as a hint in a label or tooltip ("⌘K", "⇧⌘↵", "Ctrl+Shift+F"). */
export const shortcutHint = (id: ShortcutActionId, prefs?: ShortcutPrefs): string => shortcutText(id, platform.os, prefs, "compact");

/** The action's chord as a settings row or a ⌘K row shows it ("⌘ ⇧ F", "Ctrl Shift F"). */
export const shortcutKeys = (id: ShortcutActionId, prefs?: ShortcutPrefs): string => shortcutText(id, platform.os, prefs, "spaced");
