// Whether an input method is composing in any text field of the window. A field reports its composition here (in addition to
// whatever it does with it itself), so window-level keys that submit, approve or close something (ui/shortcuts.ts, the
// Esc layers) do nothing while a composition is open: the Return or Esc that ends a composition belongs to the input method.
import { cleanup, signal, untracked } from "nsh";

const composing = signal<ReadonlySet<object>>(new Set());

/** True while any registered field is composing. */
export const imeComposing = (): boolean => composing().size > 0;

/** For one text field: call the result with its `onCompositionChange` state, and with `false` on blur. The field's entry goes
 * with the component that made it. */
export function compositionTracker(): (active: boolean) => void {
  const owner = {};
  const set = (active: boolean) => {
    const now = untracked(composing);
    if (now.has(owner) === active) return;
    const next = new Set(now);
    if (active) next.add(owner);
    else next.delete(owner);
    composing.set(next);
  };
  cleanup(() => set(false));
  return set;
}
