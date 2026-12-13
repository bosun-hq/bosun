// End-to-end headless UI tests for high-volume sidebar task organization:
// ticket badges, multi-machine project merging, collapsed status summaries, per-group folding, in-place filtering,
// machine & status & group-by switching, retained 待验收 review state, one-click ✓ completion, and 新建待做.
//   nsh test SidebarTasks.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./testing/SidebarTasksApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:sidebar-filter-bar");
  await app.waitFor("id:group:project:bosun");
  return app;
};

test("merges multi-machine project, shows ticket badges, status summaries, and folds older idle tasks", async () => {
  const app = await start();
  // `bosun` spans Mac Studio and dev-vm: merged into one group with both machines in header and machine on rows.
  expect(app.shows("id:group:project:bosun")).toBe(true);
  expect(app.shows("id:group-machine:project:bosun >> text:/dev-vm.*Mac Studio|Mac Studio.*dev-vm/")).toBe(true);
  // Summary counts appear on the group header even before collapsing, and remain when collapsed.
  expect(app.shows("id:group-counts:project:bosun >> text:1等")).toBe(true);
  expect(app.shows("id:group-counts:project:bosun >> text:1跑")).toBe(true);
  expect(app.shows("id:group-counts:project:bosun >> text:1验")).toBe(true);
  expect(app.shows("id:group-counts:project:bosun >> text:1待")).toBe(true);
  // Ticket badges are extracted from title, branch, and explicit metadata without duplicating the key in the title.
  expect(app.shows("id:ticket:thread:t-wait >> text:BOS-412")).toBe(true);
  expect(app.shows("id:thread:t-wait >> text:侧栏筛选与分组")).toBe(true);
  expect(app.shows("id:ticket:thread:t-rev >> text:BOS-421")).toBe(true);
  expect(app.shows("id:ticket:thread:t-todo >> text:BOS-425")).toBe(true);
  // Older idle threads past the default cap fold under `还有 N 个较早任务`.
  expect(app.shows("id:group-more:project:bosun")).toBe(true);
  expect(app.shows("id:thread:t-old-4")).toBe(false);
  await app.press("id:group-more:project:bosun");
  await app.waitFor("id:thread:t-old-4");
});

test("in-place filter searches by ticket, branch, and machine without closing on thread selection", async () => {
  const app = await start();
  await app.type("id:sidebar-filter-input", "421");
  expect(app.shows("id:thread:t-rev")).toBe(true);
  expect(app.shows("id:thread:t-wait")).toBe(false);
  // Selecting the matching thread keeps the filter active so you can work through a filtered batch.
  await app.press("id:thread:t-rev");
  await app.waitFor("id:topbar >> text:修复 worktree 自动清理");
  expect(app.value("id:sidebar-filter-input")).toBe("421");
  expect(app.shows("id:thread:t-rev")).toBe(true);
  // Glancing at a new_result thread keeps it in 待验收 until completed.
  expect(app.shows("id:thread:t-rev >> text:待验收")).toBe(true);
  await app.press("id:sidebar-filter-clear");
  expect(app.shows("id:thread:t-wait")).toBe(true);
});

