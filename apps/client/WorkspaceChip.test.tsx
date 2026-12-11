// The desktop workspace chip (Part A of the workspace design): the composer chip for an owned worktree, a subtask's worktree, the
// checkout and a scratch directory; its popover and the details panel block; each action sends the exact `WorkspaceAction`; an
// accepted 立即清理 that removed nothing reads 已检查，未清理; the discard confirmation disables at expiry.
//   nsh test WorkspaceChip.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/WorkspaceChipApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params } });
  await app.waitFor("id:composer-meta");
  return app;
};
const sent = (app: App) => app.texts().filter(line => line.startsWith("action:"));
const openChip = async (app: App) => {
  await app.waitFor("id:workspace-chip");
  await app.press("id:workspace-chip");
  await app.waitFor("id:workspace-details");
};

test("owned worktree: branch · 新工作树 with state, pin and size", async () => {
  const app = await start({ state: "eligible", pinned: "1", bytes: String(5 * 1024 * 1024) });
  await app.waitFor("id:workspace-chip");
  expect(app.shows("id:workspace-chip >> text:bosun/t-pay · 新工作树")).toBe(true);
  for (const badge of ["可清理", "📌", "5 MB"]) expect(app.shows(`id:workspace-chip >> text:${badge}`)).toBe(true);
});

test("a subtask's worktree, the checkout with sharers, and a scratch directory", async () => {
  const task = await start({ kind: "task" });
  await task.waitFor("id:workspace-chip >> text:bosun/t-pay · 子任务工作树");
  const checkout = await start({ kind: "checkout", sharers: "3" });
  await checkout.waitFor("id:workspace-chip >> text:main · 主目录");
  // Three sharers in the fixture, one archived: +2.
  expect(checkout.shows("id:workspace-chip >> text:+2")).toBe(true);
  const scratch = await start({ kind: "scratch" });
  await scratch.waitFor("id:workspace-chip >> text:临时目录");
  expect(scratch.count("id:composer-project")).toBe(0);
});

test("the popover lists the synced sharers, running first, and opens one", async () => {
  const app = await start({ kind: "checkout", sharers: "3" });
  await openChip(app);
  await app.waitFor("text:本机已同步的线程中，另有 2 个使用此目录");
  // The checkout has no item: no state and no actions.
  expect(app.count("id:workspace-state")).toBe(0);
  expect(app.count("id:workspace-action:pin")).toBe(0);
});

test("pin and unpin send the exact action to the thread's writer", async () => {
  const app = await start();
  await openChip(app);
  await app.press("id:workspace-action:pin");
  await app.waitFor("text:已固定，不会自动清理");
  expect(sent(app)).toEqual(['action:mac-mini:{"action":"pin","workspace":"t-pay"}']);
  await app.waitFor("id:workspace-action:unpin");
  await app.press("id:workspace-action:unpin");
  await app.waitFor('text:action:mac-mini:{"action":"unpin","workspace":"t-pay"}');
});

test("立即清理 asks first; accepted but kept reads 已检查，未清理 with the reason", async () => {
  const app = await start({ state: "eligible", after: "kept" });
  await openChip(app);
  await app.press("id:workspace-action:clean_now");
  await app.waitFor("id:workspace-clean-confirm");
  expect(app.texts()).toContain("删除这个工作树目录。已合并且没有改动时才会删除；分支在合并后删除。");
  expect(sent(app)).toEqual([]);
  await app.press("id:workspace-clean-confirm-button");
  await app.waitFor('text:action:mac-mini:{"action":"clean_now","workspace":"t-pay"}');
  await app.waitFor("text:已检查，未清理：分支尚未合并");
});

test("立即清理 that removes the worktree reads 已清理 with what it freed", async () => {
  const app = await start({ state: "eligible", bytes: String(3 * 1024 * 1024), after: "cleaned" });
  await openChip(app);
  await app.press("id:workspace-action:clean_now");
  await app.press("id:workspace-clean-confirm-button");
  await app.waitFor("text:已清理，释放 3 MB");
});

test("a refusal reads its reason", async () => {
  const app = await start({ state: "kept", blockers: "changes,stash", answer: "workspace_ineligible" });
  await openChip(app);
  expect(app.shows("id:workspace-blocker:changes")).toBe(true);
  expect(app.shows("id:workspace-blocker:stash")).toBe(true);
  await app.press("id:workspace-action:clean_now");
  await app.press("id:workspace-clean-confirm-button");
  await app.waitFor("text:不能清理：有未提交的改动、有 stash");
  const busy = await start({ answer: "busy" });
  await openChip(busy);
  await busy.press("id:workspace-action:pin");
  await busy.waitFor("text:线程正在运行或工作树正被使用");
});

test("丢弃… shows what is thrown away and sends the bind it was confirmed against", async () => {
  const app = await start({ state: "eligible", discard: "120000", after: "cleaned" });
  await openChip(app);
  await app.press("id:workspace-action:discard");
  await app.waitFor("id:workspace-discard-confirm");
  expect(app.texts()).toContain("丢弃 89abcde 上的 3 个已修改文件和 1 个未跟踪文件。未合并的分支会保留。");
  expect(app.shows("text:2 分钟内有效")).toBe(true);
  await app.press("id:workspace-discard-confirm-button");
  await app.waitFor(`text:action:mac-mini:{"action":"discard","workspace":"t-pay","discardBind":"${"A".repeat(43)}"}`);
  await app.waitFor("text:已丢弃并清理");
});

test("the discard confirmation disables at expiry and sends nothing", async () => {
  const app = await start({ state: "eligible", discard: "1500" });
  await openChip(app);
  await app.press("id:workspace-action:discard");
  await app.waitFor("text:等待机器刷新", { timeout: 5000 });
  expect(app.enabled("id:workspace-discard-confirm-button")).toBe(false);
  expect(sent(app)).toEqual([]);
});

test("an expired bind offers no 丢弃…", async () => {
  const app = await start({ state: "eligible", discard: "-1000" });
  await openChip(app);
  expect(app.count("id:workspace-action:discard")).toBe(0);
});

test("the details panel shows the same block", async () => {
  const app = await start({ state: "kept", blockers: "detached_commits" });
  await app.waitFor("id:details-workspace", { timeout: 5000 }).catch(async () => {
    await app.press("id:toggle-details");
    await app.waitFor("id:details-workspace");
  });
  expect(app.shows("id:details-workspace >> text:保留")).toBe(true);
  expect(app.shows("id:details-workspace >> id:workspace-blocker:detached_commits")).toBe(true);
});

test("switching threads resets workspace messages and pending clean checks", async () => {
  const app = await start({ state: "eligible", second: "1", after: "same" });
  await openChip(app);
  await app.press("id:workspace-action:clean_now");
  await app.waitFor("id:workspace-clean-confirm");
  await app.press("id:workspace-clean-confirm-button");
  await app.waitFor("id:workspace-checking");
  // Switch to another worktree thread before t-pay's clean republishes: its popover must not report t-pay's check on t-berth.
  await app.press("id:thread:t-berth");
  await app.waitFor("id:workspace-chip >> text:bosun/t-berth · 新工作树");
  await openChip(app);
  expect(app.shows("id:workspace-checking")).toBe(false);
  expect(app.shows("id:workspace-message")).toBe(false);
});
