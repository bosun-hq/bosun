// The approval card and tool-call rows of a live thread (Desktop-Interactions · 审批): machine, tool and
// target filled, no raw English reason, one card per request that becomes one quiet receipt row once decided
// ("你批准了 [读取 README.md]"), no device id, scopes only when the record offers them. Several waiting requests are one
// open card and a row for each other. Headless: `nsh test ApprovalCards.test.tsx`.
import { expect, open, test } from "nsh/test";
import { show } from "./testing/approvalQueue";

const start = async () => {
  const app = await open("./testing/ApprovalRowsApp.tsx", { platform: "macos", width: 900, height: 2400, clock: {} });
  await app.waitFor("id:approval:itm_ap1");
  await app.wait(2000);
  return app;
};

test("a file read approval names the machine, the tool and the file, with no raw English reason", async () => {
  const app = await start();
  expect(app.shows("id:approval:itm_ap1 >> text:/需要批准 · Mac mini/")).toBe(true);
  expect(app.shows("id:approval:itm_ap1 >> text:读取 README.md")).toBe(true);
  expect(app.shows("id:tool-args:itm_ap1 >> text:/demo.README/")).toBe(true);
  await show(app, "itm_ap2");
  expect(app.shows("id:tool-args:itm_ap2 >> text:/demo.math/")).toBe(true);
  // A command approval shows the command line and the project it runs in, never an absolute path.
  await show(app, "itm_ap3");
  expect(app.shows("id:approval:itm_ap3 >> text:git log --oneline")).toBe(true);
  expect(app.shows("id:approval:itm_ap3 >> text:想在 pay-gateway 执行")).toBe(true);
  // The daemon sends the working directory relative to the project; one outside the project stays as it is.
  await show(app, "itm_ap5");
  expect(app.shows("id:approval:itm_ap5 >> text:想在 pay-gateway/scripts 执行")).toBe(true);
  await show(app, "itm_ap8");
  expect(app.shows("id:approval:itm_ap8 >> text:想在 /etc/nginx 执行")).toBe(true);
  const text = app.texts().join("\n");
  expect(text).not.toContain("Bosun requires approval");
  expect(text).not.toContain("原因：");
  expect(text).not.toContain("想在 /work");
});

test("a lone call is its own row and names the read, not the raw tool id", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  expect(text).toContain("读取 README.md");
  expect(text).not.toContain("工作记录");
  expect(text).not.toContain("claude.Read");
});

test("a decided approval is one quiet receipt row that names no device id; the waiting ones are the only cards", async () => {
  const app = await start();
  // "已批准 [读取 README.md]" with the shield, the tool chip and the time: this record names a device id the client cannot
  // vouch for (not its own, not one its source names), so it does not say 你; the device is in the details, not the row.
  expect(app.shows("id:approval:itm_ap6 >> text:已批准")).toBe(true);
  expect(app.shows("id:approval:itm_ap6 >> text:读取 README.md")).toBe(true);
  expect(app.shows("id:approval:itm_ap7 >> text:策略拒绝了")).toBe(true);
  expect(app.shows("id:approval:itm_ap7 >> text:新建 math.test.ts +1 −0")).toBe(true);
  expect(app.count("id:receipt-time:itm_ap6")).toBe(1);
  expect(app.count("id:receipt-details:itm_ap6")).toBe(0);
  await app.press("id:receipt-toggle:itm_ap6");
  expect(app.shows("id:receipt-details:itm_ap6 >> text:/由另一台设备批准/")).toBe(true);
  await app.press("id:receipt-toggle:itm_ap7");
  expect(app.shows("id:receipt-details:itm_ap7 >> text:/由策略拒绝/")).toBe(true);
  const text = app.texts().join("\n");
  expect(text).not.toMatch(/dev_[a-z0-9]{6,}/);
  expect(app.count("id:approve:itm_ap6")).toBe(0);
  expect(app.count("id:approve:itm_ap7")).toBe(0);
  expect(app.count("id:approve:itm_ap1")).toBe(1);
});

