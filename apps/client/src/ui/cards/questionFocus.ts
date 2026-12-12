import { cleanup, signal } from "nsh";
import type { Store } from "../../store";

// A split pane has its own store and composer. Never hand focus to another thread's input.
const composers = new WeakMap<Store, () => void>();
export function registerQuestionFocus(store: Store, focus: () => void) {
  composers.set(store, focus);
  cleanup(() => { if (composers.get(store) === focus) composers.delete(store); });
}

export function returnQuestionFocus(store: Store) {
  composers.get(store)?.();
}

// A stand-alone transcript (review, history, or a card harness) has no dock.
// The dock publishes just the item it owns, leaving all other rows in place.
const docked = new WeakMap<Store, ReturnType<typeof signal<string | undefined>>>();
export function questionInDock(store: Store) {
  let current = docked.get(store);
  if (!current) docked.set(store, current = signal<string | undefined>(undefined));
  return current;
}
