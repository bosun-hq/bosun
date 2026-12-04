// A held key's auto-repeat must not press the control that focus landed on: only a fresh key press activates one. The
// card reports its key transitions here; a control press that follows an auto-repeat of a held key is ignored until the
// key comes up. The guard lets go by itself: a missed key-up (the window lost the focus) or a quiet moment (auto-repeats
// come every few tens of milliseconds) ends it, so a click is never ignored for long. (The keymap bindings of the card,
// ⏎ S A ⌫ Esc, already fire once per press: `repeat` stays false.)
const QUIET_MS = 400;

import { monotonic } from "./clock";

export function heldKeyGuard(now: () => number = monotonic) {
  let lastRepeat = -Infinity;
  return {
    /** A key went down on the card or a control in it (`KeyEvent.repeat`). */
    down(event: { repeat: boolean }) { lastRepeat = event.repeat ? now() : -Infinity; },
    /** The key came up, or the focus left: the next press is a fresh one. */
    up() { lastRepeat = -Infinity; },
    /** A control was pressed: false while it is the held key's auto-repeat. */
    allows() { return now() - lastRepeat > QUIET_MS; },
  };
}
