import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const locked = { code: "ERR_NSH_TEST_DISABLED" };
const layout = JSON.stringify({
  "t-pay": { tabs: [], active: null, open: true, width: 440, detailsOpen: false, splitDetailsOpen: false },
});
const dockedChildLayout = JSON.stringify({
  "t-pay": {
    tabs: [{ kind: "thread", id: "t-berth" }],
    active: "t-berth",
    open: true,
    width: 440,
    detailsOpen: false,
    splitDetailsOpen: false,
  },
});
const closedSplitLayout = JSON.stringify({
  "t-pay": { tabs: [], active: null, open: false, width: 440, detailsOpen: false, splitDetailsOpen: false },
});
const approveLog = (app: App) =>
  app.texts().find((t) => t.startsWith("approve-log:"))?.slice("approve-log:".length) ?? "";

for (const [label, lines, phone] of [
  ["31 lines in a 694pt split workspace", "31", false],
  ["60 lines in a split workspace", "60", false],
  ["a 5,000-character line in a split workspace", "1", false],
  ["a 5,000-character line at 320pt phone width", "1", true],
] as const) {
  test(`approval exposes ${label} before it can be pressed`, async () => {
    const app = await open("./testing/ApprovalReadabilityApp.tsx", {
      platform: phone ? "ios" : "macos", width: phone ? 320 : 1438, height: 900, clock: {},
      host: { params: { lines, phone: phone ? "1" : "0" } }, storage: { "bosun.split.layouts": layout },
    });
    await app.waitFor(phone ? "id:phone-approval-list" : "id:split-pane");
    await app.waitFor("id:approve:itm_long");
    await app.wait(2000);
    await expect(app.press("id:approve:itm_long")).rejects.toMatchObject(locked);
    expect(app.shows("id:full-command:itm_long")).toBe(false);

    const toggle = phone ? "id:fold:itm_long" : "id:command-toggle:itm_long";
    await app.press(toggle);
    await app.waitFor("id:full-command:itm_long");
    const command = "role:group[完整命令]";
    expect(app.shows(`${command} >> label:/-fixture-end$/`)).toBe(true);
    await app.wait(2000);
    await app.press(toggle);
    await app.wait(2000);
    await expect(app.press("id:approve:itm_long")).rejects.toMatchObject(locked);

    await app.press(toggle);
    await app.wait(2000);
    await app.press("id:approve:itm_long");
    if (!phone) {
      await app.waitFor("id:receipt-toggle:itm_long");
      await app.press("id:receipt-toggle:itm_long");
    }
    await app.waitFor("id:approval-result:itm_long");
  });
}

test("details overlay at 694pt locks covered main approval and keeps right split pane usable until closed", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", right: "child" } },
    storage: { "bosun.split.layouts": dockedChildLayout },
  });
  const approveMain = "id:approve:itm_long";
  const allowMain = "id:allow-menu:itm_long";
  const declineMain = "id:decline:itm_long";
  const approveRight = "id:split-pane >> id:approve:itm_right_child";

  await app.waitFor("id:split-pane >> id:split-timeline");
  await app.waitFor(approveRight);
  await app.waitFor("id:command-toggle:itm_long");
  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long");
  await app.wait(2000);

  expect(app.enabled(approveMain)).toBe(true);
  expect(app.enabled(allowMain)).toBe(true);
  expect(app.enabled(declineMain)).toBe(true);
  expect(app.enabled(approveRight)).toBe(true);

  // Arm keyboard focus on the main card's approve button, then open the thread-details overlay.
  await app.drag("id:approval:itm_long >> text:/需要批准/", { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count("id:approve:itm_long:hint") === 0; tabs++) {
    await app.keyboard.press("tab");
  }
  await app.waitFor("id:approve:itm_long:hint");

  await app.press("id:toggle-details");
  await app.waitFor("id:details-scrim");
  await app.waitFor("id:details-column");

  // Main timeline approval controls are disabled and presses/keys cannot decide the covered request.
  expect(app.enabled(approveMain)).toBe(false);
  expect(app.enabled(allowMain)).toBe(false);
  expect(app.enabled(declineMain)).toBe(false);
  await expect(app.press(approveMain)).rejects.toMatchObject(locked);
  await expect(app.press(declineMain)).rejects.toMatchObject(locked);
  await app.keyboard.press("backspace");
  expect(approveLog(app)).toBe("");

  // Right split pane remains enabled and usable while the details popover covers the main timeline.
  expect(app.enabled(approveRight)).toBe(true);
  await app.press(approveRight);
  await app.waitFor("id:split-pane >> id:approval:itm_right_child >> text:你批准了");
  expect(approveLog(app)).toBe("itm_right_child:approve_once");
  expect(app.shows("id:details-column")).toBe(true);

  // Escape closes the details overlay without declining the covered approval, immediately restoring it still expanded.
  await app.keyboard.press("escape");
  await app.waitFor("id:details-column", { state: "gone" });
  expect(app.shows("id:full-command:itm_long")).toBe(true);
  expect(app.enabled(approveMain)).toBe(true);
  expect(app.enabled(allowMain)).toBe(true);
  expect(app.enabled(declineMain)).toBe(true);
  expect(approveLog(app)).toBe("itm_right_child:approve_once");

  // Wait out the cross-window decision cooldown triggered by approving the right pane, then approve main.
  await app.wait(600);
  await app.press(approveMain);
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("itm_right_child:approve_once|itm_long:approve_once");
});

