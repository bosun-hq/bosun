// Imported history (T3, Claude Code, Codex): marks in the project tree, the read-only thread bar,
// and continuing only when it is possible. The import report itself lives under Settings.
//   nsh test ImportedHistory.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  return app;
};

const text = (app: App) => app.texts().join("\n");

// The sidebar folds the older idle threads of a project behind an expander; the imported history of pay-gateway
// sits there, so open it the way a person would before pressing one of those rows.
const revealOlder = async (app: App): Promise<void> => {
  await app.press("id:group-more:pay-gateway@mac-mini");
  await app.waitFor("id:thread:t-imp-retry");
};

test("imported threads sit in their project group with a source mark and the original time", async () => {
  const app = await start();
  await revealOlder(app);
  // Same group as the ordinary threads of pay-gateway on the Mac mini; pay-core on dev-vm for Codex.
  for (const id of ["t-pay", "t-sign", "t-long", "t-imp-retry", "t-imp-claude", "t-sync", "t-imp-codex"]) {
    expect(app.shows(`id:thread:${id}`)).toBe(true);
  }
  expect(app.shows("id:thread:t-imp-retry >> text:/T3 · \\d/")).toBe(true);
  expect(app.shows("id:thread:t-imp-claude >> text:/Claude · \\d/")).toBe(true);
  expect(app.shows("id:thread:t-imp-codex >> text:/Codex · \\d/")).toBe(true);
  expect(app.shows("id:thread:t-pay >> text:/T3 · \\d/")).toBe(false);
  // No section, group label or count of their own.
  expect(app.shows("id:group:t3:pay-gateway@mac-mini")).toBe(false);
  expect(app.texts().filter((t) => t.includes("个线程 ·") || t.includes("个可续接"))).toEqual([]);
  // A group collapses with its imported rows.
  await app.press("id:group:pay-core@dev-vm");
  expect(app.shows("id:thread:t-imp-codex")).toBe(false);
  expect(app.shows("id:thread:t-sync")).toBe(false);
});

test("the sidebar and the home page have no import entry", async () => {
  const app = await start();
  const entries = () => app.texts().filter((t) => /导入更多|从 T3 导入|导入 T3|T3 历史/.test(t));
  expect(entries()).toEqual([]);
  expect(app.shows("label:导入 T3 历史")).toBe(false);
  expect(app.shows("id:import-view")).toBe(false);
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-view");
  expect(entries()).toEqual([]);
  expect(app.shows("id:import-view")).toBe(false);
  // The only way in is Settings.
  await app.press("id:settings");
  await app.press("id:settings-nav:privacy");
  expect(app.shows("id:settings-tab:import")).toBe(true);
  await app.press("id:settings-tab:import");
  await app.waitFor("id:settings-import-page");
});

test("a T3 thread is read only; it names its source and time and continues on request", async () => {
  const app = await start();
  await revealOlder(app);
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:imported-history");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("id:import-source >> text:T3")).toBe(true);
  expect(app.shows("id:import-time")).toBe(true);
  // The layout explains: no sentence about being read only or about where it will continue.
  expect(text(app)).not.toContain("只读历史");
  expect(text(app)).not.toContain("续接原生会话。");
  expect(app.shows("id:handoff-import")).toBe(false);
  await app.press("id:resume-import");
  await app.waitFor("text:已续接 T3 原生会话");
  await app.type("id:composer", "上次我们定的重试间隔是什么？");
  await app.submit("id:composer");
  await app.waitFor("text:/上次我们讨论过：按指数退避/");
  await app.press("text:查看原始历史");
  await app.waitFor("id:imported-history");
  expect(text(app)).not.toContain("上次我们定的重试间隔是什么？");
});