test("machine filter, status pills, and group-by switcher (按项目 / 按机器 / 按状态) work together via the options popover and active chips", async () => {
  const app = await start();
  // Sidebar keeps a single filter input; the global ⌘K input lives in its dialog.
  expect(app.shows("id:sidebar-filter-input")).toBe(true);
  expect(app.shows("id:search")).toBe(false);
  expect(app.shows("id:sidebar-active-filters")).toBe(false);
  expect(app.shows("id:sidebar-filter-options-dot")).toBe(false);

  // Filter to dev-vm via the sliders options popover.
  await app.press("id:sidebar-filter-options");
  await app.waitFor("id:sidebar-machine-choice:dev-vm");
  await app.press("id:sidebar-machine-choice:dev-vm");
  expect(app.shows("id:thread:t-wait")).toBe(true);
  expect(app.shows("id:thread:t-rev")).toBe(true);
  expect(app.shows("id:thread:t-run")).toBe(false);
  expect(app.shows("id:thread:t-billing")).toBe(false);
  expect(app.shows("id:sidebar-filter-options-dot")).toBe(true);
  expect(app.shows("id:sidebar-active-machine-chip >> text:dev-vm")).toBe(true);

  // Clear machine back to all via the removable active chip and filter by 待做.
  await app.press("id:sidebar-active-machine-chip");
  expect(app.shows("id:sidebar-active-filters")).toBe(false);
  expect(app.shows("id:sidebar-filter-options-dot")).toBe(false);
  await app.press("id:sidebar-status:todo");
  expect(app.shows("id:thread:t-todo")).toBe(true);
  expect(app.shows("id:thread:t-run")).toBe(false);

  // Switch back to all and group by status via the options popover.
  await app.press("id:sidebar-status:all");
  await app.press("id:sidebar-filter-options");
  await app.waitFor("id:sidebar-group-mode:status");
  await app.press("id:sidebar-group-mode:status");
  await app.waitFor("id:group:status:waiting");
  expect(app.shows("id:group:status:review")).toBe(true);
  expect(app.shows("id:group:status:running")).toBe(true);
  expect(app.shows("id:group:status:todo")).toBe(true);
  expect(app.shows("id:sidebar-active-group-chip >> text:按状态")).toBe(true);

  // Group by machine, then reset grouping back to default project mode via the active chip.
  await app.press("id:sidebar-filter-options");
  await app.waitFor("id:sidebar-group-mode:machine");
  await app.press("id:sidebar-group-mode:machine");
  await app.waitFor("id:group:machine:dev-vm");
  expect(app.shows("id:group:machine:mac-studio")).toBe(true);
  expect(app.shows("id:group:machine:mbp")).toBe(true);
  expect(app.shows("id:sidebar-active-group-chip >> text:按机器")).toBe(true);

  await app.press("id:sidebar-active-group-chip");
  await app.waitFor("id:group:project:bosun");
  expect(app.shows("id:sidebar-active-filters")).toBe(false);
});

test("quick ✓ complete archives the task, and rename dialog edits both ticket and title", async () => {
  const app = await start();
  await app.hover("id:thread:t-todo");
  await app.waitFor("id:thread-menu:t-todo");
  await app.press("id:thread-menu:t-todo");
  await app.press("id:thread-menu-rename:t-todo");
  await app.waitFor("id:thread-ticket-input");
  await app.clear("id:thread-ticket-input");
  await app.type("id:thread-ticket-input", "BOS-999");
  await app.clear("id:thread-rename-input");
  await app.type("id:thread-rename-input", "更新后的移动端筛选");
  await app.press("id:thread-rename-save");
  await app.waitFor("id:ticket:thread:t-todo >> text:BOS-999");
  expect(app.shows("id:thread:t-todo >> text:更新后的移动端筛选")).toBe(true);

  // One-click ✓ marks done and archives out of the active sidebar.
  await app.hover("id:thread:t-todo");
  await app.waitFor("id:thread-complete:t-todo");
  await app.press("id:thread-complete:t-todo");
  await app.waitFor("id:archived-toggle");
  expect(app.shows("id:thread:t-todo")).toBe(false);
});

test("new thread view lets the user park a ticket as 待做 without starting an agent run", async () => {
  const app = await start();
  await app.press("id:new-thread");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("mod+1");
  await app.waitFor("id:project-picker", { state: "gone" });
  await app.type("id:new-thread-input", "https://example.test/issue/BOS-501/bulk-archive-completed-tasks");
  await app.waitFor("id:save-todo-thread");
  await app.press("id:save-todo-thread");
  await app.waitFor("id:ticket:thread:t-created-1 >> text:BOS-501");
  expect(app.shows("id:thread:t-created-1 >> text:bulk archive completed tasks")).toBe(true);
  expect(app.shows("id:thread:t-created-1 >> text:待做")).toBe(true);
});