test("details overlay does not lock right-pane native subagent approvals that share the main store", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", right: "subagent" } },
    storage: { "bosun.split.layouts": closedSplitLayout },
  });
  const approveMain = "id:approve:itm_long";
  const approveRightSubagent = "id:split-pane >> id:approve:sa-ap-right";

  await app.waitFor("id:open:sa-right");
  await app.press("id:open:sa-right");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  await app.waitFor(approveRightSubagent);

  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long");
  await app.wait(2000);
  expect(app.enabled(approveMain)).toBe(true);
  expect(app.enabled(approveRightSubagent)).toBe(true);

  // Open details overlay over the 694pt main pane.
  await app.press("id:toggle-details");
  await app.waitFor("id:details-scrim");
  expect(app.enabled(approveMain)).toBe(false);
  await expect(app.press(approveMain)).rejects.toMatchObject(locked);

  // Right-pane subagent approval shares the main store, yet stays enabled and decidable.
  expect(app.enabled(approveRightSubagent)).toBe(true);
  await app.press(approveRightSubagent);
  await app.waitFor("id:split-pane >> id:approval:sa-ap-right >> text:你批准了");
  expect(approveLog(app)).toBe("sa-ap-right:approve_once");

  // Dismissing the overlay via the scrim immediately restores the still-expanded main approval.
  await app.press("id:details-scrim");
  await app.waitFor("id:details-column", { state: "gone" });
  expect(app.shows("id:full-command:itm_long")).toBe(true);
  expect(app.enabled(approveMain)).toBe(true);
  // Wait out the cross-window decision cooldown triggered by approving the right pane, then approve main.
  await app.wait(600);
  await app.press(approveMain);
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("sa-ap-right:approve_once|itm_long:approve_once");
});

test("details overlay locks an open remembered-scope confirmation on the main card until closed", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", argv: "1" } },
    storage: { "bosun.split.layouts": layout },
  });
  const confirm = "id:remember-confirm:itm_long";
  await app.waitFor("id:split-pane");
  await app.waitFor("id:command-toggle:itm_long");
  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long");
  await app.wait(2000);

  await app.press("id:allow-menu:itm_long");
  await app.waitFor("id:scope:itm_long:session");
  await app.press("id:scope:itm_long:session");
  await app.waitFor(confirm);
  if (app.shows("id:remember-expand:itm_long")) {
    await app.press("id:remember-expand:itm_long");
  }
  await app.wait(2000);
  expect(app.enabled(confirm)).toBe(true);

  await app.press("id:toggle-details");
  await app.waitFor("id:details-scrim");
  expect(app.enabled(confirm)).toBe(false);
  await expect(app.press(confirm)).rejects.toMatchObject(locked);
  expect(approveLog(app)).toBe("");

  await app.press("id:toggle-details");
  await app.waitFor("id:details-column", { state: "gone" });
  expect(app.enabled(confirm)).toBe(true);
  await app.press(confirm);
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("itm_long:approve_session");
});

test("31-line 1,672-char expanded approval and sibling timeline cards stay reachable across split open, closed, and reopened", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", right: "child", cards: "1" } },
    storage: { "bosun.split.layouts": dockedChildLayout },
  });
  const card = "role:group[/^需要你批准：/]";
  const command = `${card} >> role:group[完整命令]`;

  await app.waitFor("id:split-pane >> id:split-timeline");
  await app.waitFor("id:command-toggle:itm_long");
  await app.wait(2000);
  // Folded command stays locked and sibling timeline cards are reachable.
  await expect(app.press("id:approve:itm_long")).rejects.toMatchObject(locked);
  expect(app.shows("id:full-command:itm_long")).toBe(false);
  expect(app.shows("id:subtask:pay-st1")).toBe(true);

  const assertExpandedReachable = () => {
    expect(app.shows("id:full-command:itm_long")).toBe(true);
    expect(app.shows("id:full-command:itm_long:unverified")).toBe(false);
    expect(app.shows(`${command} >> label:/^echo line-00-/`)).toBe(true);
    expect(app.shows(`${command} >> label:/-fixture-end$/`)).toBe(true);
    expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
    expect(app.enabled("id:approve:itm_long")).toBe(true);
    expect(app.shows("id:subtask:pay-st1")).toBe(true);
  };

  // 1. Split open (694pt main pane).
  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long");
  await app.wait(2000);
  assertExpandedReachable();

  // 2. Split closed (1134pt main pane).
  await app.press("id:split-hide");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.wait(2000);
  assertExpandedReachable();

  // 3. Split reopened (694pt main pane).
  await app.press("id:toggle-split");
  await app.waitFor("id:split-pane");
  await app.wait(2000);
  assertExpandedReachable();

  // Folding re-locks; re-expanding unlocks and allows approving once.
  await app.press("id:command-toggle:itm_long");
  await app.wait(2000);
  await expect(app.press("id:approve:itm_long")).rejects.toMatchObject(locked);

  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long");
  await app.wait(2000);
  assertExpandedReachable();
  await app.press("id:approve:itm_long");
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("itm_long:approve_once");
});