test("Claude Code and Codex sessions are read only and continue from their own session", async () => {
  const app = await start();
  await revealOlder(app);
  await app.press("id:thread:t-imp-claude");
  await app.waitFor("id:imported-history");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("id:import-source >> text:Claude Code")).toBe(true);
  expect(app.shows("id:import-time")).toBe(true);
  await app.press("id:resume-import");
  await app.waitFor("text:已续接 Claude Code 原生会话");
  expect(app.shows("id:composer")).toBe(true);
  await app.press("id:thread:t-imp-codex");
  await app.waitFor("id:imported-history");
  expect(app.shows("id:import-source >> text:Codex")).toBe(true);
  expect(app.shows("id:composer")).toBe(false);
  await app.press("id:resume-import");
  await app.waitFor("text:已续接 Codex 原生会话");
});

test("a thread without one usable native session offers only the context handoff", async () => {
  const app = await start();
  await revealOlder(app);
  for (const id of ["t-imp-refund", "t-imp-unbound"]) {
    await app.press(`id:thread:${id}`);
    await app.waitFor("id:handoff-import");
    expect(app.shows("id:resume-import")).toBe(false);
    expect(app.shows("id:resume-error")).toBe(false);
  }
  await app.press("id:handoff-import");
  await app.waitFor("text:已从 T3 交接上下文");
  expect(app.shows("id:composer")).toBe(true);
});

test("no continue control while the origin machine is offline", async () => {
  const app = await open("./probe/T3OfflineProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await revealOlder(app);
  for (const id of ["t-imp-retry", "t-imp-refund", "t-imp-unbound", "t-imp-claude"]) {
    await app.press(`id:thread:${id}`);
    await app.waitFor("id:imported-history");
    expect(app.shows("id:import-source")).toBe(true);
    expect(app.shows("id:resume-import")).toBe(false);
    expect(app.shows("id:handoff-import")).toBe(false);
    expect(app.shows("id:resume-error")).toBe(false);
  }
});

test("no continue control when the source has no continue command", async () => {
  const app = await open("./probe/ImportNoContinueProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await revealOlder(app);
  for (const id of ["t-imp-retry", "t-imp-unbound", "t-imp-codex"]) {
    await app.press(`id:thread:${id}`);
    await app.waitFor("id:imported-history");
    expect(app.shows("id:import-source")).toBe(true);
    expect(app.shows("id:composer")).toBe(false);
    expect(app.shows("id:resume-import")).toBe(false);
    expect(app.shows("id:handoff-import")).toBe(false);
  }
  // Nothing explains the missing control.
  expect(text(app)).not.toContain("此连接暂不能续接会话");
});

test("a failed native continuation says so and then offers an explicit context handoff", async () => {
  const app = await open("./probe/T3ResumeFailureProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await revealOlder(app);
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:resume-import");
  expect(app.shows("id:handoff-import")).toBe(false);
  await app.press("id:resume-import");
  await app.waitFor("text:打开会话失败，请重试。");
  expect(app.shows("id:handoff-import")).toBe(false);
  await app.press("id:resume-import");
  await app.waitFor("id:handoff-import");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.enabled("id:handoff-import")).toBe(true);
  await app.press("id:handoff-import");
  await app.waitFor("text:已从 T3 交接上下文");
  expect(app.shows("id:composer")).toBe(true);
});

test("both continuation refusals persist through reload until retry succeeds", async () => {
  const app = await open("./probe/ContinueUnavailableProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:resume-import");
  await app.press("id:resume-import");
  await app.waitFor("id:handoff-import");
  expect(app.shows("id:continue-unavailable")).toBe(false);
  await app.press("id:handoff-import");
  await app.waitFor("id:continue-unavailable");
  for (const action of ["continue-new-thread", "continue-attach", "continue-retry"]) {
    expect(app.enabled(`id:${action}`)).toBe(true);
  }

  await app.press("id:reload-fixture");
  await app.waitFor("id:continue-unavailable");
  await app.press("id:restore-session");
  await app.press("id:continue-retry");
  await app.waitFor("id:composer");
  // The new thread took the selection, so the imported one is back under the folded older threads.
  await revealOlder(app);
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:resume-import");
  expect(app.shows("id:continue-unavailable")).toBe(false);
});
