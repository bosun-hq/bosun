// The dismissal rules of the enrollment, account and settings dialogs (#302): a press on the scrim never closes, Escape and the
// close button ask first when there is something to lose. apps/client is ignored by `bun test` (bunfig.toml), so the pure policy
// is covered here, where CI collects it.
import { describe, expect, test } from "bun:test";
import {
  machineCodeDirty, recoveryTestDirty, relayDirty, renameDirty, signInDirty, sponsorPanelDirty, type SignInDrafts,
} from "../../apps/client/src/enrollment/dirty";
import { approvalSheetDirty } from "../../apps/client/src/ui/mobile/account/model";
import {
  closePolicy, guardedDialog, guardedSheet, guardStep, type CloseVia, type GuardState,
} from "../../apps/client/src/ui/closePolicy";

const empty: SignInDrafts = { kind: "email", email: "", otp: "", recovery: "", third: "", sixth: "" };

describe("guarded dialog props", () => {
  test("a guarded dialog has neither a scrim close nor the platform's Escape", () => {
    expect(guardedDialog.closeOnBackdropPress).toBe(false);
    expect(guardedDialog.closeOnEscape).toBe(false);
  });

  test("a guarded sheet also has no swipe close", () => {
    expect(guardedSheet).toEqual({ closeOnEscape: false, closeOnBackdropPress: false, closeOnSwipe: false });
  });
});

describe("closePolicy", () => {
  test("the scrim is ignored whatever the dialog holds", () => {
    for (const dirty of [true, false]) for (const busy of [true, false]) {
      expect(closePolicy({ dirty, via: "overlay", busy })).toBe("ignore");
    }
  });

  test("Escape and the close button close a clean dialog and ask first when there is input", () => {
    for (const via of ["escape", "button"] as const) {
      expect(closePolicy({ dirty: false, via })).toBe("close");
      expect(closePolicy({ dirty: true, via })).toBe("confirm");
    }
  });

  test("Escape waits for a request in flight, the Cancel button does not", () => {
    expect(closePolicy({ dirty: true, via: "escape", busy: true })).toBe("ignore");
    expect(closePolicy({ dirty: false, via: "escape", busy: true })).toBe("ignore");
    expect(closePolicy({ dirty: false, via: "button", busy: true })).toBe("close");
    expect(closePolicy({ dirty: true, via: "button", busy: true })).toBe("confirm");
  });

  test("nothing is ever discarded without a question when dirty", () => {
    for (const via of ["overlay", "escape", "button"] as CloseVia[]) {
      expect(closePolicy({ dirty: true, via })).not.toBe("close");
    }
  });
});

describe("guardStep", () => {
  test("a dirty dialog goes to the question, which a second Escape answers with continue", () => {
    let step = guardStep("editing", "escape", { dirty: true });
    expect(step).toEqual({ state: "confirming", close: false });
    step = guardStep(step.state, "escape", { dirty: true });
    expect(step).toEqual({ state: "editing", close: false });
  });

  test("the scrim does nothing in either state", () => {
    for (const state of ["editing", "confirming"] as GuardState[]) {
      expect(guardStep(state, "overlay", { dirty: true })).toEqual({ state, close: false });
      expect(guardStep(state, "overlay", { dirty: false })).toEqual({ state, close: false });
    }
  });

  test("the close button asks once and does not close from the question", () => {
    expect(guardStep("editing", "button", { dirty: true })).toEqual({ state: "confirming", close: false });
    expect(guardStep("confirming", "button", { dirty: true })).toEqual({ state: "confirming", close: false });
  });

  test("a clean dialog closes on Escape and on the button, never on the scrim", () => {
    expect(guardStep("editing", "escape", { dirty: false })).toEqual({ state: "editing", close: true });
    expect(guardStep("editing", "button", { dirty: false })).toEqual({ state: "editing", close: true });
    expect(guardStep("editing", "overlay", { dirty: false })).toEqual({ state: "editing", close: false });
  });

  test("a busy dialog ignores Escape and does not ask", () => {
    expect(guardStep("editing", "escape", { dirty: true, busy: true })).toEqual({ state: "editing", close: false });
  });
});

