// Mobile-Usage on the iPhone shell at 390x844: the 限制 segment with the board's numbers (Mobile-Usage.dc.html), 费用 and
// token, the segment switch and the range, the amber rows, the honest empty / offline / unknown states, refresh, 44pt targets
// and both appearances. The model's rules are in MobileUsageModel.test.ts. Headless: `nsh test MobileUsage.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}): Promise<App> => {
  // Wednesday: the reset dates below are counted from here.
  const app = await open("./testing/MobileUsageApp.tsx", { ...phone, host: { params }, clock: { time: new Date(2026, 10, 25, 16, 40) } });
  await app.waitFor("id:tab:usage");
  await app.press("id:tab:usage");
  await app.waitFor("id:usage-screen");
  return app;
};
const text = (app: App) => app.texts().join("\n");
const A = "a:use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "a:use_bbbbbbbbbbbbbbbbbbbbbbbbbb";

test("限制 is the first view, with the board's sections, windows and numbers", async () => {
  const app = await start();
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:usage-screen >> text:用量")).toBe(true);
  for (const title of ["Claude Code · 2 个账号", "Codex · 3 台机器共用"]) expect(text(app)).toContain(title);
  expect(app.shows("id:limit:Claude Code:five_hour:headline >> text:96%")).toBe(true);
  expect(app.shows("id:limit:Claude Code:five_hour:logo")).toBe(true);
  expect(app.shows("id:limit:Claude Code:five_hour:reset >> text:3 小时 41 分钟后重置 · 今天 20:21")).toBe(true);
  expect(app.shows("id:limit:Claude Code:weekly:headline >> text:45%")).toBe(true);
  expect(app.shows(`id:limit:Claude Code:weekly:${A}:value:low >> text:7%`)).toBe(true);
  expect(app.shows(`id:limit:Claude Code:weekly:${B}:value >> text:83%`)).toBe(true);
  expect(text(app)).toContain("账号 1");
  expect(text(app)).toContain("账号 2");
  expect(app.shows("id:limit:Claude Code:weekly:reset >> text:账号 1 在 5 小时 31 分钟后重置（今天 22:11），账号 2 在 4 天 7 小时后（11月29日 周日 23:40）")).toBe(true);
  expect(app.shows("id:limit:Codex:weekly:headline >> text:92%")).toBe(true);
  expect(app.shows("id:limit:Codex:weekly:reset >> text:5 天 8 小时后重置 · 12月1日 周二 00:40")).toBe(true);
  // One bar for a window one account reports, one per account where several do; each with its even-pace tick.
  expect(app.shows("id:limit:Claude Code:five_hour:bar:pace")).toBe(true);
  expect(app.shows(`id:limit:Claude Code:weekly:${A}:bar:pace`)).toBe(true);
  expect(app.shows(`id:limit:Claude Code:weekly:${B}:bar:pace`)).toBe(true);
  expect(app.shows("id:limit:Codex:weekly:bar:pace")).toBe(true);
  expect(app.shows("label:每周 账号 1 剩余 7%")).toBe(true);
  expect(text(app)).toContain("竖线是按时间均匀使用时此刻应剩余的位置。");
  // The range belongs to 费用 and token only.
  expect(app.shows("id:usage-range")).toBe(false);
});

test("the figures under the amber threshold are amber, the others are not", async () => {
  const app = await start();
  await app.waitFor("id:usage-limits");
  expect(app.shows(`id:limit:Claude Code:weekly:${A}:value:low`)).toBe(true);
  expect(app.shows(`id:limit:Claude Code:weekly:${B}:value:low`)).toBe(false);
  expect(app.shows("id:limit:Claude Code:weekly:headline")).toBe(true);
  expect(app.shows("id:limit:Claude Code:weekly:headline:low")).toBe(false);
  expect(app.shows("id:limit:Claude Code:five_hour:headline:low")).toBe(false);
  const live = await start({ variant: "active" });
  await live.waitFor("id:usage-limits");
  // Live-style, no account ids: each machine's active account, named by the machine; 12% is amber, 64% not.
  expect(text(live)).toContain("Claude Code · 2 台机器");
  expect(live.shows("id:limit:Claude Code:five_hour:m:mac-mini:value:low")).toBe(true);
  expect(live.shows("id:limit:Claude Code:five_hour:m:dev-vm:value")).toBe(true);
  expect(live.shows("id:limit:Claude Code:five_hour:m:dev-vm:value:low")).toBe(false);
  expect(live.shows("id:limit:Claude Code:five_hour:headline >> text:38%")).toBe(true);
});

