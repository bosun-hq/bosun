// The bottom terminal dock opens only when the person asks, and is open only for the thread on screen.
import { describe, expect, test } from "bun:test";
import {
  reconcileTerminalDock, setTerminalDock, terminalDockClosed, terminalDockOpen, type TerminalDockContext,
} from "../../apps/client/src/data/terminalDock";

const on = (thread: string | null, over: Partial<TerminalDockContext> = {}): TerminalDockContext =>
  ({ thread, threadScreen: true, entry: true, ...over });

describe("terminal dock state", () => {
  test("the dock starts closed everywhere", () => {
    expect(terminalDockOpen(terminalDockClosed, on("t-pay"))).toBe(false);
    expect(terminalDockOpen(terminalDockClosed, on(null))).toBe(false);
  });

  test("opening is a state of the thread on screen and needs a terminal entry", () => {
    const open = setTerminalDock(terminalDockClosed, on("t-pay"), true);
    expect(terminalDockOpen(open, on("t-pay"))).toBe(true);
    expect(terminalDockOpen(open, on("t-berth"))).toBe(false);
    expect(setTerminalDock(terminalDockClosed, on(null), true)).toBe(terminalDockClosed);
    expect(setTerminalDock(terminalDockClosed, on("t-pay", { entry: false }), true)).toBe(terminalDockClosed);
    expect(setTerminalDock(terminalDockClosed, on("t-pay", { threadScreen: false }), true)).toBe(terminalDockClosed);
  });

  test("closing by the person stays closed", () => {
    const open = setTerminalDock(terminalDockClosed, on("t-pay"), true);
    const closed = setTerminalDock(open, on("t-pay"), false);
    expect(terminalDockOpen(closed, on("t-pay"))).toBe(false);
    expect(setTerminalDock(terminalDockClosed, on("t-pay"), false)).toBe(terminalDockClosed);
  });

  test("leaving the thread closes it for good: coming back never reopens it", () => {
    let state = setTerminalDock(terminalDockClosed, on("t-pay"), true);
    // Another thread, then back.
    state = reconcileTerminalDock(state, on("t-berth"));
    expect(state).toBe(terminalDockClosed);
    state = reconcileTerminalDock(state, on("t-pay"));
    expect(terminalDockOpen(state, on("t-pay"))).toBe(false);
  });

  test("the new-thread page, another screen, or no thread closes it for good", () => {
    for (const away of [on("t-pay", { threadScreen: false }), on(null), on(null, { threadScreen: false })]) {
      let state = setTerminalDock(terminalDockClosed, on("t-pay"), true);
      state = reconcileTerminalDock(state, away);
      state = reconcileTerminalDock(state, on("t-pay"));
      expect(terminalDockOpen(state, on("t-pay"))).toBe(false);
    }
  });

  test("losing the terminal entry (offline machine, reconnect) closes it, and its return does not reopen it", () => {
    let state = setTerminalDock(terminalDockClosed, on("t-pay"), true);
    state = reconcileTerminalDock(state, on("t-pay", { entry: false }));
    state = reconcileTerminalDock(state, on("t-pay"));
    expect(terminalDockOpen(state, on("t-pay"))).toBe(false);
  });

  test("a context that still matches keeps the state as it is", () => {
    const open = setTerminalDock(terminalDockClosed, on("t-pay"), true);
    expect(reconcileTerminalDock(open, on("t-pay"))).toBe(open);
  });
});
