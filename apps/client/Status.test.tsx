import { expect, open, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { fakeStatusAccounts } from "./testing/fixtures/fakeStatus";
import { quotaState, resetIn, runtimeAccounts } from "./src/data/status";
import { KEEP_AWAKE_KEY } from "./src/data/keep-awake-key";

const start = (width = 1440, entry = "./DemoApp.tsx", storage?: Record<string, string>) =>
  open(entry, { platform: "macos", width, height: 900, clock: { time: new Date(2026, 10, 25, 16, 25) }, storage });

test("the runtime quota turns amber at 15% remaining and the most limited account drives the summary", () => {
  const [claude, codex, stale, dsh] = fakeStatusAccounts(Date.now());
  for (const [used, expected] of [[0.849, "normal"], [0.85, "warning"]] as const) {
    expect(quotaState({ ...claude!, windows: [{ ...claude!.windows[0]!, used }] })).toBe(expected);
  }
  expect(quotaState(codex!)).toBe("limited");
  expect(quotaState(stale!)).toBe("unknown");
  expect(quotaState(dsh!)).toBe("normal");
  expect(runtimeAccounts([stale!, codex!])).toEqual([codex!]);
  expect(resetIn(61 * 60_000, 0)).toBe("1h1m");
});

test("quota summary and detail show resets, limits, scheduled continues and stale accounts", async () => {
  const app = await start(1600, "./probe/StatusProbe.tsx"); // the bar is full width from 1300pt: window minus the 280pt sidebar
  await app.waitFor("id:quota:Claude Code");
  // A limit stays visible as an empty meter. Its reset, account and scheduled continues are available in the detail.
  expect(app.shows("id:quota-meter:Claude Code")).toBe(true);
  expect(app.shows("id:quota:Claude Code >> text:Claude")).toBe(true);
  expect(app.shows("id:quota:Claude Code >> text:0%")).toBe(true);
  expect(app.shows("id:quota:Claude Code >> text:1h20m")).toBe(true);
  expect(app.shows("id:quota-meter:Codex")).toBe(true);
  expect(app.shows("id:quota:Codex >> text:64%")).toBe(true);
  expect(app.shows("id:quota:DSH >> text:¥3.20")).toBe(true);
  await app.press("id:status-quota");
  await app.waitFor("id:quota-details");
  for (const value of ["Mac mini · 账号 1", "dev-vm · 账号 3", "MacBook Pro · 上次登录", "周五 18:00 自动继续 · 重构 relay 分页"]) {
    expect(app.shows(`id:quota-details >> text:${value}`)).toBe(true);
  }
  expect(app.shows("id:quota-details >> text:暂未获取额度")).toBe(true);
  expect(app.shows("id:quota-details >> text:额度未知")).toBe(false);
  // A reset that is not today carries its day (the clock is Wednesday 16:25): 18:00 tonight is bare, Friday's is not.
  // A window row that already dates the same reset (cl-2's five-hour 今天 18:00, cl-3's weekly) leaves the limit line bare.
  expect(app.shows("id:quota-reset-date:cl-2:five_hour >> text:今天 18:00")).toBe(true);
  expect(app.shows("id:quota-reset-date:cl-3:weekly >> text:11月27日 周五 18:00")).toBe(true);
  expect(app.shows("id:quota-details >> text:已达上限")).toBe(true);
  expect(app.shows("id:quota-details >> text:已达上限 · 18:00 重置")).toBe(false);
  expect(app.shows("id:quota-details >> text:已达上限 · 周五 18:00 重置")).toBe(false);
  // One block per runtime, titled by it, with one 更新于 for the block; the rows carry compact times. A reading older than
  // 30 minutes (#553) is named on its own account even under a fresh block, and nothing says 更新时间未知.
  for (const [runtime, title] of [["Claude Code", "Claude 额度"], ["Codex", "Codex 额度"], ["DSH", "DSH 用量"]]) {
    expect(app.shows(`id:quota-block:${runtime} >> text:${title}`)).toBe(true);
    expect(app.shows(`id:quota-heading-logo:${runtime}`)).toBe(true);
  }
  expect(app.texts().filter((t) => t.startsWith("更新于")).length).toBe(4); // three block headers and the 3 h old Claude account
  expect(app.texts()).not.toContain("更新时间未知");
  expect(app.shows("id:quota-stale:claude-old")).toBe(true);
  expect(app.shows("id:quota-stale:claude-1")).toBe(false);
  expect(app.shows("id:quota-account:claude-old >> text:MacBook Pro · 旧账号")).toBe(true);
  const rows = app.texts().filter((t) => /^(?:5 小时|每周|主窗口|次窗口|用量) · /.test(t));
  expect(rows.length).toBeGreaterThan(0);
  for (const t of rows) expect(t).toMatch(/ · (?:\d+d(?:\d+h)?|\d+h(?:\d+m)?|\d+m|待更新|重置时间未知)$/);
  await app.press("text:周五 18:00 自动继续 · 重构 relay 分页");
  await app.waitFor("id:split-tab:t-lim-relay");
  await app.waitFor("id:split-composer >> id:limit-strip:postponed");
  expect(app.shows("id:quota-details")).toBe(false);
  await app.type("id:split-composer >> id:composer", "等本账号重置");
  await app.press("id:split-composer >> id:send");
  await app.waitFor("id:split-composer >> id:limit-queue >> text:排队 1 · 等本账号重置");
  expect(app.shows("id:timeline >> text:等本账号重置")).toBe(false);
});

test("the quota popover dates each window's reset, and nothing without one", async () => {
  const app = await start(1440, "./probe/StatusProbe.tsx");
  await app.press("id:status-quota");
  await app.waitFor("id:quota-details");
  // The probe's accounts (limitFixtures), on the Wednesday 2026-11-25 16:25 clock: within 24 hours the day is said, further away the date.
  expect(app.shows("id:quota-reset-date:cl-1:five_hour >> text:今天 19:10")).toBe(true);
  expect(app.shows("id:quota-reset-date:cl-1:weekly >> text:11月30日 周一 09:00")).toBe(true);
  expect(app.shows("id:quota-reset-date:cx-1:secondary >> text:明天 08:00")).toBe(true);
  // cl-3's five-hour window reports no reset (resetAt: null): no date, and nothing stands in for one.
  expect(app.shows("id:quota-reset-date:cl-3:five_hour")).toBe(false);
});

test("the quota popover's 用量页 button opens the usage page", async () => {
  const app = await start(1440, "./probe/StatusProbe.tsx");
  await app.press("id:status-quota");
  await app.press("id:quota-usage");
  await app.waitFor("id:usage-view");
  expect(app.shows("id:quota-details")).toBe(false);
});

test("folded readings remain in the detail popover, and a limited account remains in the bar", async () => {
  const app = await start(1600, "./probe/StatusProbe.tsx");
  await app.waitFor("id:quota-reset:Codex");
  expect(app.shows("id:quota:DSH")).toBe(true);
  await app.setViewport(1100, 900);
  expect(app.shows("id:quota:DSH")).toBe(false);
  expect(app.shows("id:status-quota-more >> text:+1")).toBe(true);
  for (const target of ["id:quota-logo:Codex", "id:quota:Codex >> text:Codex", "id:status-quota-more >> text:+1"]) {
    await app.drag(target, { x: 0, y: 0 });
    await app.waitFor("id:quota-block:DSH");
    await app.keyboard.press("escape");
    await app.waitFor("id:quota-details", { state: "gone" });
  }
  await app.setViewport(960, 900);
  expect(app.shows("id:quota:Claude Code >> id:quota-meter:Claude Code")).toBe(true);
  expect(app.shows("id:quota:Claude Code >> text:0%")).toBe(true);
  expect(app.shows("id:status-quota-more >> text:+2")).toBe(true);
  expect(app.shows("id:status-waiting")).toBe(true);
  await app.press("id:status-quota");
  await app.waitFor("id:quota-details");
  expect(app.shows("id:quota-details >> text:已启用运行时用量")).toBe(true);
  expect(app.shows("id:quota-details >> text:dev-vm · 账号 1")).toBe(true);
});

test("a dropped relay leaves machines unknown, not offline", async () => {
  const app = await start(1600, "./probe/StatusUnknownProbe.tsx");
  await app.waitFor("id:status-machines >> text:3 台");
  expect(app.shows("id:status-offline")).toBe(false);
  expect(app.shows("id:status-relay >> text:中继断开 · 重连中")).toBe(true);
  await app.press("id:status-connection");
  await app.waitFor("id:connection-details");
  for (const id of ["mac-mini", "dev-vm", "mbp"]) {
    expect(app.shows(`id:connection-machine:${id} >> text:状态未知`)).toBe(true);
  }
  expect(app.texts().filter((t) => t.startsWith("离线"))).toEqual([]);
});

test("oldest waiting and both activity lists open the right thread and follow task changes", async () => {
  const app = await start();
  await app.waitFor("id:timeline");
  const status = new FakeDataSource().status();
  const oldest = status.waiting[0]!;
  expect(oldest.threadId).toBe("t-sign");
  expect(app.shows(`id:status-waiting >> text:${status.waiting.length} 等你`)).toBe(true);
  await app.press("id:status-waiting");
  await app.waitFor(`id:split-tab:${oldest.threadId}`);
  await app.waitFor(`id:split-timeline >> id:row:${oldest.itemId}`);
  expect(app.shows("id:topbar >> text:支付回调偶发 500")).toBe(true);
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  await app.press("id:status-task:pay-st1-approval");
  await app.waitFor("id:split-timeline >> id:approval:pay-st1-approval");
  await app.wait(2000);
  await app.press("id:split-timeline >> id:approve:pay-st1-approval");
  await app.waitFor(`id:status-waiting >> text:${status.waiting.length - 1} 等你`);
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  await app.scroll("id:status-tasks", 1000);
  await app.press("id:status-task:berth-st1");
  await app.waitFor("id:split-tab:berth-st1");
});

test("an oldest approval on the main thread is revealed there, including after leaving the thread page", async () => {
  const app = await start(1600, "./probe/StatusProbe.tsx"); // the bar is full width from 1300pt: window minus the 280pt sidebar
  await app.waitFor("id:timeline >> id:row:pay-ap1");
  await app.press("id:status-waiting");
  const row = "id:timeline >> id:row:pay-ap1";
  await app.waitUntil(() => app.viewStyle(row)?.backgroundColor === "#eef4fdff");
  expect(app.shows("id:split-pane")).toBe(false);

  await app.wait(1_250);
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-view");
  await app.press("id:status-waiting");
  await app.waitUntil(() => app.viewStyle(row)?.backgroundColor === "#eef4fdff");
  expect(app.shows("id:split-pane")).toBe(false);

  await app.wait(1_250);
  await app.setViewport(1024, 900);
  await app.press("id:subtask-row:berth-st1");
  await app.waitFor("id:split-drawer");
  // The drawer and its scrim stop above the status bar, so 等你 is still pressable with the drawer open.
  await app.press("id:status-waiting");
  await app.waitFor("id:split-drawer", { state: "gone" });
  await app.waitUntil(() => app.viewStyle(row)?.backgroundColor === "#eef4fdff");

  await app.setViewport(1440, 900);
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  await app.press("id:status-task:pay-ap1");
  await app.waitFor("id:split-tab:t-pay");
  await app.waitFor("id:split-timeline >> id:approval:pay-ap1");
});

test("machines and relay show offline and reconnecting; keep-awake defaults on and is persisted", async () => {
  const app = await start(1600, "./probe/StatusProbe.tsx"); // the bar is full width from 1300pt: window minus the 280pt sidebar
  await app.waitFor("id:status-machines >> text:2/3 台");
  // Desktop-Statusbar 2, 连接问题: the away machine and how long, and a red relay chip.
  expect(app.shows("id:status-machines >> text:MacBook Pro 离线 2h")).toBe(true);
  expect(app.shows("id:status-relay >> text:中继断开 · 重连中")).toBe(true);
  expect(app.shows("id:status-relay-host")).toBe(true);
  expect(app.shows("id:status-connection >> text:staging-relay.example.test")).toBe(true);
  await app.press("id:status-connection");
  await app.waitFor("id:connection-details");
  expect(app.shows("id:connection-details >> text:MacBook Pro")).toBe(true);
  expect(app.shows("id:connection-machine:mbp >> text:离线 2h")).toBe(true);
  // Each online machine says what it is running; the relay has its own row.
  const running = new FakeDataSource().status().running;
  for (const id of ["mac-mini", "dev-vm"]) {
    const count = running.filter((task) => task.machineId === id).length;
    expect(app.shows(`id:connection-machine:${id} >> text:${count > 0 ? `${count} 运行中` : "在线"}`)).toBe(true);
  }
  expect(app.shows("id:connection-relay >> text:中继")).toBe(true);
  expect(app.shows("id:connection-relay >> text:重新连接中")).toBe(true);
  expect(app.shows("id:connection-relay-host")).toBe(true);
  expect(app.shows("id:connection-relay >> text:staging-relay.example.test")).toBe(true);
  expect(app.shows("id:keep-awake >> text:这台机器有任务时不休眠")).toBe(true);
  await app.press("id:keep-awake");
  await app.waitUntil(() => app.storage()[KEEP_AWAKE_KEY] === "false");
  const reopened = await start(1440, "./DemoApp.tsx", { [KEEP_AWAKE_KEY]: "false" });
  await reopened.waitFor("label:机器在线 2/3，端到端加密");
  await reopened.press("id:status-connection");
  await reopened.waitFor("id:keep-awake");
  // Without a verified time the popover falls back to the source's own words.
  expect(reopened.shows("id:connection-machine:mbp >> text:离线 · 2 小时前")).toBe(true);
  await reopened.press("id:keep-awake");
  await reopened.waitUntil(() => reopened.storage()[KEEP_AWAKE_KEY] === "true");
});
