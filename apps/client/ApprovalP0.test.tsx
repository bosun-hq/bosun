// P0 regression & real-window verification suite:
//   Headless: nsh test ApprovalP0.test.tsx
//   Real macOS window + screenshots: nsh test ApprovalP0.test.tsx --target macos
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const LOCKED = { code: "ERR_NSH_TEST_DISABLED" };

const splitStorage = (width: number) => ({
  "bosun.split.layouts": JSON.stringify({
    "t-pay": { tabs: [], active: null, open: false, width, detailsOpen: false, splitDetailsOpen: false },
  }),
});

const start = (
  params: Record<string, string>,
  opts: { width?: number; height?: number; colorScheme?: "light" | "dark"; phone?: boolean; splitWidth?: number } = {},
): Promise<App> =>
  open("./testing/ApprovalP0App.tsx", {
    platform: "macos",
    width: opts.width ?? (opts.phone ? 390 : 1440),
    height: opts.height ?? (opts.phone ? 844 : 900),
    colorScheme: opts.colorScheme ?? "light",
    clock: {},
    host: { params: { ...(opts.phone ? { phone: "1" } : {}), ...params } },
    ...(opts.splitWidth ? { storage: splitStorage(opts.splitWidth) } : {}),
  });

const shot = async (app: App, name: string) => {
  await app.wait(250);
  const probe = await app.screenshot().catch(() => new Uint8Array());
  if (probe.length > 0) {
    // Allow macOS window open/layout animations to finish on real wall time even when fake `clock` is active.
    await new Promise((resolve) => setTimeout(resolve, 800));
    await app.screenshot(`screenshots/p0-after/${name}.png`);
  }
};

test("blank single-text layout automatically falls back to plain non-Scroll lines before full command approval", async () => {
  const app = await start({ scene: "single-long", fault: "single-blank", watchdog: "50" });
  await app.waitFor("id:approve:p0-long");
  await app.wait(2000);
  // The folded preview stays locked until the user expands it.
  expect(app.shows("id:command-toggle:p0-long")).toBe(true);
  await expect(app.press("id:approve:p0-long")).rejects.toMatchObject(LOCKED);

  await app.press("id:command-toggle:p0-long");
  await app.waitFor("id:full-command:p0-long:fallback");
  expect(app.count("id:full-command-scroll:p0-long")).toBe(0);
  await app.wait(2000);
  await app.press("id:approve:p0-long");
  await app.waitFor("id:receipt-toggle:p0-long");
});

test("zero-height text inside a 408x124 container keeps 批准一次 locked and explains why, while 拒绝 still works", async () => {
  const app = await start({ scene: "single-long", fault: "zero-text-height", watchdog: "50" });
  await app.waitFor("id:approve:p0-long");
  await app.press("id:command-toggle:p0-long");
  await app.waitFor("id:full-command:p0-long:unverified");
  await app.wait(2000);
  await expect(app.press("id:approve:p0-long")).rejects.toMatchObject(LOCKED);
  await shot(app, "unverified-locked-light");
  // Declining must remain usable when rendering cannot be verified.
  await app.press("id:decline:p0-long");
  await app.waitFor("id:receipt-toggle:p0-long");
});

test("even a short command stays fail-closed when text cannot be verified visible, and clipped height never unlocks", async () => {
  const shortBroken = await start({ scene: "short", fault: "zero-text-height", watchdog: "50" });
  await shortBroken.waitFor("id:approve:p0-short");
  await shortBroken.waitFor("id:full-command:p0-short:unverified");
  await shortBroken.wait(2000);
  await expect(shortBroken.press("id:approve:p0-short")).rejects.toMatchObject(LOCKED);

  const clipped = await start({ scene: "single-long", fault: "clipped-height", watchdog: "50" });
  await clipped.waitFor("id:approve:p0-long");
  await clipped.press("id:command-toggle:p0-long");
  await clipped.waitFor("id:full-command:p0-long:unverified");
  await clipped.wait(2000);
  await expect(clipped.press("id:approve:p0-long")).rejects.toMatchObject(LOCKED);
});

