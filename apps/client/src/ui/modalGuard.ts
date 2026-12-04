// A dialog that holds something the person cannot get back (a new recovery code that was not saved yet) holds the window: the global
// shortcuts and navigations that would close or remount Settings (⌘, and the like) do nothing while it is open. The dialog's own
// close path (`closeGuard`) is the only way out. No UI imports, so a root `bun test` covers it. A remount the client cannot stop
// (a remote sign-out, a relay change) is not prevented here; what such a dialog holds must therefore be safe to lose (the new code
// only replaces the old one once it is confirmed).

let holds = 0;

/** Starts holding the window; call the returned function once to release (more calls do nothing). */
export function holdModal(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
  };
}

/** Whether a dialog is holding the window. */
export const modalHeld = (): boolean => holds > 0;