test("an account at its limit says so in amber", async () => {
  const app = await start({ variant: "limited" });
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:limit:Codex:weekly:headline:low >> text:已达上限")).toBe(true);
  expect(app.shows("id:limit:Codex:weekly:reset >> text:1 天 2 小时后重置 · 11月26日 周四 18:40")).toBe(true);
  // No figure is made up for it: no 剩余 share and no even-pace tick.
  expect(text(app)).not.toContain("剩余");
  expect(app.shows("id:limit:Codex:weekly:bar:pace")).toBe(false);
});

test("machines that cannot say are named with the reason, never with a number", async () => {
  const app = await start({ variant: "states" });
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:limit-silent:Claude Code:Mac mini")).toBe(false);
  expect(app.shows("id:limit-silent:Codex:Mac mini >> text:暂未获取到额度数据")).toBe(true);
  expect(app.shows("id:limit-silent:Codex:Mac mini >> text:当前额度未知")).toBe(false);
  expect(app.shows("id:limit-machine:dev-vm >> text:机器离线，当前额度不可用")).toBe(true);
  expect(app.shows("id:limit-machine:mbp >> text:尚未收到运行时清单")).toBe(true);
  expect(text(app)).not.toContain("%");
  expect(app.shows("id:usage-pace-note")).toBe(false);
});

test("no machine, and a lost connection, are said plainly", async () => {
  const none = await start({ variant: "none" });
  await none.waitFor("id:usage-limits-empty");
  expect(text(none)).toContain("尚无可查看的机器");
  const offline = await start({ variant: "none", offline: "1" });
  await offline.waitFor("id:usage-limits-empty");
  expect(text(offline)).toContain("未连接，当前额度不可用");
});

test("the segments switch between 限制, 费用 and token; the range appears with the figures", async () => {
  const app = await start();
  await app.waitFor("id:usage-limits");
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-cost");
  expect(app.shows("id:usage-limits")).toBe(false);
  expect(app.shows("id:usage-range >> text:30 天")).toBe(true);
  expect(app.shows("id:usage-total >> label:/^总费用，/")).toBe(true);
  expect(app.shows("id:usage-total-value >> text:/^US\\$/")).toBe(true);
  expect(text(app)).toContain("每天费用");
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-tokens");
  expect(app.shows("id:usage-cost")).toBe(false);
  expect(app.shows("id:usage-total >> label:/^处理的 token，/")).toBe(true);
  expect(text(app)).toContain("每天 token");
  await app.press("id:usage-tab:2");
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:usage-tokens")).toBe(false);
  expect(app.shows("id:usage-range")).toBe(false);
});