test("main subagent card and split pane require full commands before approval, show handoff row when split is open, sync immediately, and restore on close/launcher", async () => {
  const app = await start({ scene: "subagent7" }, { splitWidth: 440, height: 1400 });
  await app.waitFor("id:subagent:sa-review");
  await app.wait(2000);

  // Split closed: inline CompactApprovals on the left show a locked preview.
  expect(app.shows("id:command-toggle:sa-ap-1")).toBe(true);
  await expect(app.press("id:subagent-approve:sa-ap-1")).rejects.toMatchObject(LOCKED);
  await shot(app, "closed-split-folded-light");

  // Open split pane: left shows ONE handoff row ("7 条等你批准 → 在右侧处理") and ZERO duplicate approve buttons.
  await app.press("id:open:sa-review");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  expect(app.shows("id:subagent-approvals-in-split:sa-review >> text:7 条等你批准 → 在右侧处理")).toBe(true);
  expect(app.count("id:subagent:sa-review >> id:subagent-approve:sa-ap-1")).toBe(0);

  // Right pane requires expanding the full command and uses no nested scroll.
  await app.waitFor("id:split-pane >> id:approve:sa-ap-1");
  await app.wait(2000);
  await expect(app.press("id:split-pane >> id:approve:sa-ap-1")).rejects.toMatchObject(LOCKED);
  await app.press("id:split-pane >> id:command-toggle:sa-ap-1");
  await app.waitFor("id:split-pane >> id:full-command:sa-ap-1");
  expect(app.count("id:split-pane >> id:full-command-scroll:sa-ap-1")).toBe(0);

  // Deciding in the right pane immediately updates the left card's pending count from 7 -> 6.
  await app.wait(2000);
  await shot(app, "split-440-unfolded-light");
  await app.press("id:split-pane >> id:approve:sa-ap-1");
  await app.waitFor("id:subagent-approvals-in-split:sa-review >> text:6 条等你批准 → 在右侧处理");

  // Opening Launcher hides the subagent pane, so inline approvals immediately restore on the left.
  await app.press("id:split-add");
  await app.waitFor("id:subagent:sa-review >> id:subagent-approve:sa-ap-2");
  expect(app.count("id:subagent-approvals-in-split:sa-review")).toBe(0);

  // The newly shown inline approval starts folded and locked when the split closes.
  await app.press("id:split-hide");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.wait(2000);
  expect(app.shows("id:command-toggle:sa-ap-2")).toBe(true);
  await expect(app.press("id:subagent-approve:sa-ap-2")).rejects.toMatchObject(LOCKED);
  await app.press("id:command-toggle:sa-ap-2");
  await app.waitFor("id:full-command:sa-ap-2");
  await app.waitUntil(() => app.enabled("id:subagent-approve:sa-ap-2"));
  await app.press("id:subagent-approve:sa-ap-2");
  await app.waitFor("id:subagent-approval:sa-ap-2 >> text:你批准了");
});

test("rapid clicks across adjacent pending approvals cannot fall through onto the next request", async () => {
  const app = await start({ scene: "rapid-two" });
  await app.waitFor("id:subagent-approve:rapid-1");
  // Consecutive pending subagent approvals collapse into 1 card with a "还有 1 条" badge.
  expect(app.shows("id:subagent-approval-more:rapid-1 >> text:还有 1 条")).toBe(true);
  expect(app.count("id:subagent-approve:rapid-2")).toBe(0);
  await app.wait(2000);

  // Approve request 1; request 2 swaps in-place behind a transition lock so an immediate click cannot fall through.
  await app.press("id:subagent-approve:rapid-1");
  await app.waitFor("id:subagent-approve:rapid-2");
  await app.wait(100);
  await app.press("id:subagent-decline:rapid-2").catch(() => {});
  await app.press("id:subagent-approve:rapid-2").catch(() => {});
  await app.wait(50);

  // Request 1 settled, while request 2 MUST still be pending.
  await app.waitFor("id:subagent-approval:rapid-1 >> text:你批准了");
  expect(app.shows("id:subagent-approve:rapid-2")).toBe(true);

  // After the full 500ms cooldown, request 2 can be decided cleanly.
  await app.wait(600);
  await app.press("id:subagent-approve:rapid-2");
  await app.waitFor("id:subagent-approval:rapid-2 >> text:你批准了");
});

