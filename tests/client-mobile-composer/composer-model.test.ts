// The iPhone composer's decisions without drawing (apps/client/src/ui/mobile/composerModel.ts, modeSheetModel.ts; nsh-free): which button
// the bar shows, what a long press on send offers and which store entry each choice takes, how tall the field may grow, and the permission
// sheet's cards. The same file in apps/client (MobileThreadModels.test.ts) runs on the nsh runtime; this one is what CI's root run covers.
import { expect, test } from "bun:test";
import { modeView } from "../../apps/client/src/data/modePicker";
import type { PermissionCaps } from "../../apps/client/src/data/permissions";
import { fieldMaxHeight, placeholderOf, sendActions, sendChoices, sendKindOf, sendLabel, sendMethod, shortcutsAllowed, trailing } from "../../apps/client/src/ui/mobile/composerModel";
import { MODE_DESCRIPTION, modeCards, modeEntry, modeRows, needsConfirmation } from "../../apps/client/src/ui/mobile/modeSheetModel";

const caps = (cap: PermissionCaps["cap"], modes: PermissionCaps["modes"] = ["read_only", "approval_required", "auto_edit", "full_access"]): PermissionCaps =>
  ({ modes, scopes: ["once"], rules: false, cap });

test("one trailing button: stop for a run with an empty field, send otherwise, dimmed (never missing) when there is nothing to send", () => {
  expect(trailing({ working: true, hasContent: false, canSend: true })).toEqual({ kind: "stop" });
  expect(trailing({ working: true, hasContent: true, canSend: true })).toEqual({ kind: "send", disabled: false });
  expect(trailing({ working: false, hasContent: true, canSend: true })).toEqual({ kind: "send", disabled: false });
  expect(trailing({ working: false, hasContent: false, canSend: true })).toEqual({ kind: "send", disabled: true });
  expect(trailing({ working: false, hasContent: true, canSend: false })).toEqual({ kind: "send", disabled: true });
});

test("the placeholder is the board's, the usage limit's line wins", () => {
  expect(placeholderOf({ working: false, limit: null })).toBe("回复");
  expect(placeholderOf({ working: true, limit: null })).toBe("插话，或排队一条消息");
  expect(placeholderOf({ working: true, limit: "现在发送会排队" })).toBe("现在发送会排队");
});

test("a long press on send offers 排队 and 立即插话 only while a run is active with something to send and no usage limit deciding", () => {
  const both = [{ id: "queue", label: "排队" }, { id: "interject", label: "立即插话" }];
  expect(sendChoices({ working: true, gated: false, hasContent: true })).toEqual(both);
  expect(sendChoices({ working: false, gated: false, hasContent: true })).toEqual([]);
  expect(sendChoices({ working: true, gated: true, hasContent: true })).toEqual([]);
  expect(sendChoices({ working: true, gated: false, hasContent: false })).toEqual([]);
});

test("each choice takes the store's existing entry: submit follows the account's preference, submitAlternate is the other way", () => {
  // duringRun "queue": a tap queues, so 排队 is the tap and 立即插话 the alternate.
  expect(sendMethod("queue", true)).toBe("submit");
  expect(sendMethod("interject", true)).toBe("submitAlternate");
  // duringRun "steer": a tap interjects.
  expect(sendMethod("interject", false)).toBe("submit");
  expect(sendMethod("queue", false)).toBe("submitAlternate");
});

test("the screen reader's custom actions on send are the two choices, and read back to the same kinds; anything else is nothing", () => {
  const choices = sendChoices({ working: true, gated: false, hasContent: true });
  expect(sendActions(choices)).toEqual([{ name: "queue", label: "排队" }, { name: "interject", label: "立即插话" }]);
  for (const action of sendActions(choices)) expect(sendKindOf(action.name)).toBe(action.name);
  expect(sendKindOf("send")).toBeNull();
  expect(sendKindOf(null)).toBeNull();
  expect(sendActions([])).toEqual([]);
});

test("hardware shortcuts act only with nothing over the bar (a sheet, a page over the thread) and no marked text pending", () => {
  expect(shortcutsAllowed({ covered: false, composing: false })).toBe(true);
  expect(shortcutsAllowed({ covered: true, composing: false })).toBe(false);
  expect(shortcutsAllowed({ covered: false, composing: true })).toBe(false);
  expect(shortcutsAllowed({ covered: true, composing: true })).toBe(false);
});

