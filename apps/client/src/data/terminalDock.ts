// The bottom terminal dock opens only when the person asks (the top-bar toggle, ⌘J, or the launcher's 终端).
// Being open is a state of the thread on screen right now and nothing else: leaving that thread, going to
// the new-thread page or any other screen, or losing the terminal entry closes it for good, so coming back
// never reopens it. Nothing is remembered per thread, and nothing is saved across launches.
import type { ThreadId } from "./types";

/** The thread the dock is open on, or null when it is closed. */
export type TerminalDockState = ThreadId | null;

export const terminalDockClosed: TerminalDockState = null;

/** Where the person is: the selected thread, whether the thread screen shows, whether it has a terminal entry. */
export type TerminalDockContext = { thread: ThreadId | null; threadScreen: boolean; entry: boolean };

/** Whether the dock is shown for this context. */
export const terminalDockOpen = (state: TerminalDockState, context: TerminalDockContext): boolean =>
  state !== null && state === context.thread && context.threadScreen && context.entry;

/** The state after the person opened or closed the dock; opening needs a thread on screen with a terminal entry. */
export function setTerminalDock(state: TerminalDockState, context: TerminalDockContext, open: boolean): TerminalDockState {
  if (!open) return state === null ? state : null;
  return context.thread && context.threadScreen && context.entry ? context.thread : state;
}

/** The state after the context changed: anything but the same thread on the thread screen closes the dock. */
export function reconcileTerminalDock(state: TerminalDockState, context: TerminalDockContext): TerminalDockState {
  return terminalDockOpen(state, context) ? state : terminalDockClosed;
}