test("费用: totals, the by-day columns, 按运行时 and 明细; the range and the grouping change what is shown", async () => {
  const app = await start();
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-cost");
  // 30 天: one column per day.
  expect(app.shows("id:usage-col:29")).toBe(true);
  expect(app.shows("id:usage-col:30")).toBe(false);
  expect(app.shows("id:usage-bar:29:Claude Code")).toBe(true);
  // The runtimes keep one colour each, the desktop's: Claude Code fish-6, Codex fish-1.
  expect(app.viewStyle("id:usage-bar:29:Claude Code")?.backgroundColor).toBe("#ea580cff");
  expect(app.viewStyle("id:usage-bar:29:Codex")?.backgroundColor).toBe("#2563ebff");
  expect(app.shows("id:by-runtime:Claude Code")).toBe(true);
  expect(app.shows("id:by-runtime:Codex")).toBe(true);
  expect(app.shows("id:usage-detail >> text:模型排行")).toBe(true);
  expect(app.shows("id:usage-detail:row:Claude Code/claude-opus-5-5")).toBe(true);
  expect(app.shows("id:usage-types")).toBe(true);
  expect(app.shows("id:usage-stats >> text:缓存节省")).toBe(true);
  for (const section of ["usage-stats", "usage-types", "usage-detail"]) {
    expect(app.shows(`id:${section} >> text:/^US\\$/`)).toBe(true);
    expect(app.shows(`id:${section} >> text:/^\\$/`)).toBe(false);
  }
  await app.press("id:usage-detail-mode:1");
  expect(app.shows("id:usage-detail:row:mac-mini")).toBe(true);
  expect(app.shows("id:usage-detail:row:dev-vm")).toBe(true);
  // 7 天.
  await app.press("id:usage-range");
  await app.waitFor("id:choice:7d");
  await app.press("id:choice:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  expect(app.shows("id:usage-col:6")).toBe(true);
  expect(app.shows("id:usage-range >> text:7 天")).toBe(true);
  // 明细 by day replaces the machines.
  await app.press("id:usage-detail-mode:2");
  await app.waitFor("id:usage-detail:row:mac-mini", { state: "gone" });
  expect(app.shows("id:usage-detail:row:dev-vm")).toBe(false);
  expect(text(app)).toContain("月");
  // 24 小时 is hourly.
  await app.press("id:usage-range");
  await app.waitFor("id:choice:24h");
  await app.press("id:choice:24h");
  await app.waitFor("id:usage-col:23");
  expect(text(app)).toContain("每小时费用");
});

test("token: the processed total with its input and output, ranked by tokens", async () => {
  const app = await start();
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-tokens");
  expect(text(app)).toMatch(/输入 .+ · 输出 /);
  expect(app.shows("id:by-runtime:Claude Code")).toBe(true);
  // The figure follows the fixture window (the date), so only its shape is fixed.
  expect(app.shows("id:usage-total-value >> text:/^[0-9.]+B$/")).toBe(true);
  // The token view has no money: no US$, no 未定价, no 费用 in its content (the segment itself is called 费用), and 按运行时 says
  // each share of the tokens.
  expect(app.shows("id:usage-tokens >> text:/US\\$|\\$|未定价|费用/")).toBe(false);
  expect(app.shows("id:by-runtime >> label:/Claude Code，.+，占 token 的 [0-9.]+%/")).toBe(true);
  await app.press("id:usage-detail-mode:1");
  expect(app.shows("id:usage-tokens >> text:/US\\$|\\$|未定价|费用/")).toBe(false);
});

test("费用 and token without a report say 暂无数据 instead of drawing zeros", async () => {
  const app = await start({ variant: "limited" });
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-history-unavailable");
  expect(text(app)).toContain("暂无数据");
  expect(app.shows("id:usage-chart")).toBe(false);
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-history-unavailable");
});

test("refresh re-reads what the machines reported", async () => {
  const app = await start({ variant: "active" });
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:limit:Claude Code:five_hour:headline >> text:38%")).toBe(true);
  await app.press("id:fixture-report");
  // A later report is not on the page until it is asked for.
  expect(app.shows("id:limit:Claude Code:five_hour:headline >> text:38%")).toBe(true);
  await app.press("id:usage-refresh");
  await app.waitFor("id:limit:Claude Code:five_hour:headline >> text:72%");
  expect(app.shows("id:limit:Claude Code:five_hour:m:mac-mini:value:low")).toBe(false);
});

test("every control is at least 44pt", async () => {
  // One app per view: the probe's report is read once per press.
  const limits = await start();
  await limits.waitFor("id:usage-limits");
  const onLimits = await touchTargets(limits);
  for (const id of ["usage-refresh", "usage-tab:0", "usage-tab:1", "usage-tab:2", "tab:usage"]) expect(onLimits[id]).toBeDefined();
  expect(undersized(onLimits)).toEqual([]);
  const cost = await start();
  await cost.press("id:usage-tab:0");
  await cost.waitFor("id:usage-cost");
  const onCost = await touchTargets(cost);
  for (const id of ["usage-machine", "usage-runtime", "usage-range", "usage-detail-mode:0", "usage-detail-mode:1", "usage-detail-mode:2"]) expect(onCost[id]).toBeDefined();
  expect(undersized(onCost)).toEqual([]);
  const sheet = await start();
  await sheet.press("id:usage-tab:1");
  await sheet.press("id:usage-range");
  await sheet.waitFor("id:choice:7d");
  const onSheet = await touchTargets(sheet);
  expect(onSheet["choice:7d"]).toBeDefined();
  expect(undersized(onSheet)).toEqual([]);
});

test("dark mode draws every view", async () => {
  const app = await start();
  await app.waitFor("id:usage-limits");
  await app.setColorScheme("dark");
  expect(app.shows("id:limit:Claude Code:weekly:headline >> text:45%")).toBe(true);
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-cost");
  expect(app.shows("id:usage-col:29")).toBe(true);
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-tokens");
  await app.press("id:usage-tab:2");
  await app.waitFor("id:usage-limits");
  await app.setColorScheme("light");
  expect(app.shows("id:usage-pace-note")).toBe(true);
});

test("native readings on a dark phone follow the segment and enabled runtimes", async () => {
  const app = await start({ variant: "native" });
  await app.setColorScheme("dark");
  await app.waitFor("text:Gemini Models");
  expect(text(app)).toContain("会话（5 小时）");
  expect(text(app)).toContain("剩余 26% · 1 小时 30 分钟后重置");
  expect(text(app)).not.toContain("12.3k / 200k");
  await app.press("id:usage-tab:1");
  await app.waitFor("text:12.3k / 200k");
  expect(text(app)).not.toContain("不可见");
  expect(text(app)).not.toContain("Gemini Models");
  await app.press("id:usage-tab:0");
  expect(text(app)).not.toContain("12.3k / 200k");
});


test("a 15% quota leads healthy windows and relay balance while native counters stay on the token tab", async () => {
  const app = await start({ variant: "mixed" });
  await app.waitFor("id:limit:Codex:weekly:headline:low");
  const body = text(app);
  expect(body.indexOf("Codex · 每周")).toBeLessThan(body.indexOf("Claude Code · 会话"));
  expect(body).not.toContain("72.5k");
  expect(body).not.toContain("72513");
  expect(body).not.toContain("18.4k");
  expect(body).not.toContain("今日输入");
  expect(body).not.toContain("隐藏运行时计数");
  expect(body).toContain("27%");
  expect(body).toContain("relay.example");
  expect(body).toContain("$42.80");
  expect(body).toContain("$17.20");
  expect(app.shows("id:usage-readings:所有运行时:0 >> text:已用")).toBe(true);
  expect(app.shows("id:usage-readings:所有运行时:0 >> text:$17.20")).toBe(true);
  expect(app.shows("text:Antigravity · 每周")).toBe(true);
  expect(app.shows("id:usage-readings:OpenCode:0")).toBe(false);
  expect(app.shows("id:usage-readings:Antigravity:0 >> text:/更新于/")).toBe(true);
  expect(app.shows("id:limit-silent:OpenCode:Mac mini")).toBe(false);
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-readings:Antigravity >> text:72.5k token");
  expect(app.shows("id:usage-readings:Antigravity >> text:今日输入")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> text:今日输出")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> text:18.4k token")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> label:72,513 token")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> label:18,401 token")).toBe(true);
  expect(text(app)).not.toContain("72513");
  expect(text(app)).not.toContain("27%");
  expect(text(app)).not.toContain("隐藏运行时计数");
  expect(app.shows("id:usage-readings:OpenCode")).toBe(false);
  await app.press("id:usage-tab:2");
  await app.waitFor("id:limit:Codex:weekly:headline:low");
  expect(text(app)).toContain("27%");
  expect(text(app)).not.toContain("72.5k");
});