test("the send button tells a screen reader where the message goes", () => {
  expect(sendLabel({ working: false, gated: false, queuesByDefault: false })).toBe("发送");
  expect(sendLabel({ working: true, gated: false, queuesByDefault: true })).toBe("排队发送");
  expect(sendLabel({ working: true, gated: false, queuesByDefault: false })).toBe("插话发送");
  expect(sendLabel({ working: false, gated: true, queuesByDefault: false })).toBe("排队发送");
});

test("the field grows to six lines and no further; where the keyboard leaves no room (a phone on its side) it keeps the controls on screen", () => {
  // Portrait with the keyboard up: room for six lines.
  expect(fieldMaxHeight({ windowHeight: 844, keyboardHeight: 336, topInset: 47 })).toBe(144);
  // Portrait, no keyboard.
  expect(fieldMaxHeight({ windowHeight: 844, keyboardHeight: 0, topInset: 47 })).toBe(144);
  // iPhone SE (667 high) with the keyboard.
  expect(fieldMaxHeight({ windowHeight: 667, keyboardHeight: 260, topInset: 20 })).toBeLessThanOrEqual(144);
  // Landscape with the keyboard: one line, never zero.
  expect(fieldMaxHeight({ windowHeight: 390, keyboardHeight: 200, topInset: 0 })).toBe(24);
  expect(fieldMaxHeight({ windowHeight: 100, keyboardHeight: 300, topInset: 0 })).toBe(24);
  // A taller line (larger text) keeps the same room in lines, not in points.
  expect(fieldMaxHeight({ windowHeight: 844, keyboardHeight: 336, topInset: 47 }, 30)).toBe(180);
});

test("the permission sheet: the modes that still ask in one card, 完全放行 in a card of its own, each with its description", () => {
  const view = modeView("需审批", caps("full_access"))!;
  const cards = modeCards(modeRows(view));
  expect(cards.main.map((row) => row.mode)).toEqual(["read_only", "approval_required", "auto_edit"]);
  expect(cards.danger?.mode).toBe("full_access");
  expect(cards.main.find((row) => row.current)?.mode).toBe("approval_required");
  expect(MODE_DESCRIPTION.read_only).toContain("只读");
  expect(MODE_DESCRIPTION.read_only).toContain("生效");
  expect(MODE_DESCRIPTION.approval_required).toContain("询问");
  expect(MODE_DESCRIPTION.approval_required).toContain("生效");
  expect(MODE_DESCRIPTION.auto_edit).toContain("改");
  expect(MODE_DESCRIPTION.auto_edit).toContain("生效");
  expect(MODE_DESCRIPTION.full_access).toContain("不再询问");
  expect(MODE_DESCRIPTION.full_access).toContain("生效");
});

test("the permission sheet offers only the modes the machine allows: under a cap there is no 完全放行 card", () => {
  const capped = modeCards(modeRows(modeView("只读", caps("auto_edit"))!));
  expect(capped.main.map((row) => row.mode)).toEqual(["read_only", "approval_required", "auto_edit"]);
  expect(capped.danger).toBeNull();
  const readOnly = modeCards(modeRows(modeView("只读", caps("read_only"))!));
  expect(readOnly.main.map((row) => row.mode)).toEqual(["read_only"]);
  expect(readOnly.danger).toBeNull();
  // A machine that lists fewer modes than its cap allows offers only those.
  const listed = modeCards(modeRows(modeView("需审批", caps("full_access", ["approval_required", "full_access"]))!));
  expect(listed.main.map((row) => row.mode)).toEqual(["approval_required"]);
  expect(listed.danger?.mode).toBe("full_access");
});

test("a wider mode asks first, 完全放行 once per thread: the sheet's confirmation rule is unchanged", () => {
  const rows = modeRows(modeView("需审批", caps("full_access"))!);
  const row = (mode: string) => rows.find((r) => r.mode === mode)!;
  expect(needsConfirmation(row("read_only"), false)).toBe(false);
  expect(needsConfirmation(row("auto_edit"), false)).toBe(true);
  expect(needsConfirmation(row("full_access"), false)).toBe(true);
  expect(needsConfirmation(row("full_access"), true)).toBe(false);
});

test("the composer's permission button exists only where the mode can be changed, and says a pending change", () => {
  const view = modeView("需审批", caps("full_access"))!;
  expect(modeEntry(view, true)).toEqual({ mode: "approval_required", label: "需审批", accessibility: "权限模式：需审批", danger: false });
  expect(modeEntry(view, false)).toBeNull();
  expect(modeEntry(null, true)).toBeNull();
  const pending = modeView("需审批", caps("full_access"), "full_access")!;
  expect(modeEntry(pending, true)).toEqual({ mode: "full_access", label: "待切换 完全放行", accessibility: "权限模式：待切换 完全放行", danger: true });
});