test("a receipt opens lazily: its details and the exact action mount only when the chevron is pressed, and close again", async () => {
  const app = await start();
  expect(app.count("id:receipt-action:itm_ap6")).toBe(0);
  await app.press("id:receipt-toggle:itm_ap6");
  expect(app.count("id:receipt-action:itm_ap6")).toBe(1);
  await app.press("id:receipt-toggle:itm_ap6");
  expect(app.count("id:receipt-details:itm_ap6")).toBe(0);
  // A file change shows the patch it was about, in the details.
  await app.press("id:receipt-toggle:itm_ap7");
  expect(app.shows("id:receipt-action:itm_ap7 >> text:math.test.ts")).toBe(true);
});

test("withdrawn broker approvals are a quiet 已取消 receipt with the reason inside, and offer no choices", async () => {
  const app = await start();
  for (const [reason, explanation] of [
    ["turn_ended", "发起审批的运行已结束，请求已撤回"],
    ["aborted", "委派工具调用已结束，审批请求已撤回"],
  ]) {
    const id = `itm_spawn_${reason}`;
    expect(app.shows(`id:approval:${id} >> text:Bosun 子任务授权`)).toBe(true);
    expect(app.shows(`id:approval:${id} >> text:的请求已取消`)).toBe(true);
    expect(app.count(`id:receipt-lead:${id}`)).toBe(0);
    expect(app.texts()).not.toContain(explanation);
    await app.press(`id:receipt-toggle:${id}`);
    expect(app.shows(`id:approval:${id} >> text:${explanation}`)).toBe(true);
    expect(app.count(`id:approve:${id}`)).toBe(0);
    expect(app.count(`id:decline:${id}`)).toBe(0);
  }
});

test("a file edit approval names the action and target with its counts and diff; scopes appear only when offered", async () => {
  const app = await start();
  await show(app, "itm_ap4");
  expect(app.shows("id:approval:itm_ap4 >> text:编辑 math.ts")).toBe(true);
  expect(app.shows("id:approval-counts:itm_ap4")).toBe(true);
  expect(app.texts()).toContain("+2 −1");
  expect(app.shows("id:approval-diff:itm_ap4")).toBe(true);
  // One always-present dropdown (允许更多) holds every offered scope plus 本线程不再询问; there are no separate buttons.
  expect(app.count("id:allow-menu:itm_ap4")).toBe(1);
  expect(app.shows("id:allow-menu:itm_ap4 >> text:允许更多")).toBe(true);
  expect(app.count("id:allow-session:itm_ap4")).toBe(0);
  expect(app.count("id:allow-machine:itm_ap4")).toBe(0);
  expect(app.texts()).not.toContain("本会话始终允许");
  await app.wait(2000);
  await app.press("id:allow-menu:itm_ap4");
  expect(app.count("id:scope:itm_ap4:session")).toBe(1);
  // The record lists project and machine for the edit, so its rule can be remembered; a registered MCP tool offers its own.
  expect(app.count("id:scope:itm_ap4:project")).toBe(1);
  expect(app.count("id:scope:itm_ap4:machine")).toBe(1);
  expect(app.shows("id:scope:itm_ap4:project >> text:本项目总是允许")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.count("id:scope:itm_ap4:session")).toBe(0);
  await show(app, "itm_ap9");
  await app.press("id:allow-menu:itm_ap9");
  expect(app.count("id:scope:itm_ap9:session")).toBe(1);
  expect(app.count("id:scope:itm_ap9:machine")).toBe(1);
  expect(app.count("id:scope:itm_ap9:project")).toBe(0);
  expect(app.texts()).not.toContain("始终允许此类");
  await app.keyboard.press("escape");
  // Once-only Read approvals still show 允许更多 with 本线程不再询问, but offer 0 remembered scope items.
  await show(app, "itm_ap1");
  expect(app.count("id:allow-menu:itm_ap1")).toBe(1);
  await app.press("id:allow-menu:itm_ap1");
  expect(app.count("id:scope:itm_ap1:session")).toBe(0);
  expect(app.count("id:scope:itm_ap1:project")).toBe(0);
  expect(app.count("id:scope:itm_ap1:machine")).toBe(0);
  expect(app.count("id:allow-full-access:itm_ap1")).toBe(1);
  await app.keyboard.press("escape");
});