test("legacy \\u{a} multiline commands display real newlines while preserving literal \\u{a}", async () => {
  const app = await start({ scene: "multiline" });
  await app.waitFor("id:approve:p0-multi");
  // Folded into 3 lines with a line-count cue (proving real newlines were restored).
  expect(app.shows("id:command-hidden:p0-multi")).toBe(true);
  expect(app.texts()).toContain("还有 2 行未显示");
  await app.press("id:command-toggle:p0-multi");
  await app.waitFor("id:full-command:p0-multi");
  expect(app.shows("id:full-command:p0-multi >> label:/multiline-tail-marker/")).toBe(true);
  expect(app.texts().some((t) => t.includes("\\u{a}") && t.includes("\n"))).toBe(true);
  await app.wait(2000);
  await shot(app, "multiline-newline-light");
  await app.press("id:approve:p0-multi");
  await app.waitFor("id:receipt-toggle:p0-multi");
});

test("mobile compact subagent and subtask approvals require verified full commands before approval", async () => {
  const app = await start({ scene: "mobile-compact" }, { phone: true });
  await app.waitFor("id:p0-mobile-list");
  await app.waitFor("id:subagent-approve:m-sa-ap1");
  await app.waitFor("id:approve:m-st-long");
  await app.wait(2000);

  expect(app.shows("id:fold:m-sa-ap1")).toBe(true);
  expect(app.shows("id:fold:m-st-long")).toBe(true);
  await expect(app.press("id:subagent-approve:m-sa-ap1")).rejects.toMatchObject(LOCKED);
  await expect(app.press("id:approve:m-st-long")).rejects.toMatchObject(LOCKED);
  await shot(app, "mobile-compact-folded-light");

  // Expanding the command allows the subagent approval after verification.
  await app.press("id:fold:m-sa-ap1");
  await app.waitFor("id:full-command:m-sa-ap1");
  await app.wait(2000);
  await shot(app, "mobile-compact-unfolded-light");
  await app.press("id:subagent-approve:m-sa-ap1");
  await app.waitFor("id:subagent-approval:m-sa-ap1 >> text:/已由.*批准|已批准|你批准了/");

  // Approving the subagent above does not unlock the still folded subtask.
  await app.wait(2000);
  await expect(app.press("id:approve:m-st-long")).rejects.toMatchObject(LOCKED);
  await app.press("id:fold:m-st-long");
  await app.waitFor("id:full-command:m-st-long");
  await app.wait(2000);
  await app.waitUntil(() => app.enabled("id:approve:m-st-long"));
  await app.press("id:approve:m-st-long");
  await app.waitFor("id:subtask-state:m-st-long >> text:运行中");
});

for (const theme of ["light", "dark"] as const) {
  test(`narrow 340pt split pane shows full 40-line command without clipping and header never collides (${theme})`, async () => {
    const app = await start({ scene: "subagent7" }, { colorScheme: theme, splitWidth: 340 });
    await app.waitFor("id:open:sa-review");
    await app.press("id:open:sa-review");
    await app.waitFor("id:split-pane >> id:command-toggle:sa-ap-3");
    await shot(app, `split-340-narrow-header-${theme}`);
    await app.press("id:split-pane >> id:command-toggle:sa-ap-3");
    await app.waitFor("id:split-pane >> id:full-command:sa-ap-3");
    expect(app.count("id:split-pane >> id:full-command-scroll:sa-ap-3")).toBe(0);
    await shot(app, `split-340-40lines-${theme}`);
  });
}

