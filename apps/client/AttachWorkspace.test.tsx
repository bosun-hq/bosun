// 已有工作树 and 基于 on the new-thread screens, and the attached and held states of a thread's workspace (workspace design
// §3). The rules are unit-tested in tests/client-workspaces/attach-workspace.test.ts.
//   nsh test AttachWorkspace.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const phone = params.phone === "1";
  const frame = phone ? { platform: "ios" as const } : { platform: "macos" as const, width: 1440, height: 900 };
  const app = await open("./testing/AttachApp.tsx", { ...frame, host: { params } });
  return app;
};
const pickProject = async (app: App) => {
  await app.waitFor("id:new-thread-view");
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.press("id:project:mac-mini/prj_pay-gateway");
  await app.waitFor("id:new-thread-workspace");
};
const ROW = `wtl_${"a".repeat(26)}`;
const BLOCKED = `wtl_${"b".repeat(26)}`;

test("the 已有工作树 segment appears only with the flag", async () => {
  const without = await start({ noattach: "1" });
  await pickProject(without);
  expect(without.count("id:new-thread-workspace:attach")).toBe(0);
  const app = await start();
  await pickProject(app);
  expect(app.shows("id:new-thread-workspace:attach >> text:已有工作树")).toBe(true);
});

test("the picker dims blocked rows with their reason, and sends the chosen worktree without a base", async () => {
  const app = await start();
  await pickProject(app);
  await app.press("id:new-thread-workspace:attach");
  await app.waitFor(`id:attach-row:${ROW}`);
  expect(app.shows(`id:attach-blocked:${BLOCKED}`)).toBe(true);
  expect(app.shows(`id:attach-recheck:${BLOCKED}`)).toBe(true);
  expect(app.shows("id:attach-truncated")).toBe(true);
  expect(app.shows("text:关联到已有工作树后，这个工作树会一直保留，直到所有关联的线程被删除。")).toBe(true);
  await app.press(`id:attach-row:${ROW}`);
  await app.waitFor("id:attach-line");
  await app.type("id:new-thread-input", "continue the feature");
  await app.press("id:start-project-thread");
  await app.waitFor(`text:/"worktree":"${ROW}"/`);
  expect(app.texts().join("\n")).toContain('"workspace":"attach"');
  expect(app.texts().join("\n")).not.toContain('"base"');
});

test("基于 lists branches and commits with their notes and sends the chosen ref", async () => {
  const app = await start();
  await pickProject(app);
  await app.press("id:new-thread-workspace:worktree");
  await app.waitFor("id:base-trigger");
  await app.press("id:base-trigger");
  await app.waitFor("id:base-menu");
  await app.press("id:base-entry:refs/remotes/origin/main");
  await app.waitFor("id:base-note");
  expect(app.shows("text:合并到这个远程分支后可自动清理；通过 squash 合并的 PR 需要本地分支才能识别")).toBe(true);
  await app.type("id:new-thread-input", "from the remote");
  await app.press("id:start-project-thread");
  await app.waitFor('text:/"base":"refs/remotes/origin/main"/');
});

test("a managed attachment names its owner and offers no cleanup; a held owner links its attachers", async () => {
  const attached = await start({ thread: "attached" });
  await attached.waitFor("id:workspace-chip >> text:bosun/t-berth · 已有工作树");
  await attached.press("id:workspace-chip");
  await attached.waitFor("id:workspace-note");
  expect(attached.count("id:workspace-action:clean_now")).toBe(0);
  const held = await start({ thread: "held" });
  await held.waitFor("id:workspace-chip");
  await held.press("id:workspace-chip");
  await held.waitFor("id:workspace-attached:t-berth");
  expect(held.count("id:workspace-action:clean_now")).toBe(0);
  expect(held.count("id:workspace-action:discard")).toBe(0);
});

test("a user-made attachment has no actions, and a missing one replaces the composer", async () => {
  const manual = await start({ thread: "manual" });
  await manual.waitFor("id:workspace-chip >> text:feature · 手动工作树");
  await manual.press("id:workspace-chip");
  await manual.waitFor("id:workspace-note");
  expect(manual.count("id:workspace-action:pin")).toBe(0);
  const missing = await start({ thread: "missing" });
  await missing.waitFor("id:missing-worktree");
  expect(missing.shows("text:这个线程的工作树已不存在，不能继续发送")).toBe(true);
  expect(missing.shows("id:missing-new-thread")).toBe(true);
});

test("a refused file read marks an attached thread's worktree unreachable until a read is served", async () => {
  const app = await start({ thread: "manual", access: "1" });
  await app.waitFor("id:workspace-chip >> text:feature · 手动工作树");
  expect(app.shows("text:暂时无法访问工作树")).toBe(false);
  await app.press("id:refuse-file");
  await app.waitFor("id:workspace-chip >> text:暂时无法访问工作树");
  await app.press("id:reach-file");
  expect(app.shows("text:暂时无法访问工作树")).toBe(false);
});

test("on the phone the 工作区 sheet leads to the worktrees and the base", async () => {
  const app = await start({ phone: "1" });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-workspace");
  await app.press("id:new-thread-workspace");
  await app.waitFor("id:choice:attach");
  await app.press("id:choice:attach");
  await app.waitFor("id:attach-picker");
  const row = `id:attach-sheet >> id:attach-row:${ROW}`;
  await app.waitFor(row);
  await app.press(row);
  await app.waitFor("id:new-thread-target >> text:/feature/");
});

test("the phone base sheet submits the chosen remote ref", async () => {
  const app = await start({ phone: "1" });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-workspace");
  await app.press("id:new-thread-workspace");
  await app.press("id:choice:worktree");
  await app.waitFor("id:new-thread-base");
  await app.press("id:new-thread-base");
  await app.waitFor("id:base-sheet");
  await app.press("id:base-sheet >> id:base-entry:refs/remotes/origin/main");
  await app.waitFor("id:base-note");
  await app.type("id:new-thread-input", "from the remote on the phone");
  await app.press("id:send");
  await app.waitFor('text:/"base":"refs/remotes/origin/main"/');
});

test("a served access check withdraws the warning a refused send left", async () => {
  const app = await start({ thread: "manual", access: "1", refused: "1" });
  await app.waitFor("id:workspace-chip >> text:暂时无法访问工作树");
  await app.press("id:workspace-retry");
  await app.waitUntil(() => !app.shows("text:暂时无法访问工作树"));
});

test("retrying a refused file read keeps the warning until the worktree is reachable", async () => {
  const app = await start({ thread: "manual", access: "1" });
  await app.waitFor("id:workspace-chip");
  await app.press("id:refuse-file");
  await app.waitFor("id:workspace-chip >> text:暂时无法访问工作树");
  await app.press("id:workspace-retry");
  await app.waitFor("id:workspace-chip >> text:暂时无法访问工作树");
  expect(app.shows("id:missing-worktree")).toBe(false);
  await app.press("id:restore-worktree");
  await app.press("id:workspace-retry");
  await app.waitUntil(() => !app.shows("text:暂时无法访问工作树"));
});