test("a remembered project or machine scope shows the exact bound action and waits for 确认 before the signed approval is sent with the offered scope", async () => {
  const app = await start();
  await show(app, "itm_ap4");
  await app.wait(2000);
  await app.press("id:allow-menu:itm_ap4");
  await app.press("id:scope:itm_ap4:project");
  expect(app.count("id:pattern-input:itm_ap4")).toBe(0);
  expect(app.texts()).toContain("将记住这一个精确操作：编辑 math.ts · 范围：此项目");
  expect(app.count("id:approve:itm_ap4")).toBe(1);
  await app.press("id:remember-scope:itm_ap4:machine");
  await app.wait(350);
  // The confirmation has only just opened: its button waits out the press delay first.
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_ap4");
  // The receipt says the answer was remembered, and for where: 始终, not 本会话 and not a plain once.
  await app.waitFor("id:approval:itm_ap4 >> text:你批准了");
  expect(app.shows("id:approval:itm_ap4 >> text:编辑 math.ts +2 −1")).toBe(true);
  expect(app.shows("id:approval:itm_ap4 >> text:（始终 · 这台机器）")).toBe(true);
});

test("a long command is cut to six lines, with optional 展开 while 批准一次 stays clickable", async () => {
  const app = await start();
  await show(app, "itm_ap5");
  await app.wait(2000);
  // The preview is clamped at 6 lines with remaining-line cue and optional toggle; 批准一次 remains immediately clickable!
  expect(app.count("id:command-toggle:itm_ap5")).toBe(1);
  expect(app.shows("id:command-toggle:itm_ap5 >> text:展开")).toBe(true);
  expect(app.shows("id:command-hidden:itm_ap5")).toBe(true);
  expect(app.texts()).toContain("还有 1 行未显示");
  expect(app.enabled("id:approve:itm_ap5")).toBe(true);
  await app.press("id:command-toggle:itm_ap5");
  expect(app.texts().join("\n")).toContain("echo seven-hidden-line");
  expect(app.shows("id:command-toggle:itm_ap5 >> text:收起")).toBe(true);
  await app.press("id:command-toggle:itm_ap5");
  expect(app.shows("id:command-toggle:itm_ap5 >> text:展开")).toBe(true);
  // A one-line command is not clamped: no toggle to show.
  await show(app, "itm_ap3");
  expect(app.shows("id:approval:itm_ap3 >> text:git log --oneline")).toBe(true);
  expect(app.count("id:command-toggle:itm_ap3")).toBe(0);
  await show(app, "itm_ap8");
  expect(app.count("id:command-toggle:itm_ap8")).toBe(0);
});