test("dark mode 440pt split pane visual check", async () => {
  const app = await start({ scene: "subagent7" }, { colorScheme: "dark", splitWidth: 440, height: 1400 });
  await app.waitFor("id:open:sa-review");
  await app.press("id:open:sa-review");
  await app.waitFor("id:split-pane >> id:command-toggle:sa-ap-1");
  await app.press("id:split-pane >> id:command-toggle:sa-ap-1");
  await app.waitFor("id:split-pane >> id:full-command:sa-ap-1");
  await app.wait(2000);
  await shot(app, "split-440-unfolded-dark");
});

test("R2-H1: narrowing locks clamped commands until expanded and broken fallback lines stay locked", async () => {
  // 1. Narrowing a visible command creates a clamp and requires expansion.
  const app = await start({ scene: "resize-clamp", watchdog: "5000" }, { width: 1100, height: 900 });
  await app.waitFor("id:approve:p0-resize");
  await app.wait(2000);
  expect(app.enabled("id:approve:p0-resize")).toBe(true);

  await app.press("id:probe-narrow");
  await app.waitFor("id:command-toggle:p0-resize");
  expect(app.shows("id:command-hidden:p0-resize")).toBe(true);
  expect(app.texts()).toContain("内容较长，未完全显示");
  await expect(app.press("id:approve:p0-resize")).rejects.toMatchObject(LOCKED);
  await app.press("id:command-toggle:p0-resize");
  // This fixture deliberately truncates both layout paths after resize.
  await app.waitFor("id:full-command:p0-resize:unverified");
  await expect(app.press("id:approve:p0-resize")).rejects.toMatchObject(LOCKED);

  // 2. Fallback "lines" mode: start in single-blank -> enters fallback lines and unlocks;
  // narrowing into truncated/failed fallback text fails closed and locks 批准一次!
  const fb = await start({ scene: "resize-clamp", fault: "single-blank", watchdog: "2000" }, { width: 1100, height: 900 });
  await fb.waitFor("id:full-command:p0-resize:fallback");
  await fb.wait(2000);
  expect(fb.enabled("id:approve:p0-resize")).toBe(true);

  await fb.press("id:probe-narrow");
  await fb.waitFor("id:full-command:p0-resize:unverified");
  expect(fb.enabled("id:approve:p0-resize")).toBe(false);
  await expect(fb.press("id:approve:p0-resize")).rejects.toMatchObject(LOCKED);
});

