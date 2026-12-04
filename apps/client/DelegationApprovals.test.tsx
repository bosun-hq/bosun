// One delegation raises two spawn_task approvals on the same thread (Codex's own consent, and the daemon's task
// authorization). They cannot be proven to be one decision, so each keeps its own card and signature, titled by whose
// decision it is, in the open card and in the queue row. Headless: `nsh test DelegationApprovals.test.tsx`.
import { expect, open, test } from "nsh/test";
import { show } from "./testing/approvalQueue";

const start = async () => {
  const app = await open("./testing/DelegationApprovalsApp.tsx", { platform: "macos", width: 900, height: 1200, clock: {} });
  await app.waitFor("id:approval:itm_native");
  await app.wait(2000);
  return app;
};

test("the two spawn_task approvals are two titled cards, counted as two", async () => {
  const app = await start();
  // The oldest is open, the other waits as a row; each says whose decision it is.
  expect(app.shows("id:approval:itm_native >> text:Codex 请求派发子任务")).toBe(true);
  expect(app.shows("id:approval-queued:itm_daemon >> text:Bosun 子任务授权")).toBe(true);
  expect(app.texts()).toContain("还有 1 个在等你");
  expect(app.count("id:approve:itm_native")).toBe(1);
  expect(app.count("id:approve:itm_daemon")).toBe(0);
  await show(app, "itm_daemon");
  expect(app.shows("id:approval:itm_daemon >> text:Bosun 子任务授权")).toBe(true);
  expect(app.count("id:approve:itm_native")).toBe(0);
  expect(app.shows("id:approval-queued:itm_native >> text:Codex 请求派发子任务")).toBe(true);
  expect(app.texts()).toContain("还有 1 个在等你");
});

test("deciding one leaves the other waiting, with its own title", async () => {
  const app = await start();
  await app.press("id:approve:itm_native");
  await app.waitFor("id:approval:itm_native >> text:你批准了");
  await app.waitFor("id:approve:itm_daemon");
  expect(app.shows("id:approval:itm_daemon >> text:Bosun 子任务授权")).toBe(true);
  expect(app.shows("id:approval:itm_native >> text:Codex 请求派发子任务")).toBe(true);
});
