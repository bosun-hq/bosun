import { expect, open, test } from "nsh/test";

const unwired = /未提供|尚未|未接入|未知|暂不|不可用/;
const start = (params: Record<string, string> = {}) =>
  open("./testing/SettingsProjectsApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });

test("projects page lists one row per repository with machine names, not ids", async () => {
  const app = await start();
  await app.waitFor("text:Another project");
  const texts = app.texts();
  // The same remote on two machines (and two registrations on one) is a single row.
  expect(texts.filter(text => text === "Shared")).toHaveLength(1);
  expect(texts).toContain("Fixture Mini · Fixture MacBook Pro");
  expect(texts).toContain("Fixture Dock");
  expect(texts.join("\n")).not.toMatch(/prj_|git\.example\.test/);
  expect(texts.join("\n")).not.toMatch(unwired);
  // A registered project has no removal op on the client, so its rows carry no menu.
  expect(texts.join("\n")).not.toContain("移除");
});

test("add project is wired to the real op and hidden without it", async () => {
  const app = await start();
  await app.waitFor("id:settings-add-project");
  await app.press("id:settings-add-project");
  await app.waitFor("id:fixture-add-requested");
  const without = await start({ noadd: "1" });
  await without.waitFor("text:Another project");
  expect(without.shows("id:settings-add-project")).toBe(false);
});

test("empty projects page says so, with the add action when there is one", async () => {
  const app = await start({ empty: "1" });
  await app.waitFor("id:settings-add-project");
  // The action does not replace the line: an empty list says so either way.
  await app.waitFor("id:settings-projects-empty");
  const without = await start({ empty: "1", noadd: "1" });
  await without.waitFor("id:settings-projects-empty");
  expect(without.shows("id:settings-add-project")).toBe(false);
  expect(without.texts()).toContain("还没有项目");
});

test("workspace cleanup uses the signed commands for machines that support worktrees", async () => {
  const app = await start();
  await app.waitFor("id:workspace-cleanup:mini");
  expect(app.shows("id:workspace-cleanup:mini >> text:2 小时后清理")).toBe(true);
  expect(app.texts()).toContain("占用 5 MB");
  // Only the machine that advertises worktree workspaces has a row.
  expect(app.shows("id:workspace-cleanup:dock")).toBe(false);
  expect(app.shows("id:workspace-cleanup:book")).toBe(false);
  await app.press("id:workspace-cleanup:mini");
  await app.press("id:workspace-cleanup:mini:1h");
  await app.waitFor("text:settings mini 1h");
  await app.press("id:workspace-clean:mini-menu");
  await app.press("id:workspace-clean:mini-completed");
  await app.waitFor("text:/action mini clean_completed/");
  await app.waitFor("text:占用 5 MB · 已请求清理");
});

test("workspace cleanup is hidden when this client cannot sign commands", async () => {
  const app = await start({ noops: "1" });
  await app.waitFor("text:Another project");
  expect(app.shows("id:workspace-cleanup:mini")).toBe(false);
  expect(app.shows("id:workspace-clean:mini-menu")).toBe(false);
  expect(app.texts()).not.toContain("工作区清理");
});

test("import page shows each machine's report in rows and has no import button", async () => {
  const app = await start({ page: "import" });
  await app.waitFor("text:Fixture Mini");
  const texts = app.texts();
  for (const line of ["bosun import t3", "新增 1 · 更新 0", "新增 4 · 更新 0 · 未变更 0", "1 个线程", "已在 T3 删除", "6 条 checkpoint", "2 条 link_request", "1 条 example_item"])
    expect(texts).toContain(line);
  expect(texts.join("\n")).not.toMatch(unwired);
  expect(app.shows("id:refresh-t3-report")).toBe(true);
});

test("import page lists Claude Code and Codex sessions by machine and project from the sealed report", async () => {
  const app = await start({ page: "import", native: "1" });
  await app.waitFor("id:native-import:mini");
  // The project names arrive with the inventory; until then no row claims a project was removed.
  await app.waitFor("text:Shared");
  const texts = app.texts();
  for (const line of ["Fixture Mini · Claude Code 与 Codex", "无项目", "3 个会话", "Shared", "12 个会话", "已移除的项目", "发现的项目", "2 个会话", "已跳过", "4 个文件", "读取出错", "1 个文件"])
    expect(texts).toContain(line);
  // Names, never ids; only machines that reported get a section; the T3 report still follows.
  expect(texts.join("\n")).not.toMatch(/prj_/);
  expect(app.shows("id:native-import:book")).toBe(false);
  expect(texts).toContain("bosun import t3");
  expect(texts.join("\n")).not.toMatch(unwired);
});

test("import page: this Mac's native history consent is a switch that signs nothing and writes only through the local control", async () => {
  const app = await start({ page: "import", consent: "off", noreports: "1" });
  await app.waitFor("id:native-history-consent");
  expect(app.texts()).toContain("这台 Mac");
  expect(app.texts()).toContain("导入 Claude Code 与 Codex 的会话");
  expect(app.shows("id:native-history-consent-failed")).toBe(false);
  const calls = () => app.texts().find(text => text.startsWith("consent ")) ?? "";
  await app.press("id:native-history-consent-switch");
  await app.wait(100);
  expect(calls()).toBe("consent mini true");
  expect(app.shows("id:native-history-consent-failed")).toBe(false);
  await app.press("id:native-history-consent-switch");
  await app.wait(100);
  expect(calls()).toBe("consent mini true|consent mini false");
  expect(app.texts().join("\n")).not.toMatch(unwired);
});

test("import page: a change that fails is said, and the switch shows what the daemon holds", async () => {
  const app = await start({ page: "import", consent: "flaky", noreports: "1" });
  await app.waitFor("id:native-history-consent-switch");
  await app.press("id:native-history-consent-switch");
  await app.waitFor("id:native-history-consent-failed");
  expect(app.texts()).toContain("没有改成功，请重试。");
});

test("import page: a daemon that goes silent after a failed change keeps the row, the failure and the last value, unchangeable", async () => {
  const app = await start({ page: "import", consent: "stale", noreports: "1" });
  await app.waitFor("id:native-history-consent-switch");
  await app.press("id:native-history-consent-switch");
  await app.waitFor("id:native-history-consent-failed");
  expect(app.texts()).toContain("没有改成功，请重试。");
  expect(app.shows("id:native-history-consent")).toBe(true);
  await expect(app.press("id:native-history-consent-switch")).rejects.toThrow("disabled");
  const calls = app.texts().find(text => text.startsWith("consent ")) ?? "";
  expect(calls).toBe("consent mini true");
});

test("import page: the switch says what turning it off does", async () => {
  const app = await start({ page: "import", consent: "on", noreports: "1" });
  await app.waitFor("id:native-history-consent");
  expect(app.texts()).toContain("加密导入这台 Mac 上已有的会话，导入后的原会话不可修改。关闭后不再读取新会话，已导入的会话保留。");
});

test("import page draws no consent control without a local control or a paired daemon", async () => {
  const none = await start({ page: "import", noreports: "1" });
  await none.waitFor("id:settings-import-page");
  expect(none.shows("id:native-history-consent")).toBe(false);
  const gone = await start({ page: "import", consent: "gone", noreports: "1" });
  await gone.waitFor("text:还没有导入结果");
  await gone.wait(100);
  expect(gone.shows("id:native-history-consent")).toBe(false);
  expect(gone.texts()).not.toContain("这台 Mac");
});

test("import page without reports or a readable source", async () => {
  const empty = await start({ page: "import", noreports: "1" });
  await empty.waitFor("text:还没有导入结果");
  expect(empty.texts()).toContain("bosun import t3");
  const unavailable = await start({ page: "import", noimport: "1" });
  await unavailable.waitFor("id:settings-import-page");
  expect(unavailable.shows("id:refresh-t3-report")).toBe(false);
  expect(unavailable.texts()).toContain("bosun import t3");
  expect(unavailable.texts().join("\n")).not.toMatch(unwired);
});

test("工作区列表: the machine's known workspaces, newest first, cleaned omitted, with the honest footer", async () => {
  const app = await start({ workspaces: "1" });
  await app.waitFor("id:workspace-list-toggle:mini");
  expect(app.shows("id:workspace-list-toggle:mini >> text:工作区列表 · 2")).toBe(true);
  await app.press("id:workspace-list-toggle:mini");
  await app.waitFor("id:workspace-row:t-pay");
  expect(app.shows("id:workspace-row:t-berth")).toBe(true);
  // The cleaned one is not listed; the archived owner's is, marked.
  expect(app.shows("id:workspace-row:t-release")).toBe(false);
  expect(app.shows("id:workspace-row:t-berth >> text:/已归档/")).toBe(true);
  expect(app.shows("id:workspace-row:t-pay >> text:/3 MB/")).toBe(true);
  expect(app.texts()).toContain("只显示这台设备已同步的线程的工作区；所属线程已删除的工作区不会出现");
});

test("工作区列表: a row's menu sends the chip's actions", async () => {
  const app = await start({ workspaces: "1" });
  await app.press("id:workspace-list-toggle:mini");
  await app.waitFor("id:workspace-row:t-berth");
  await app.press("id:workspace-row:t-berth-menu");
  await app.press("id:workspace-row:t-berth-unpin");
  await app.waitFor("text:/action mini unpin t-berth/");
});

test("工作区列表 with the worktree listing: a held row only pins, a retained one only says why it stays", async () => {
  const app = await start({ workspaces: "1", attach: "1" });
  await app.press("id:workspace-list-toggle:mini");
  await app.waitFor("id:workspace-row:t-pay");
  expect(app.shows("id:workspace-row-held:t-pay")).toBe(true);
  expect(app.texts()).toContain("已关联 2 个线程 · 不会清理");
  expect(app.texts()).toContain("有线程关联到这个工作树，在这些线程被删除前不会自动清理，也不能手动清理或丢弃");
  expect(app.count("id:workspace-row:t-pay-pin")).toBe(1);
  expect(app.count("id:workspace-row:t-pay-clean_now")).toBe(0);
  expect(app.count("id:workspace-row:t-pay-discard")).toBe(0);
  expect(app.shows(`id:workspace-row-blocked:wtl_${"a".repeat(26)}`)).toBe(true);
  expect(app.shows("id:workspace-retained:t-gone")).toBe(true);
  expect(app.texts()).toContain("所属线程已删除 · 已关联 1 个线程 · 删除这些线程前会一直保留");
});
