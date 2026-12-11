// The phone's workspace (Part A of the workspace design): the header's presence suffix, the 工作区 strip at the top of the 文件
// sheet, the 工作区 sheet and its actions; and the new-thread page's 工作区 pill and sheet. 390x844.
//   nsh test MobileWorkspace.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const phone = { platform: "ios" } as const;

const thread = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/WorkspaceChipApp.tsx", { ...phone, host: { params: { phone: "1", ...params } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  return app;
};
const sent = (app: App) => app.texts().filter(line => line.startsWith("action:"));
const openSheet = async (app: App) => {
  await app.press("id:thread-files");
  await app.waitFor("id:workspace-strip");
  await app.press("id:workspace-strip");
  await app.waitFor("id:workspace-sheet");
};

test("the presence line ends with the branch, and +N when synced threads share the checkout", async () => {
  const owned = await thread();
  await owned.waitFor("id:thread-presence");
  expect(owned.shows("label:/⎇ bosun\\/t-pay$/")).toBe(true);
});

test("the presence line includes the synced thread count", async () => {
  const checkout = await thread({ kind: "checkout", sharers: "3" });
  await checkout.waitFor("label:/⎇ main · \\+2 本机已同步$/");
});

test("the strip in 文件 names the workspace and opens the 工作区 sheet", async () => {
  const app = await thread({ state: "kept", blockers: "changes", bytes: String(2 * 1024 * 1024) });
  await app.press("id:thread-files");
  await app.waitFor("id:workspace-strip");
  expect(app.shows("id:workspace-strip >> text:bosun/t-pay · 新工作树 · 保留")).toBe(true);
  await app.press("id:workspace-strip");
  await app.waitFor("id:workspace-sheet");
  expect(app.shows("id:workspace-sheet-blocker:changes")).toBe(true);
  expect(app.shows("text:/占用 2 MB/")).toBe(true);
});

test("actions are full-width rows and send the exact action", async () => {
  const app = await thread();
  await openSheet(app);
  await app.press("id:workspace-sheet-action:pin");
  await app.waitFor("text:已固定，不会自动清理");
  expect(sent(app)).toEqual(['action:mac-mini:{"action":"pin","workspace":"t-pay"}']);
});

test("文件 opens 工作区 and returns to it after cancel and confirm", async () => {
  const app = await thread({ state: "eligible", after: "kept" });
  await openSheet(app);
  await app.press("id:workspace-sheet-action:clean_now");
  await app.waitFor("id:workspace-clean-sheet");
  await app.press("id:workspace-clean-sheet >> id:choice:cancel");
  await app.waitFor("id:workspace-sheet");
  expect(sent(app)).toEqual([]);
  await app.press("id:workspace-sheet-action:clean_now");
  await app.waitFor("id:workspace-clean-sheet");
  await app.press("id:workspace-clean-sheet >> id:choice:confirm");
  await app.waitFor("id:workspace-sheet");
  await app.waitFor("text:已检查，未清理：分支尚未合并");
  expect(sent(app)).toEqual(['action:mac-mini:{"action":"clean_now","workspace":"t-pay"}']);
});

test("立即清理 confirms in a card sheet; accepted but kept reads 已检查，未清理", async () => {
  const app = await thread({ state: "eligible", after: "kept" });
  await openSheet(app);
  await app.press("id:workspace-sheet-action:clean_now");
  await app.waitFor("id:workspace-clean-sheet");
  expect(sent(app)).toEqual([]);
  await app.press("id:workspace-clean-sheet >> id:choice:cancel");
  await app.waitFor("id:workspace-sheet");
  expect(sent(app)).toEqual([]);
  await app.press("id:workspace-sheet-action:clean_now");
  await app.press("id:workspace-clean-sheet >> id:choice:confirm");
  await app.waitFor('text:action:mac-mini:{"action":"clean_now","workspace":"t-pay"}');
  await app.waitFor("text:已检查，未清理：分支尚未合并");
});

test("丢弃… confirms with what is thrown away and disables at expiry", async () => {
  const app = await thread({ state: "eligible", discard: "4500" });
  await openSheet(app);
  await app.press("id:workspace-sheet-action:discard");
  await app.waitFor("id:workspace-discard-sheet");
  expect(app.texts()).toContain("丢弃 89abcde 上的 3 个已修改文件和 1 个未跟踪文件。未合并的分支会保留。");
  await app.waitFor("id:workspace-discard-sheet >> text:等待机器刷新", { timeout: 8000 });
  expect(app.enabled("id:workspace-discard-sheet >> id:choice:confirm")).toBe(false);
  expect(sent(app)).toEqual([]);
});

const newThread = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-screen");
  if (params.workspace) {
    await app.waitUntil(() => app.shows("id:new-thread-pick") || app.shows("id:new-thread-project"));
    await app.press(app.shows("id:new-thread-pick") ? "id:new-thread-pick" : "id:new-thread-project");
    await app.waitFor("id:project:mac-mini/prj_pay-gateway");
    await app.press("id:project:mac-mini/prj_pay-gateway");
    await app.waitFor("id:new-thread-workspace");
  }
  return app;
};
const created = (app: App): Record<string, unknown> => {
  const raw = app.texts().find((line) => line.startsWith("{") && line.includes("\"machineId\""));
  return raw ? JSON.parse(raw) : {};
};

test("new thread: the pill opens 工作区 with three described rows", async () => {
  const app = await newThread({ workspace: "1" });
  await app.waitFor("id:new-thread-workspace");
  await app.press("id:new-thread-workspace");
  await app.waitFor("id:workspace-choice-sheet");
  for (const line of ["新工作树", "在独立分支 bosun/… 上工作，不影响主目录", "直接在项目目录工作", "临时对话", "不关联项目"]) {
    expect(app.texts().join("\n")).toContain(line);
  }
});

test("new thread: 新工作树 sends workspace worktree", async () => {
  const app = await newThread({ workspace: "1" });
  await app.press("id:new-thread-workspace");
  await app.press("id:choice:worktree");
  await app.type("id:new-thread-input", "in a worktree");
  await app.press("id:send");
  await app.waitUntil(() => created(app).workspace === "worktree");
});

test("new thread: 临时对话 sends a project-less creation", async () => {
  const scratch = await newThread({ workspace: "1" });
  await scratch.press("id:new-thread-workspace");
  await scratch.press("id:choice:scratch");
  await scratch.waitFor("id:new-thread-scratch");
  await scratch.type("id:new-thread-input", "scratch");
  await scratch.press("id:send");
  await scratch.waitUntil(() => created(scratch).projectId === null);
});

test("new thread: without worktrees the row is disabled and says why", async () => {
  const app = await newThread();
  await app.press("id:new-thread-workspace");
  await app.waitFor("id:workspace-choice-sheet");
  expect(app.enabled("id:choice:worktree")).toBe(false);
  expect(app.texts()).toContain("这台机器不支持工作树");
  expect(app.count("id:choice:scratch")).toBe(0);
});