test("fallback lines mode keeps 31-line 1,672-char approval verified and reachable across split open, closed, and reopened", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", right: "child", fault: "single-blank", watchdog: "80" } },
    storage: { "bosun.split.layouts": dockedChildLayout },
  });
  const command = "role:group[完整命令]";

  await app.waitFor("id:split-pane >> id:split-timeline");
  await app.waitFor("id:command-toggle:itm_long");
  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long:fallback");
  await app.wait(2000);

  const assertFallbackVerified = () => {
    expect(app.shows("id:full-command:itm_long:fallback")).toBe(true);
    expect(app.shows("id:full-command:itm_long:unverified")).toBe(false);
    expect(app.shows(`${command} >> label:/^echo line-00-/`)).toBe(true);
    expect(app.shows(`${command} >> label:/-fixture-end$/`)).toBe(true);
    expect(app.enabled("id:approve:itm_long")).toBe(true);
  };

  assertFallbackVerified();

  // Closing the split widens the pane without re-firing onTextLayout for unchanged short lines.
  await app.press("id:split-hide");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.wait(2000);
  assertFallbackVerified();

  // Reopening the split narrows back to 694pt; approval must remain verified and approvable.
  await app.press("id:toggle-split");
  await app.waitFor("id:split-pane");
  await app.wait(2000);
  assertFallbackVerified();

  await app.press("id:approve:itm_long");
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("itm_long:approve_once");
});

test("fallback lines mode stays fail-closed when chunk measurement collapses after closing the split", async () => {
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1438, height: 900, clock: {},
    host: { params: { lines: "31", right: "child", fault: "single-blank-then-zero-on-resize", watchdog: "80" } },
    storage: { "bosun.split.layouts": dockedChildLayout },
  });

  await app.waitFor("id:split-pane >> id:split-timeline");
  await app.waitFor("id:command-toggle:itm_long");
  await app.press("id:command-toggle:itm_long");
  await app.waitFor("id:full-command:itm_long:fallback");
  await app.wait(2000);
  expect(app.enabled("id:approve:itm_long")).toBe(true);

  // Closing the split triggers zero-height measurement for chunks: cached pre-resize metrics must NOT unlock.
  await app.press("id:split-hide");
  await app.waitFor("id:split-pane", { state: "gone" });
  await app.wait(2000);
  await app.waitFor("id:full-command:itm_long:unverified");
  expect(app.enabled("id:approve:itm_long")).toBe(false);
  await expect(app.press("id:approve:itm_long")).rejects.toMatchObject(locked);
  expect(approveLog(app)).toBe("");

  // Declining remains usable even when rendering cannot be verified after resize.
  await app.press("id:decline:itm_long");
  await app.waitFor("id:receipt-toggle:itm_long");
  expect(approveLog(app)).toBe("itm_long:decline");
});

test("fully visible wrapped child approval unlocks only after its complete command is revealed", async () => {
  const docked = JSON.parse(dockedChildLayout);
  docked["t-pay"].width = 400;
  const app = await open("./testing/ApprovalReadabilityApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    host: { params: { right: "child", wrappedChild: "1" } },
    storage: { "bosun.split.layouts": JSON.stringify(docked) },
  });
  const card = "id:split-pane";
  const approve = `${card} >> id:approve:itm_right_child`;
  const command = `${card} >> id:full-command:itm_right_child`;
  const toggle = `${card} >> id:command-toggle:itm_right_child`;
  await app.waitFor(approve);
  await app.wait(1400);
  await expect(app.press(approve)).rejects.toMatchObject(locked);
  expect(approveLog(app)).toBe("");
  expect(app.shows(`${card} >> id:command-hidden:itm_right_child`)).toBe(true);

  await app.press(toggle);
  await app.waitFor(`${toggle} >> text:收起`);
  await app.waitFor(`${command} >> label:/marker[.]txt'/`);
  await app.waitFor(`${command} >> label:/fixture-tail/`);
  await app.wait(2000);
  expect(app.shows(`${command}:unverified`)).toBe(false);
  expect(app.enabled(approve)).toBe(true);
  await app.press(toggle);
  await app.wait(1000);
  await expect(app.press(approve)).rejects.toMatchObject(locked);
  expect(approveLog(app)).toBe("");

  await app.press(toggle);
  await app.waitFor(command);
  await app.wait(1000);
  await app.press(approve);
  await app.waitFor(`${card} >> id:approval:itm_right_child >> text:你批准了`);
  expect(approveLog(app)).toBe("itm_right_child:approve_once");
});