test("Codex probe retry respects provider and machine filters and recovers the actual quota", async () => {
  const app = await start({ variant: "probe" });
  const retry = "id:codex-probe-retry:mac-mini";
  await app.waitFor(retry);
  expect(text(app)).toContain("Codex 登录状态暂时无法确认");
  expect(app.shows("id:limit:Codex:weekly")).toBe(false);
  await app.press("id:usage-runtime");
  await app.press("id:choice:Claude Code");
  await app.waitFor(retry, { state: "gone" });
  await app.press("id:usage-runtime");
  await app.press("id:choice:Codex");
  await app.waitFor(retry);
  await app.press("id:usage-machine");
  await app.press("id:choice:dev-vm");
  await app.waitFor(retry, { state: "gone" });
  await app.press("id:usage-machine");
  await app.press("id:choice:mac-mini");
  await app.waitFor(retry);
  await app.press("id:usage-tab:1");
  await app.waitFor(retry);
  await app.press(retry);
  await app.waitFor(retry, { state: "gone" });
  await app.press("id:usage-tab:2");
  await app.waitFor("id:limit:Codex:weekly:headline >> text:87%");
});

test("environment and provider filters scope quotas, chart and ranking together", async () => {
  const app = await start();
  await app.press("id:usage-machine");
  await app.press("id:choice:mac-mini");
  await app.waitFor("id:usage-machine >> text:Mac mini");
  await app.press("id:usage-runtime");
  await app.press("id:choice:Codex");
  await app.waitFor("id:usage-runtime >> text:Codex");
  expect(app.shows("id:limit:Claude Code:weekly")).toBe(false);
  await app.press("id:usage-tab:0");
  // Mac mini shares the quota, but the fixture's Codex usage was on the other machines.
  await app.waitFor("id:usage-history-empty");
  await app.press("id:usage-runtime");
  await app.press("id:choice:Claude Code");
  await app.waitFor("id:by-runtime:Claude Code");
  expect(app.shows("id:by-runtime:Codex")).toBe(false);
  expect(app.shows("id:usage-detail:row:Claude Code/claude-opus-5-5")).toBe(true);
  await app.press("id:usage-detail-mode:1");
  expect(app.shows("id:usage-detail:row:dev-vm")).toBe(false);
});

