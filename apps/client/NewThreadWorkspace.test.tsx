// The desktop new-thread page's 工作区 control (Part A of the workspace design): 新工作树 · 主目录 · 临时对话 over the project
// picker, on the live-shaped page whose machine advertises scratch threads. The bodies are those of `threadCreateBody`:
// `{ workspace: "worktree" }`, nothing for 主目录, `projectId: null` for 临时对话. The choice default and memory are unit-tested in
// tests/client-workspaces.
//   nsh test NewThreadWorkspace.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/NewThreadScratchApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:new-thread-view");
  return app;
};
const pickProject = async (app: App) => {
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.press("id:project:mini/prj_pay");
  await app.waitFor("id:new-thread-workspace");
};

test("three segments; 新工作树 is disabled with its reason on a machine without worktrees", async () => {
  const app = await start({ projects: "1" });
  await pickProject(app);
  for (const id of ["worktree", "shared", "scratch"]) expect(app.shows(`id:new-thread-workspace:${id}`)).toBe(true);
  expect(app.enabled("id:new-thread-workspace:worktree")).toBe(false);
  expect(app.shows("id:new-thread-workspace:scratch >> text:临时对话")).toBe(true);
  expect(app.shows("id:new-thread-workspace:shared >> text:主目录")).toBe(true);
});

test("临时对话 is the picker's 无项目 on the same machine and sends a project-less creation", async () => {
  const app = await start({ projects: "1" });
  await pickProject(app);
  await app.press("id:new-thread-workspace:scratch");
  expect(app.shows("label:位置：临时目录，Mac mini")).toBe(true);
  // The control stays, so 主目录 can return to the project.
  expect(app.shows("id:new-thread-workspace:shared")).toBe(true);
  await app.type("id:new-thread-input", "scratch from the segment");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"projectId":null/');
  expect(app.texts().join("\n")).not.toMatch(/"workspace"/);
});

test("主目录 after 临时对话 returns to the last project on that machine and sends no workspace field", async () => {
  const app = await start({ projects: "1" });
  await pickProject(app);
  await app.press("id:new-thread-workspace:scratch");
  await app.press("id:new-thread-workspace:shared");
  expect(app.shows("label:位置：pay-gateway，Mac mini")).toBe(true);
  await app.type("id:new-thread-input", "in the checkout");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"projectId":"prj_pay"/');
  expect(app.texts().join("\n")).not.toMatch(/"workspace"/);
});

test("the picker's 无项目 entry sets the same state as the segment", async () => {
  const app = await start({ projects: "1" });
  await pickProject(app);
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.press("id:project:none");
  expect(app.shows("label:位置：临时目录，Mac mini")).toBe(true);
  expect(app.shows("id:new-thread-workspace:scratch")).toBe(true);
  await app.press("id:new-thread-workspace:shared");
  expect(app.shows("label:位置：pay-gateway，Mac mini")).toBe(true);
});

test("a machine that does not advertise scratch threads has no 临时对话 segment", async () => {
  const app = await start({ projects: "1", machines: "plain" });
  await pickProject(app);
  expect(app.count("id:new-thread-workspace:scratch")).toBe(0);
});

test("a to-do saved with 新工作树 chosen creates its thread in a worktree, as starting it would", async () => {
  const app = await start({ projects: "1", worktree: "1" });
  await pickProject(app);
  await app.press("id:new-thread-workspace:worktree");
  await app.type("id:new-thread-input", "later");
  await app.waitFor("id:save-todo-thread");
  await app.press("id:save-todo-thread");
  await app.waitFor('text:/"todo":true/');
  expect(app.texts().join("\n")).toMatch(/"projectId":"prj_pay".*"workspace":"worktree"/);
});
