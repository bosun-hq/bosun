import { describe, expect, test } from "bun:test";
import { buttonMinWidth, digitsSize, footWraps, inputSheetLayout, ROW_GUTTER } from "../../apps/client/src/ui/mobile/layout-rules";

const FOOT = ["批准一次", "拒绝", "停止这一轮"];

describe("the phone's three-button approval foot", () => {
  test("never lets a button be narrower than its label", () => {
    expect(buttonMinWidth("批准一次")).toBe(100);
    expect(buttonMinWidth("拒绝")).toBe(70);
    expect(buttonMinWidth("停止这一轮")).toBe(115);
  });
  test("breaks to a second line at 320pt (a 252pt row) and stays one row at 390pt (a 322pt row)", () => {
    expect(footWraps(FOOT, 320 - 2 * ROW_GUTTER - 28)).toBe(true);
    expect(footWraps(FOOT, 390 - 2 * ROW_GUTTER - 28)).toBe(false);
    expect(footWraps(["批准一次", "拒绝"], 320 - 2 * ROW_GUTTER - 28)).toBe(false);
  });
});

describe("the big digits of the pairing approval", () => {
  test("keep the board's 44pt where they fit and shrink only when they would not", () => {
    expect(digitsSize(0, 7)).toBe(44);
    expect(digitsSize(380, 7)).toBe(44);
    // 7 characters (6 digits and a space) in a 212pt box at 320pt: the whole code stays inside it.
    const size = digitsSize(212, 7);
    expect(size).toBeLessThan(44);
    expect(size * (0.6 + 6 / 44) * 7).toBeLessThanOrEqual(212);
  });
  test("never goes below 24pt", () => { expect(digitsSize(40, 9)).toBe(24); });
});

describe("the thread list's card gutter", () => {
  test("is the 20pt a plain row has", () => { expect(ROW_GUTTER).toBe(20); });
});

// Source guards for the parts that only a layout engine could measure (CI's headless suites cover their behaviour): each fails on the code before the fix.
const source = (path: string) => Bun.file(new URL(`../../apps/client/src/ui/mobile/${path}`, import.meta.url)).text();

describe("the phone's cards and sign-in, as written", () => {
  test("a card drawn from the phone's own registry has the row gutter and gap a plain row has", async () => {
    expect(await source("ThreadTimeline.tsx")).toContain('<View ref={place} class="px-5 py-1">{card}</View>');
  });
  test("the subtask card never prints a task or attempt id", async () => {
    const card = await source("cards/SubtaskCard.tsx");
    expect(card).not.toContain("|| task()");
    expect(card).not.toContain("${attempt()}");
  });
  test("the approval and question feet wrap, and the sign-in dot has its space and the relay sheet is not collapsed by a Scroll", async () => {
    expect(await source("cards/ApprovalCard.tsx")).not.toContain('onLayout={reviewed.onLayout} class="flex-row gap-2"');
    expect(await source("cards/QuestionCard.tsx")).toContain("flex-row flex-wrap gap-2");
    const signIn = await source("account/SignIn.tsx");
    // The redesigned code step counts the resend down inside its own button.
    expect(signIn).toContain("重新发送 (${left()}s)");
    // The relay sheet's content is NOT in a Scroll: in an auto-height sheet it collapsed to nothing, a blank panel over the keyboard (#988 → rc6).
    expect(signIn).not.toContain("<Scroll");
  });
  test("the shell and the account pages keep clear of the landscape sides", async () => {
    expect(await source("MobileShell.tsx")).toContain("paddingLeft: inset().left");
    expect(await source("account/parts.tsx")).toContain("paddingLeft: safeArea().left");
  });
});

describe("a device's actions and the steps they lead to (rename, security code, removal)", () => {
  test("are ONE mounted sheet whose step changes: a second sheet presented over a leaving one never appeared on iOS", async () => {
    const page = await source("settings/AccountPage.tsx");
    expect(page).toContain("function DeviceSheet(");
    // One mount for all four steps; no sheet of its own per step any more.
    expect(page).toContain("<If when={deviceStep() !== undefined}>");
    expect(page).not.toContain('<If when={pick("remove")}>');
    expect(page).not.toContain('<If when={pick("actions")}>');
    expect(page).not.toContain("<SheetFrame");
    expect(page).not.toContain("closeOf");
  });
  test("the removal still needs its own press and the rename keeps its discard question", async () => {
    const page = await source("settings/AccountPage.tsx");
    expect(page).toContain('removal.press("confirm", () => { const device = step().device; props.close(); void props.removeNow(device); })');
    // …guarded: a press that began before the step settled (the second tap of a fast double tap) never signs it.
    expect(page).toContain("decisionGuard({ key: () => `${step().kind}|${step().device.id}`");
    expect(page).toContain('step().kind === "rename" && (dirtyProbe?.() ?? false)');
  });
});

describe("keyboard- and landscape-safe input sheets (rename device & change server)", () => {
  test("portrait with keyboard lifts sheet cleanly above keyboard without double-counting safeArea.bottom", () => {
    const portrait = inputSheetLayout({
      windowWidth: 390, windowHeight: 844, keyboardHeight: 336, topInset: 59, bottomInset: 34, minContentHeight: 160,
    });
    expect(portrait.compact).toBe(false);
    expect(portrait.inlineActions).toBe(false);
    expect(portrait.paddingBottom).toBe(344); // 336 + 8 (does not add safeArea.bottom 34)
    expect(portrait.maxHeight).toBe(777);
    expect(portrait.paddingBottom + 164).toBeLessThanOrEqual(portrait.maxHeight);
  });

  test("landscape enables compact + inline actions and clamps keyboard lift so URL/rename input never goes off-screen", () => {
    const landscape = inputSheetLayout({
      windowWidth: 844, windowHeight: 390, keyboardHeight: 200, topInset: 0, bottomInset: 21, minContentHeight: 150,
    });
    expect(landscape.compact).toBe(true);
    expect(landscape.inlineActions).toBe(true);
    expect(landscape.paddingBottom).toBe(208);
    expect(landscape.maxHeight).toBe(382);
    // Compact inline sheet (~112pt) + 208pt = 320pt <= 382pt: stays fully visible inside 390pt landscape viewport.
    expect(landscape.paddingBottom + 112).toBeLessThanOrEqual(landscape.maxHeight);

    // Even with an extreme keyboard height, lift clamps so >= minContentHeight remains on screen.
    const extreme = inputSheetLayout({
      windowWidth: 844, windowHeight: 390, keyboardHeight: 290, topInset: 0, bottomInset: 21, minContentHeight: 150,
    });
    expect(extreme.paddingBottom).toBe(232);
    expect(extreme.maxHeight - extreme.paddingBottom).toBeGreaterThanOrEqual(150);
  });
});
