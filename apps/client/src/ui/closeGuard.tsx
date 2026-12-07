import { effect, signal, Text, View } from "nsh";
import { Button } from "./kit";
import { guardStep, type CloseVia, type GuardState } from "./closePolicy";
import { bindShortcut } from "./shortcuts";

/**
 * The close path every modal dialog with something to lose goes through (#302). The dialog spreads `guardedDialog` (or
 * `guardedSheet`) from `closePolicy`: a press on the dimmed page does nothing, and the platform's own Escape is off. Escape (the
 * keymap binding made here) and the dialog's close or Cancel button both call `request`. With something typed, `request` shows
 * the question first and the dialog closes only on `discard`. Call it while the dialog renders: the binding goes with the dialog.
 *
 * Escape ordering: `keymap.bind` runs "the newest binding that may fire" (nsh `Keymap` docs), and a dialog binds when it opens, so
 * its binding is newer than the window's (Desktop.tsx, AppShell's settings page, ThreadView's details), which were bound earlier.
 * It is the registry's Esc (ui/shortcuts.ts), so it does nothing while an input method is composing.
 */
export function closeGuard(options: {
  /** Whether closing now would lose typed input or a flow in progress; absent means nothing to lose. */
  dirty?: () => boolean;
  /** A request in flight: Escape waits for it and 放弃 is disabled. */
  busy?: () => boolean;
  /** Whether the dialog is on screen; Escape is bound only while it is (a gate that outlives its dialog must not hold the key). */
  active?: () => boolean;
  /** Read to reset the question: whenever a value read here changes (a new step, the dialog reopening) the dialog shows its content again. */
  resetOn?: () => unknown;
  /** Closes the dialog; `false` says it did not (a request is in flight, the account just opened). */
  close: () => void | boolean;
}) {
  const state = signal<GuardState>("editing");
  const request = (via: CloseVia) => {
    const next = guardStep(state(), via, { dirty: options.dirty?.() ?? false, busy: options.busy?.() ?? false });
    state.set(next.state);
    if (next.close) options.close();
  };
  effect(() => {
    if (options.active && !options.active()) return undefined;
    return bindShortcut("dismiss", () => request("escape"));
  });
  // A question must not outlive the step it was asked on: the first run is the initial state, later runs are changes.
  effect(() => {
    options.resetOn?.();
    state.set("editing");
  });
  return {
    confirming: () => state() === "confirming",
    busy: () => options.busy?.() ?? false,
    request,
    /** "继续": back to the content, nothing lost. */
    keep: () => state.set("editing"),
    /** "放弃": the one way typed input is dropped, and the person chose it. If the dialog could not close, the question goes away. */
    discard: () => {
      options.close();
      state.set("editing");
    },
  };
}

export type CloseGuard = ReturnType<typeof closeGuard>;

/** The question that replaces a dialog's content: short, with the safe answer first. 放弃 is disabled while a request is in flight. */
export function DiscardConfirm(props: { guard: CloseGuard; title?: string; keepLabel?: string }) {
  return (
    <View testID="discard-confirm" class="gap-4">
      <Text class="text-[17px] font-semibold leading-6 text-title">{props.title ?? "放弃输入?"}</Text>
      <View class="flex-row justify-end gap-2">
        <Button testID="discard-keep" label={props.keepLabel ?? "继续填写"} onPress={props.guard.keep} />
        <Button testID="discard-discard" label="放弃" variant="danger" disabled={props.guard.busy()} onPress={props.guard.discard} />
      </View>
    </View>
  );
}
