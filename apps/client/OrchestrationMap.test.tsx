// The 任务 view's 编排图 (ui/OrchestrationMap.tsx) on the production app shell over synthetic data (testing/OrchestrationMapApp.tsx):
// the 列表 / 编排图 switch, the header, the root picker, the default selection and the lit path, arrow keys between tiles, and the
// details panel's actions, which are the board row's own and reach the same store commands (asserted on the fixture's port calls).
// Headless: `nsh test OrchestrationMap.test.tsx`. The graph itself is tests/client-orchestration-map (root `bun test`).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/OrchestrationMapApp.tsx", { platform: "macos", width: 1440, height: 1200, clock: {}, host: { params } });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-view-switch");
  return app;
};

const toMap = async (app: App) => {
  await app.press("id:task-view-map");
  await app.waitFor("id:task-map-view");
};

const node = (handle: string) => `id:task-map-node:${handle}`;
const calls = (app: App) => app.texts().find((text) => /^(cancel|reopen|retry|approve_once|decline) /.test(text)) ?? "";
const tint = (app: App, handle: string) => String(app.viewStyle(node(handle))?.backgroundColor ?? "");

test("列表 stays the default; 编排图 is one press away and the choice holds for the window", async () => {
  const app = await start();
  expect(app.shows("id:task-group-pending")).toBe(true);
  expect(app.shows("id:task-map-view")).toBe(false);
  await toMap(app);
  expect(app.shows("id:task-map")).toBe(true);
  // Leaving 任务 and coming back keeps 编排图.
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-map-view");
  await app.press("id:task-view-list");
  await app.waitFor("id:task-group-pending");
});

test("the header names the root, counts tasks and machines, and says how many wait for you", async () => {
  const app = await start({ map: "1" });
  await app.waitFor("id:task-map-header");
  expect(app.shows("text:10 个任务 · 3 台机器")).toBe(true);
  expect(app.shows("id:task-map-needs-you")).toBe(true);
  // One node per task, the child thread's tasks included, and the lead.
  for (const handle of ["lead:t-pay", "t-pay:tsk_scan", "t-pay:tsk_verify", "t-pay:tsk_report", "t-map-scan:tsk_scan_east", "t-map-scan:tsk_scan_west"]) {
    expect(app.shows(node(handle))).toBe(true);
  }
  // The tile says what the board says.
  expect(app.shows(`id:task-map-node-state:t-pay:tsk_question >> text:等你回复`)).toBe(true);
  expect(app.shows("id:task-map-node-needs:t-pay:tsk_approve")).toBe(true);
  expect(app.shows("id:task-map-node-offline:t-pay:tsk_offline")).toBe(true);
});

test("two orchestrations get a picker; one does not", async () => {
  const app = await start({ map: "1" });
  await app.waitFor("id:task-map-roots");
  await app.press("id:task-map-root:t-berth");
  await app.waitFor(node("t-berth:tsk_berth_tests"));
  expect(app.shows(node("t-pay:tsk_scan"))).toBe(false);
  const single = await start({ map: "1", single: "1" });
  await single.waitFor("id:task-map-header");
  expect(single.shows("id:task-map-roots")).toBe(false);
});

test("the map opens on what needs you, and a selection lights its path only", async () => {
  const app = await start({ map: "1" });
  await app.waitFor("id:task-map-details:t-pay:tsk_question");
  await app.press(node("t-pay:tsk_verify"));
  await app.waitFor("id:task-map-details:t-pay:tsk_verify");
  const lit = tint(app, "t-pay:tsk_verify");
  // Upstream (build, scan, the lead) and downstream (report) take the accent; a task off the path does not.
  for (const handle of ["t-pay:tsk_build", "t-pay:tsk_scan", "t-pay:tsk_report", "lead:t-pay"]) expect(tint(app, handle)).toBe(lit);
  expect(tint(app, "t-pay:tsk_approve")).not.toBe(lit);
  expect(tint(app, "t-map-scan:tsk_scan_east")).not.toBe(lit);
  // The details list what it waits on, what waits on it and who sent it; each entry selects that node.
  expect(app.shows("id:task-map-after:t-pay:tsk_build")).toBe(true);
  expect(app.shows("id:task-map-before:t-pay:tsk_report")).toBe(true);
  expect(app.shows("id:task-map-from:lead:t-pay")).toBe(true);
  await app.press("id:task-map-before:t-pay:tsk_report");
  await app.waitFor("id:task-map-details:t-pay:tsk_report");
});

test("arrow keys move the selection between tiles", async () => {
  const app = await start({ map: "1" });
  await app.press(node("t-pay:tsk_verify"));
  await app.waitFor("id:task-map-details:t-pay:tsk_verify");
  await app.keyboard.press("right");
  await app.waitFor("id:task-map-details:t-pay:tsk_report");
  await app.keyboard.press("left");
  await app.waitFor("id:task-map-details:t-pay:tsk_verify");
});

test("the details panel's actions are the board row's, through the same store commands", async () => {
  const app = await start({ map: "1" });
  await app.press(node("t-pay:tsk_report"));
  await app.waitFor("id:task-cancel:t-pay:tsk_report");
  await app.press("id:task-cancel:t-pay:tsk_report");
  await app.waitUntil(() => calls(app) === "cancel t-pay tsk_report tsk_report.a1");
  // A child's approval goes through the same review: shown in full, off for the dwell, then signed once.
  await app.press(node("t-pay:tsk_approve"));
  await app.waitFor("id:approve:task:t-pay:tsk_approve");
  expect(app.shows("id:command:task:t-pay:tsk_approve >> text:/pytest .*test_migration/")).toBe(true);
  await expect(app.press("id:approve:task:t-pay:tsk_approve")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.wait(2000);
  await app.press("id:approve:task:t-pay:tsk_approve");
  await app.waitFor("text:/approve_once t-pay m_approve itm_ap bind_ap/");
  // A task with a verified child thread offers it.
  await app.press(node("t-pay:tsk_scan"));
  await app.waitFor("id:task-child:t-pay:tsk_scan");
});

test("打开会话 on the lead opens its thread", async () => {
  const app = await start({ map: "1" });
  await app.press(node("lead:t-pay"));
  await app.press("id:task-map-open-lead");
  await app.waitFor("text:/^thread:.*t-pay$/");
  expect(app.shows("id:task-map-view")).toBe(false);
});

test("no orchestration: one quiet line", async () => {
  const app = await start({ map: "1", empty: "1" });
  await app.waitFor("id:task-map-empty");
  expect(app.shows("text:/还没有跨机器任务/")).toBe(true);
});

test("⌘⇧M switches between 列表 and 编排图", async () => {
  const app = await start();
  await app.keyboard.press("mod+shift+m");
  await app.waitFor("id:task-map-view");
  await app.keyboard.press("mod+shift+m");
  await app.waitFor("id:task-group-pending");
});

test("会话关系 of a thread in an orchestration opens the 编排图 at that thread's node", async () => {
  const app = await start({ map: "1" });
  await app.press(node("lead:t-pay"));
  await app.press("id:task-map-open-lead");
  await app.waitFor("id:toggle-details");
  await app.press("id:toggle-details");
  await app.waitFor("id:open-orchestration-map");
  await app.press("id:open-orchestration-map");
  await app.waitFor("id:task-map-details:lead:t-pay");
});
