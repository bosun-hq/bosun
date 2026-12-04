// How a modal dialog or sheet that holds something the person typed (or a flow in progress) may be closed (#302).
// A press on the dimmed page behind it never closes it: a stray click must not cost anyone their input. Escape and the
// dialog's own close button are the same request: with something to lose they ask first, and nothing is discarded
// silently. The module has no UI imports, so a root `bun test` covers every dismissal path. What each dialog holds is in
// `enrollment/dirty.ts`.

/** How the person asked: a press on the scrim, the Escape key (or the Android back button), the dialog's own close or Cancel button. */
export type CloseVia = "overlay" | "escape" | "button";

/** `ignore`: nothing happens. `confirm`: ask "放弃输入?" first. `close`: nothing to lose, close now. */
export type CloseAction = "ignore" | "confirm" | "close";

/** `busy` is a request in flight: Escape waits for it, but a Cancel button stays live (it is how an in-flight wait is cancelled). */
export function closePolicy(input: { dirty: boolean; via: CloseVia; busy?: boolean }): CloseAction {
  if (input.via === "overlay") return "ignore";
  if (input.busy && input.via === "escape") return "ignore";
  return input.dirty ? "confirm" : "close";
}

/** The dialog either shows its content (`editing`) or the question whether to discard it (`confirming`). */
export type GuardState = "editing" | "confirming";

/** One request while the dialog is in `state`: the state afterwards and whether the dialog closes now. */
export function guardStep(
  state: GuardState, via: CloseVia, context: { dirty: boolean; busy?: boolean },
): { state: GuardState; close: boolean } {
  if (state === "confirming") {
    // Escape answers the question like "continue"; the scrim and the close button leave it open.
    return { state: via === "escape" ? "editing" : "confirming", close: false };
  }
  const action = closePolicy({ dirty: context.dirty, via, busy: context.busy ?? false });
  if (action === "confirm") return { state: "confirming", close: false };
  return { state: "editing", close: action === "close" };
}

/**
 * The props every guarded `Dialog` takes (spread them): the platform's own Escape and scrim close are off, so the only ways out
 * are `closeGuard`'s request (Escape through the keymap, the close and Cancel buttons). A source test (`tests/client-dialog-dismiss`)
 * requires every guarded dialog to spread these, so a scrim press cannot be re-enabled by one dialog.
 */
export const guardedDialog = { closeOnEscape: false, closeOnBackdropPress: false } as const;

/** The same for a `Sheet`: a swipe down is off too. Android's back button is the platform's Escape, so it is ignored while guarded. */
export const guardedSheet = { ...guardedDialog, closeOnSwipe: false } as const;
