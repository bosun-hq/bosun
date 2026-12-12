// Settings → 项目: removing a registration (§5.2.3, #730). The menu exists only for a source with
// `ProjectSource.removeProject` and a registration on a machine whose signed inventory advertises `projectRemoval: true`;
// the dialog says the files stay and the threads are kept. Headless:
//   nsh test SettingsProjectsRemove.test.tsx
import { expect, open, test } from "nsh/test";

const start = (params: Record<string, string> = {}) =>
  open("./testing/SettingsProjectsApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });

const ANOTHER = "dock/prj_dock";
const SHARED = "git.example.test/fixture/shared";
const calls = (app: Awaited<ReturnType<typeof start>>) => app.texts().find(text => text.startsWith("remove ")) ?? "";

test("a project row has no menu when the source cannot remove it", async () => {
  const app = await start();
  await app.waitFor("text:Another project");
  expect(app.shows(`id:project-menu:${ANOTHER}`)).toBe(false);
  expect(app.shows(`id:project-menu:${SHARED}`)).toBe(false);
});

test("removing a project asks first, says the files stay and the threads are kept, then removes only the registration", async () => {
  const app = await start({ remove: "removed" });
  await app.waitFor("text:Another project");
  await app.press(`id:project-menu:${ANOTHER}`);
  await app.press(`id:project-remove:${ANOTHER}:dock/prj_dock`);
  await app.waitFor("id:project-remove-dialog");
  const text = app.texts().join("\n");
  expect(text).toContain("移除项目“Another project”？");
  expect(text).toContain("只取消 Fixture Dock 上的登记，项目文件夹、独立工作区和里面的文件都不会被删除");
  expect(text).toContain("项目里的线程和聊天记录会保留");
  expect(text).toContain("之后重新添加这个项目会得到一个新的登记，已有的线程不会自动归到它名下");
  expect(text).not.toMatch(/prj_/);
  // Cancel sends nothing.
  await app.press("id:project-remove-cancel");
  await app.waitFor("id:project-remove-dialog", { state: "gone", timeout: 250 });
  expect(calls(app)).toBe("");
  await app.press(`id:project-menu:${ANOTHER}`);
  await app.press(`id:project-remove:${ANOTHER}:dock/prj_dock`);
  await app.press("id:project-remove-confirm");
  await app.waitFor("text:remove dock prj_dock");
  await app.waitUntil(() => !app.texts().includes("Another project"));
  expect(app.shows("id:project-remove-dialog")).toBe(false);
});

test("every registration is its own entry and its own confirmation: one machine's second checkout is not removed with the first", async () => {
  const app = await start({ remove: "removed" });
  await app.waitFor("text:Shared");
  await app.press(`id:project-menu:${SHARED}`);
  expect(app.texts()).toContain("从 Fixture Mini · 第 1 个 移除");
  expect(app.texts()).toContain("从 Fixture Mini · 第 2 个 移除");
  expect(app.texts()).toContain("从 Fixture MacBook Pro 移除");
  expect(app.texts()).not.toContain("移除项目");
  expect(app.texts().join("\n")).not.toMatch(/prj_/);
  await app.press(`id:project-remove:${SHARED}:mini/prj_mini`);
  await app.waitFor("id:project-remove-dialog");
  expect(app.texts().join("\n")).toContain("只取消 Fixture Mini · 第 1 个 上的登记");
  await app.press("id:project-remove-confirm");
  await app.waitFor("text:remove mini prj_mini");
  await app.waitUntil(() => !app.shows("id:project-remove-dialog"));
  // Exactly one command went; the other checkout and the other machine still have the project.
  expect(calls(app)).toBe("remove mini prj_mini");
  expect(app.texts()).toContain("Fixture Mini · Fixture MacBook Pro");
  expect(app.texts().filter(entry => entry === "Shared")).toHaveLength(1);
  await app.press(`id:project-menu:${SHARED}`);
  expect(app.texts()).toContain("从 Fixture Mini 移除");
  expect(app.texts()).not.toContain("从 Fixture Mini · 第 2 个 移除");
});

test("an offline machine cannot be asked: the confirmation is disabled and nothing is sent", async () => {
  const app = await start({ remove: "removed" });
  await app.waitFor("text:Shared");
  await app.press(`id:project-menu:${SHARED}`);
  await app.press(`id:project-remove:${SHARED}:book/prj_book`);
  await app.waitFor("id:project-remove-dialog");
  expect(app.texts()).toContain("机器离线");
  await app.press("id:project-remove-confirm");
  expect(calls(app)).toBe("");
  await app.press("id:project-remove-cancel");
});

test("a busy project says so and can be removed again; an unknown outcome is uncertain and may be confirmed again", async () => {
  const app = await start({ remove: "busy-once" });
  await app.waitFor("text:Another project");
  await app.press(`id:project-menu:${ANOTHER}`);
  await app.press(`id:project-remove:${ANOTHER}:dock/prj_dock`);
  await app.press("id:project-remove-confirm");
  await app.waitFor("id:project-remove-error");
  expect(app.texts()).toContain("机器正忙：项目里还有运行中、等你处理或排队的事，或者终端和预览在使用它，也可能是上一次移除还在收尾。稍后再看看。");
  expect(app.texts()).toContain("重试移除");
  await app.press("id:project-remove-confirm");
  await app.waitUntil(() => !app.texts().includes("Another project"));

  const unknown = await start({ remove: "unknown" });
  await unknown.waitFor("text:Another project");
  await unknown.press(`id:project-menu:${ANOTHER}`);
  await unknown.press(`id:project-remove:${ANOTHER}:dock/prj_dock`);
  await unknown.press("id:project-remove-confirm");
  await unknown.waitFor("id:project-remove-error");
  expect(unknown.texts()).toContain("不确定有没有移除，机器可能仍在处理。项目列表会在机器同步后更新，也可以再确认一次。");
  // Never claimed as removed: the row stays, and a fresh confirmation signs a new command.
  expect(unknown.texts()).toContain("Another project");
  expect(unknown.texts()).toContain("重试移除");
});

test("a registration on a machine that does not advertise projectRemoval has no menu entry", async () => {
  // Only dock advertises: its row can be removed, the shared project (on mini and book) has no menu at all.
  const app = await start({ remove: "removed", cap: "dock" });
  await app.waitFor("text:Another project");
  expect(app.shows(`id:project-menu:${ANOTHER}`)).toBe(true);
  expect(app.shows(`id:project-menu:${SHARED}`)).toBe(false);
  const none = await start({ remove: "removed", cap: "none" });
  await none.waitFor("text:Another project");
  expect(none.shows(`id:project-menu:${ANOTHER}`)).toBe(false);
});

test("a shared project offers only the registrations whose machine advertises it", async () => {
  const app = await start({ remove: "removed", cap: "book" });
  await app.waitFor("text:Shared");
  await app.press(`id:project-menu:${SHARED}`);
  expect(app.texts()).toContain("从 Fixture MacBook Pro 移除");
  expect(app.texts().filter(text => text.startsWith("从 Fixture Mini"))).toEqual([]);
});

const REASONS: Record<string, string> = {
  not_target: "这台机器不能处理这个项目的移除，命令没有执行。",
  refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
  expired: "确认已过期，什么都没有改动，请重试。",
  invalid: "机器拒绝了这个命令，什么都没有改动。两台设备的时钟相差超过一分钟时也会这样。",
  unavailable: "这台机器现在无法处理这个项目，什么都没有改动，稍后重试。",
  unsupported: "这台机器不支持移除项目。",
  offline: "机器离线，命令没有发出，恢复后再移除。",
  not_sent: "命令没有发出，请重试。",
  failed: "没有移除，请重试。",
};

test("every refusal reads in plain words and leaves the row where it is", async () => {
  for (const [outcome, message] of Object.entries(REASONS)) {
    const app = await start({ remove: outcome });
    await app.waitFor("text:Another project");
    await app.press(`id:project-menu:${ANOTHER}`);
    await app.press(`id:project-remove:${ANOTHER}:dock/prj_dock`);
    await app.press("id:project-remove-confirm");
    await app.waitFor("id:project-remove-error");
    expect(app.texts()).toContain(message);
    expect(app.texts()).toContain("Another project");
  }
});