describe("sign-in dirtiness", () => {
  test("welcome, loading and an empty email hold nothing", () => {
    for (const kind of ["loading", "welcome", "verified"]) expect(signInDirty({ ...empty, kind })).toBe(false);
    expect(signInDirty(empty)).toBe(false);
    expect(signInDirty({ ...empty, email: "   " })).toBe(false);
  });

  test("a typed email is input", () => {
    expect(signInDirty({ ...empty, email: "a@b.co" })).toBe(true);
  });

  test("the code step always holds the address and a code that is out", () => {
    expect(signInDirty({ ...empty, kind: "otp", email: "a@b.co" })).toBe(true);
    expect(signInDirty({ ...empty, kind: "otp", email: "a@b.co", otp: "482" })).toBe(true);
  });

  test("every step after the code was accepted holds a sign-in", () => {
    for (const kind of ["save", "confirm", "choose", "recovery", "waiting", "compare"]) {
      expect(signInDirty({ ...empty, kind })).toBe(true);
    }
  });

  test("a recovery code or confirm groups typed on their step are input", () => {
    expect(signInDirty({ ...empty, kind: "recovery", recovery: "ABCD" })).toBe(true);
    expect(signInDirty({ ...empty, kind: "confirm", third: "9P" })).toBe(true);
    expect(signInDirty({ ...empty, kind: "confirm", sixth: "T6" })).toBe(true);
  });
});

describe("other dialogs' dirtiness", () => {
  test("add remote machine: the pairing code", () => {
    expect(machineCodeDirty("")).toBe(false);
    expect(machineCodeDirty("  ")).toBe(false);
    expect(machineCodeDirty("abcd-1234")).toBe(true);
  });

  test("change server: the address", () => {
    expect(relayDirty("")).toBe(false);
    expect(relayDirty("relay.example.com")).toBe(true);
  });

  test("rename: a changed name, including an emptied one", () => {
    expect(renameDirty("Mac mini", "Mac mini")).toBe(false);
    expect(renameDirty("Mac mini 2", "Mac mini")).toBe(true);
    expect(renameDirty("", "Mac mini")).toBe(true);
  });

  test("test recovery code: typed and not yet accepted", () => {
    expect(recoveryTestDirty("", "idle")).toBe(false);
    expect(recoveryTestDirty("ABCD", "idle")).toBe(true);
    expect(recoveryTestDirty("ABCD", "busy")).toBe(true);
    expect(recoveryTestDirty("ABCD", "no")).toBe(true);
    expect(recoveryTestDirty("ABCD", "ok")).toBe(false);
  });

  test("sponsor panels: handshakes and a typed pairing code", () => {
    for (const kind of ["sas", "confirm-client", "machine-sas", "confirm-machine"]) expect(sponsorPanelDirty(kind)).toBe(true);
    for (const kind of ["account", "add-machine", "approval", "other-mac", "connect-local", "linux", undefined]) expect(sponsorPanelDirty(kind)).toBe(false);
    expect(sponsorPanelDirty("machine-code")).toBe(false);
    expect(sponsorPanelDirty("machine-code", "abcd")).toBe(true);
  });

  test("iPhone approval sheet: digits, a client or a machine to decide on", () => {
    expect(approvalSheetDirty("sas")).toBe(true);
    expect(approvalSheetDirty("client")).toBe(true);
    expect(approvalSheetDirty("machine")).toBe(true);
    expect(approvalSheetDirty("connecting")).toBe(false);
    expect(approvalSheetDirty("ended")).toBe(false);
  });

  test("confirm-only dialogs (sign out, remove device, security code, add machine) hold nothing, so no question appears", () => {
    expect(closePolicy({ dirty: false, via: "button" })).toBe("close");
    expect(closePolicy({ dirty: false, via: "escape" })).toBe("close");
    expect(closePolicy({ dirty: false, via: "overlay" })).toBe("ignore");
  });
});