test("R2-H2: blank SafeMarkdown in PlanReviewCard (desktop & mobile) never unlocks via padding and falls back to verified plain text", async () => {
  // Desktop: both SafeMarkdown and plain-text fallback fail -> 开始执行 stays permanently locked!
  const lockedDesk = await start({ scene: "plan-blank", fault: "plan-double-blank", watchdog: "50" });
  await lockedDesk.waitFor("id:plan-start:p0-plan");
  await lockedDesk.wait(2000);
  expect(lockedDesk.enabled("id:plan-start:p0-plan")).toBe(false);
  await expect(lockedDesk.press("id:plan-start:p0-plan")).rejects.toMatchObject(LOCKED);

  // Desktop: SafeMarkdown blank -> falls back to plain-text ApprovalCommand -> shows plan text and unlocks!
  const recoveredDesk = await start({ scene: "plan-blank", fault: "plan-md-blank", watchdog: "50" });
  await recoveredDesk.waitFor("id:plan-body-content:p0-plan:fallback");
  await recoveredDesk.wait(2000);
  expect(recoveredDesk.enabled("id:plan-start:p0-plan")).toBe(true);
  await recoveredDesk.press("id:plan-start:p0-plan");
  await recoveredDesk.waitFor("id:plan-result:p0-plan");

  // Mobile: both SafeMarkdown and plain-text fallback fail -> 开始执行 stays permanently locked!
  const lockedMobile = await start({ scene: "plan-blank", fault: "plan-double-blank", watchdog: "50" }, { phone: true });
  await lockedMobile.waitFor("id:plan-start:p0-plan");
  await lockedMobile.wait(2000);
  expect(lockedMobile.enabled("id:plan-start:p0-plan")).toBe(false);
  await expect(lockedMobile.press("id:plan-start:p0-plan")).rejects.toMatchObject(LOCKED);

  // Mobile: SafeMarkdown blank -> falls back to plain-text ApprovalCommand and unlocks!
  const recoveredMobile = await start({ scene: "plan-blank", fault: "plan-md-blank", watchdog: "50" }, { phone: true });
  await recoveredMobile.waitFor("id:plan-body-content:p0-plan:fallback");
  await recoveredMobile.wait(2000);
  expect(recoveredMobile.enabled("id:plan-start:p0-plan")).toBe(true);
});

for (const phone of [false, true]) {
  for (const root of ["", "/work/src"]) {
    test(`${phone ? "phone" : "desktop"} session patch explains ${root ? "directory access" : "repeat edits"} before confirmation`, async () => {
      const app = await start({ scene: "session-patch", ...(root && { root }) }, { phone });
      const title = root ? "会话内允许写入此目录" : "会话内允许多次修改这些文件";
      const note = root ? "可能涉及目录中的其他文件" : "恢复会话后可能再次询问";
      await app.waitFor("id:allow-menu:p0-patch");
      if (phone) expect(app.shows(`id:allow-session:p0-patch >> text:${title}`)).toBe(true);
      await app.waitUntil(() => app.enabled("id:allow-menu:p0-patch"));
      await app.press("id:allow-menu:p0-patch");
      const option = "id:scope:p0-patch:session";
      await app.waitFor(option);
      expect(app.shows(`${option} >> text:${title}`)).toBe(true);
      expect(app.shows(`${option} >> text:${note}`)).toBe(true);
      expect(app.texts().join("")).not.toContain("精确操作");
      await app.press(option);
      await app.waitFor("id:remember-preview:p0-patch");
      expect(app.texts().join("")).toContain(root ? "写入目录 /work/src" : "多次对 src/page.ts 应用不同的补丁");
      expect(app.texts().join("")).toContain("恢复会话后可能再次询问");
      await app.waitUntil(() => app.enabled("id:remember-confirm:p0-patch"));
      await app.press("id:remember-confirm:p0-patch");
      await app.waitFor("id:approve:p0-patch", { state: "gone" });
      expect(app.texts().join("")).toContain(root ? "本会话 · 目录写入" : "本会话 · 可多次修改");
    });
  }
}

test("R2-H9: MobileCompactApproval shows remembered-scope confirmation UI with verified preview before sending", async () => {
  const app = await start({ scene: "mobile-compact-remember" }, { phone: true });
  await app.waitFor("id:allow-menu:m-sa-rem1");
  await app.wait(2000);

  await app.press("id:allow-menu:m-sa-rem1");
  await app.waitFor("id:scope:m-sa-rem1:session");
  await app.press("id:scope:m-sa-rem1:session");

  // Remembered-scope confirmation renders inside MobileCompactApproval with exact preview; nothing sent yet!
  await app.waitFor("id:remember:m-sa-rem1");
  await app.waitFor("id:remember-preview:m-sa-rem1");
  expect(app.shows("id:subagent-approve:m-sa-rem1")).toBe(true);

  await app.wait(2000);
  await app.press("id:remember-confirm:m-sa-rem1");
  await app.waitFor("id:subagent-approval-result:m-sa-rem1");
});