test("a cancel-only command requires the explicit Stop turn button", async () => {
  const app = await start();
  await show(app, "itm_ap3");
  const stop = "id:stop-turn:itm_ap3";
  expect(app.shows(`${stop} >> text:停止这一轮`)).toBe(true);
  await app.drag("id:approval:itm_ap3 >> text:/需要批准/", { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count("id:approve:itm_ap3:hint") === 0; tabs++) await app.keyboard.press("tab");
  expect(app.count("id:approve:itm_ap3:hint")).toBe(1);
  expect(app.count("id:decline:itm_ap3")).toBe(0);
  expect(app.count(`${stop}:hint`)).toBe(0);
  await app.keyboard.press("backspace");
  await app.keyboard.press("escape");
  expect(app.shows(`${stop} >> text:停止这一轮`)).toBe(true);
  await app.press(stop);
  await app.waitFor("id:approval:itm_ap3 >> text:/的请求已取消/");
  expect(app.shows("id:approval:itm_ap3 >> text:运行 git log --oneline")).toBe(true);
});

test("Esc refuses the command when the card also offers Stop turn", async () => {
  const app = await start();
  await show(app, "itm_ap5");
  expect(app.shows("id:decline:itm_ap5 >> text:拒绝")).toBe(true);
  expect(app.shows("id:stop-turn:itm_ap5 >> text:停止这一轮")).toBe(true);
  await app.drag("id:approval:itm_ap5 >> text:/需要批准/", { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count("id:approve:itm_ap5:hint") === 0; tabs++) await app.keyboard.press("tab");
  expect(app.count("id:decline:itm_ap5:hint")).toBe(1);
  expect(app.count("id:stop-turn:itm_ap5:hint")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitFor("id:approval:itm_ap5 >> text:你拒绝了");
});

test("Reject prefers decline when offered and is hidden when no rejection is offered", async () => {
  const app = await start();
  await show(app, "itm_ap8");
  expect(app.count("id:decline:itm_ap8")).toBe(0);
  await show(app, "itm_ap4");
  await app.wait(2000);
  await app.press("id:decline:itm_ap4");
  await app.waitFor("id:approval:itm_ap4 >> text:你拒绝了");
  await show(app, "itm_ap9");
  await app.wait(2000);
  await app.press("id:decline:itm_ap9");
  await app.waitFor("id:approval:itm_ap9 >> text:你拒绝了");
});

test("an approval displays both new-file patches after a change without a preview", async () => {
  const app = await start();
  await show(app, "itm_multi");
  const card = "id:approval-diff:itm_multi";
  expect(app.shows(`${card} >> text:first-new.txt`)).toBe(true);
  expect(app.shows(`${card} >> text:second-new.txt`)).toBe(true);
  expect(app.shows(`${card} >> text:first proposed line`)).toBe(true);
  expect(app.shows(`${card} >> text:second proposed line`)).toBe(true);
});

test("several waiting approvals are one open card and a row each; 显示 opens another and folds the first", async () => {
  const app = await start();
  // The oldest is open; the other seven wait as rows under "还有 7 个在等你".
  expect(app.count("id:approve:itm_ap1")).toBe(1);
  expect(app.count("id:approval-more:itm_ap1")).toBe(1);
  expect(app.texts()).toContain("还有 7 个在等你");
  for (const id of ["itm_ap2", "itm_ap3", "itm_ap4", "itm_ap5", "itm_ap9", "itm_ap8", "itm_multi"]) {
    expect(app.count(`id:approval-queued:${id}`)).toBe(1);
    expect(app.count(`id:approve:${id}`)).toBe(0);
  }
  // A row says what it is and carries 显示, nothing that decides.
  expect(app.shows("id:approval-queued:itm_ap4 >> text:编辑 math.ts +2 −1")).toBe(true);
  expect(app.count("id:decline:itm_ap4")).toBe(0);
  await app.press("id:approval-show:itm_ap4");
  expect(app.count("id:approve:itm_ap4")).toBe(1);
  expect(app.count("id:approve:itm_ap1")).toBe(0);
  expect(app.count("id:approval-queued:itm_ap1")).toBe(1);
  expect(app.count("id:approval-queued:itm_ap4")).toBe(0);
});

test("when the open approval is decided the oldest waiting one opens, and the count follows", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:approve:itm_ap1");
  await app.waitFor("id:approval:itm_ap1 >> text:你批准了");
  await app.waitFor("id:approve:itm_ap2");
  expect(app.texts()).toContain("还有 6 个在等你");
  expect(app.count("id:approval-queued:itm_ap2")).toBe(0);
});