for (const [chart, id] of [["stacked", "usage-stacked"], ["cumulative_matrix", "usage-matrix"]] as const) {
  test(`the saved ${chart} style applies to both phone metrics`, async () => {
    const app = await start({ chart });
    await app.press("id:usage-tab:0");
    await app.waitFor(`id:${id}`);
    await app.press("id:usage-tab:1");
    await app.waitFor("id:usage-tokens");
    expect(app.shows(`id:${id}`)).toBe(true);
  });
}

test("the mobile cache write premium puts the minus sign before the currency", async () => {
  const app = await start({ variant: "negative" });
  await app.press("id:usage-tab:0");
  await app.waitFor("text:−US$0.50");
  expect(text(app)).not.toContain("US$-0.50");
  app.dispose();
});

test("history filters include signed-out providers for cost and tokens only", async () => {
  const app = await start({ variant: "history" });
  await app.press("id:usage-runtime");
  await app.waitFor("id:choice:Claude Code");
  expect(app.shows("id:choice:Codex")).toBe(false);
  await app.press("id:choice-close");
  await app.press("id:usage-tab:0");
  await app.press("id:usage-runtime");
  await app.press("id:choice:Codex");
  await app.waitFor("id:by-runtime:Codex");
  expect(app.shows("id:by-runtime:Claude Code")).toBe(false);
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-runtime >> text:Codex");
  expect(app.shows("id:by-runtime:Codex")).toBe(true);
  await app.press("id:usage-tab:2");
  await app.waitFor("id:usage-runtime >> text:所有提供方");
  app.dispose();
});

test("a limited provider precedes non-series quotas and other low windows ordered by remaining share", async () => {
  const app = await start({ variant: "priority" });
  await app.waitFor("id:limit:Antigravity:weekly:headline:low >> text:5%");
  expect(app.shows("id:limit:Codex:weekly:headline:low >> text:已达上限")).toBe(true);
  expect(app.shows("id:limit:Claude Code:five_hour:headline:low >> text:15%")).toBe(true);
  const body = text(app);
  expect(body.indexOf("已达上限")).toBeLessThan(body.indexOf("Antigravity · 每周"));
  expect(body.indexOf("Antigravity · 每周")).toBeLessThan(body.indexOf("Claude Code · 会话"));
  app.dispose();
});

test("phone settings can override the legacy local chart style for both metrics", async () => {
  const app = await start({ chart: "stacked" });
  await app.press("id:tab:settings");
  await app.waitFor("id:row:usage-chart-style >> text:交互堆叠细柱");
  await app.press("id:row:usage-chart-style");
  await app.press("id:choice:cumulative_matrix");
  await app.waitFor("id:row:usage-chart-style >> text:累计与矩阵");
  await app.press("id:tab:usage");
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-matrix");
  await app.press("id:usage-tab:1");
  expect(app.shows("id:usage-matrix")).toBe(true);
  app.dispose();
});
