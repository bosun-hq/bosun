// What Mobile-Usage says, as data: the 限制 sections (accounts, shared accounts, the mean headline, amber, resets, the
// states that cannot report) and the 费用 / token figures. Headless: `nsh test MobileUsageModel.test.ts`.
import { expect, test } from "nsh/test";
import type { RuntimeLimitSummary } from "@bosun/identity";
import type { MachineQuota, RuntimeQuota } from "./src/data/usage-quota";
import type { UsageDay } from "./src/data/limits";
import type { LiveUsageHistory } from "./src/data/usage-history";
import { VISIBLE_RUNTIMES } from "./src/data/runtime-registry";
import { limitsView } from "./src/ui/mobile/usageLimitsModel";
import { chartOf, detailLines, labelledColumns, reportNotes, runtimeRows, summaryOf } from "./src/ui/mobile/usageCostModel";

const NOW = Date.parse("2026-11-25T16:40:00");
const MIN = 60_000;
const win = (window: RuntimeLimitSummary["window"], remaining: number | null, minutes: number | null, limited = false): RuntimeLimitSummary =>
  ({ window, remaining, resetAt: minutes === null ? null : NOW + minutes * MIN, observedAt: NOW, limited });
const reported = (id: string, name: string, runtimes: RuntimeQuota[]): MachineQuota => ({ id, name, state: "reported", runtimes });
const claude = (accounts: { id: string; windows: RuntimeLimitSummary[] }[]): RuntimeQuota =>
  ({ runtime: "Claude Code", accountCount: accounts.length, login: "logged_in", windows: [], accounts });

test("each visible V1 provider with a quota appears in registry order, including providers without usage history", () => {
  const entries = [...VISIBLE_RUNTIMES].reverse().map(({ label }): RuntimeQuota => ({
    runtime: label, login: "logged_in", accountCount: 1, windows: [win("five_hour", 0.5, 60)],
  }));
  const view = limitsView([reported("mini", "Mac mini", entries)], "connected", NOW);
  expect(view.sections.map(section => [section.runtime, section.blocks[0]!.headline.text])).toEqual(
    VISIBLE_RUNTIMES.map(({ label }) => [label, "50%"]));
  expect(view.sections.some(section => section.runtime === "Antigravity")).toBe(true);
});

test("two Claude accounts and one Codex account on three machines are the board's numbers", () => {
  const codex = (): RuntimeQuota => ({ runtime: "Codex", accountCount: 1, login: "logged_in", windows: [],
    accounts: [{ id: "use_c", windows: [win("weekly", 0.92, (5 * 24 + 8) * 60)] }] });
  const view = limitsView([
    reported("mini", "Mac mini", [claude([{ id: "use_a", windows: [win("five_hour", 0.96, 221), win("weekly", 0.07, 331)] }]), codex()]),
    reported("mbp", "MacBook Pro", [claude([{ id: "use_b", windows: [win("weekly", 0.83, (4 * 24 + 7) * 60)] }]), codex()]),
    reported("vm", "dev-vm", [codex()]),
  ], "connected", NOW);
  expect(view.sections.map((s) => s.title)).toEqual(["Claude Code · 2 个账号", "Codex · 3 台机器共用"]);
  const [cl, cx] = view.sections;
  expect(cl!.blocks.map((b) => b.label)).toEqual(["会话（5 小时）", "每周"]);
  const session = cl!.blocks[0]!;
  expect(session.headline.text).toBe("96%");
  expect(session.rows).toHaveLength(1);
  expect(session.reset).toBe("3 小时 41 分钟后重置 · 今天 20:21");
  expect(Math.abs(session.rows[0]!.pace! - 221 / 300)).toBeLessThan(1e-9);
  const weekly = cl!.blocks[1]!;
  // The mean of the accounts that report: (7 + 83) / 2.
  expect(weekly.headline.text).toBe("45%");
  expect(weekly.rows.map((r) => [r.label, r.value, r.low])).toEqual([["账号 1", "7%", true], ["账号 2", "83%", false]]);
  expect(weekly.headline.low).toBe(false);
  expect(weekly.reset).toBe("账号 1 在 5 小时 31 分钟后重置（今天 22:11），账号 2 在 4 天 7 小时后（11月29日 周日 23:40）");
  expect(cx!.blocks).toHaveLength(1);
  expect(cx!.blocks[0]!.headline.text).toBe("92%");
  expect(cx!.blocks[0]!.reset).toBe("5 天 8 小时后重置 · 12月1日 周二 00:40");
  expect(view.paced).toBe(true);
  expect(view.empty).toBeNull();
});

test("a model's weekly window resets like the weekly one above it and says so once", () => {
  const view = limitsView([reported("mini", "Mac mini", [claude([
    { id: "use_a", windows: [win("weekly", 0.07, 331), { ...win("weekly", 0.42, 331), model: "Fable" } as RuntimeLimitSummary] },
    { id: "use_b", windows: [win("weekly", 0.83, 6000), { ...win("weekly", 1, 6000), model: "Fable" } as RuntimeLimitSummary] },
  ])])], "connected", NOW);
  const blocks = view.sections[0]!.blocks;
  expect(blocks.map((b) => b.label)).toEqual(["每周", "每周 · Fable"]);
  expect(blocks[1]!.headline.text).toBe("71%");
  expect(blocks[0]!.reset).not.toBeNull();
  expect(blocks[1]!.reset).toBeNull();
});

test("the same account reported by two machines keeps the latest observation of each window", () => {
  const older = { ...win("weekly", 0.9, 600), observedAt: NOW - 5 * MIN };
  const newer = { ...win("weekly", 0.5, 600), observedAt: NOW };
  const view = limitsView([
    reported("a", "A", [claude([{ id: "use_x", windows: [older] }])]),
    reported("b", "B", [claude([{ id: "use_x", windows: [newer] }])]),
  ], "connected", NOW);
  const s = view.sections[0]!;
  expect(s.title).toBe("Claude Code · 2 台机器共用");
  expect(s.blocks[0]!.headline.text).toBe("50%");
});

test("without account ids each machine's active account is one row, named by the machine", () => {
  const active = (r: number): RuntimeQuota => ({ runtime: "Claude Code", accountCount: 1, login: "logged_in", windows: [win("five_hour", r, 95)] });
  const view = limitsView([reported("a", "Mac mini", [active(0.12)]), reported("b", "dev-vm", [active(0.64)])], "connected", NOW);
  const s = view.sections[0]!;
  expect(s.title).toBe("Claude Code · 2 台机器");
  const rows = s.blocks[0]!.rows;
  expect(rows.map((r) => r.label)).toEqual(["Mac mini", "dev-vm"]);
  expect(rows[0]!.low).toBe(true);
  expect(rows[1]!.low).toBe(false);
});

test("amber is at or under 15%, at a limit, and not above", () => {
  const rows = (r: number | null, limited = false) => limitsView([reported("a", "A", [claude([{ id: "use_a", windows: [win("weekly", r, 600, limited)] }])])], "connected", NOW)
    .sections[0]!.blocks[0]!;
  expect(rows(0.149).headline.low).toBe(true);
  expect(rows(0.15).headline.low).toBe(true);
  expect(rows(0.151).headline.low).toBe(false);
  expect(rows(0.9, true).headline.low).toBe(true);
  expect(rows(null, true).headline).toMatchObject({ kind: "limited", text: "已达上限" });
  expect(rows(null).headline).toMatchObject({ kind: "unknown", text: "未知" });
  expect(rows(null).rows[0]!.pace).toBeNull();
});

test("a reset within 24 hours but past midnight is 明天; a past reset keeps today's text alone", () => {
  const reset = (minutes: number) => limitsView([reported("a", "A", [claude([{ id: "use_a", windows: [win("weekly", 0.5, minutes)] }])])], "connected", NOW)
    .sections[0]!.blocks[0]!.reset;
  expect(reset(10 * 60)).toBe("10 小时后重置 · 明天 02:40");
  expect(reset(-5)).toBe("不到 1 分钟后重置");
});

test("a window with no reset time says so, and draws no pace tick", () => {
  const block = limitsView([reported("a", "A", [claude([{ id: "use_a", windows: [win("weekly", 0.5, null)] }])])], "connected", NOW).sections[0]!.blocks[0]!;
  expect(block.reset).toBe("重置时间未知");
  expect(block.rows[0]!.pace).toBeNull();
});

test("machines that cannot report, and runtimes without figures, say why instead of inventing numbers", () => {
  const view = limitsView([
    reported("a", "Mac mini", [
      { runtime: "Claude Code", accountCount: 0, login: "logged_out", windows: [] },
      { runtime: "Codex", accountCount: 1, login: "logged_in", windows: [] },
      { runtime: "Antigravity", accountCount: null, login: "unknown", windows: [] },
    ]),
    { id: "b", name: "dev-vm", state: "offline" },
    { id: "c", name: "MacBook Pro", state: "inventory_unknown" },
    { id: "d", name: "Gone", state: "presence_unknown" },
  ], "connected", NOW);
  expect(view.sections.map((s) => [s.runtime, s.blocks.length, s.silent.map((x) => x.text)])).toEqual([
    ["Claude Code", 0, ["未登录"]], ["Codex", 0, ["暂未获取到额度数据"]], ["Antigravity", 0, ["未能确认登录状态"]],
  ]);
  expect(view.machines.map((m) => [m.name, m.text])).toEqual([
    ["dev-vm", "机器离线，当前额度不可用"], ["MacBook Pro", "尚未收到运行时清单"], ["Gone", "在线状态未知，当前额度不可用"],
  ]);
  expect(view.paced).toBe(false);
});

test("no machine: connected or not", () => {
  expect(limitsView([], "connected", NOW).empty).toBe("尚无可查看的机器");
  expect(limitsView([], "reconnecting", NOW).empty).toBe("未连接，当前额度不可用");
});

// ---------------------------------------------------------------------------------------------
// 费用 / token

const day = (d: string, machineId: string, runtime: UsageDay["runtime"], cost: number, tokens: number, unpriced = 0): UsageDay =>
  ({ day: d, machineId, runtime, account: null, inputTokens: tokens, outputTokens: 0, costUsd: cost, requests: 2, unpriced });
const report = (usage: UsageDay[], extra: Partial<LiveUsageHistory> = {}): LiveUsageHistory => ({
  usage, buckets: ["2026-11-23", "2026-11-24", "2026-11-25"], days: ["2026-11-23", "2026-11-24", "2026-11-25"],
  lastScanAt: NOW, stale: false, partial: false, foldedAccounts: false, unpriced: false, hasPrice: true, ...extra,
});
const none = { machineId: null, runtime: null, account: null };
const usage = [
  day("2026-11-23", "mini", "Claude Code", 30, 3_000_000), day("2026-11-24", "mini", "Claude Code", 10, 1_000_000),
  day("2026-11-24", "vm", "Codex", 20, 2_000_000), day("2026-11-25", "vm", "Codex", 0, 500_000, 2),
];

test("the summary is the chosen metric's total with its honest note", () => {
  expect(summaryOf(report(usage), none, "cost")).toEqual({ label: "总费用", value: "US$60.00", note: "按 API 价格估算" });
  expect(summaryOf(report(usage, { unpriced: true }), none, "cost").note).toBe("按 API 价格估算，部分请求缺少价格");
  expect(summaryOf(report(usage, { hasPrice: false }), none, "cost")).toEqual({ label: "总费用", value: "未定价", note: "缺少估算价格" });
  expect(summaryOf(report(usage), none, "tokens")).toEqual({ label: "处理的 token", value: "6.5M", note: "输入 6.5M · 输出 0" });
});

test("caveats follow the report", () => {
  expect(reportNotes(report(usage))).toEqual([]);
  expect(reportNotes(report(usage, { partial: true, foldedAccounts: true }))).toEqual(["部分机器的统计缺失或尚未更新。", "部分账号的记录仅计入所有账号的合计。"]);
});

test("按运行时 lists each runtime with its value, share and the other metric; an unpriced runtime says so", () => {
  const cost = runtimeRows(usage, none, "cost");
  expect(cost.map((r) => [r.runtime, r.amount])).toEqual([["Claude Code", "US$40.00"], ["Codex", "US$20.00"]]);
  expect(cost[0]!.facts).toBe("占费用的 66.7% · 4M token");
  const unpriced = runtimeRows([day("2026-11-23", "vm", "Codex", 0, 1_000_000, 2)], none, "cost");
  expect(unpriced[0]!.amount).toBe("未定价");
  expect(runtimeRows(usage, none, "tokens").map((r) => r.amount)).toEqual(["4M", "2.5M"]);
});

test("the by-day chart: one column per bucket, scaled to the plot, buckets without a report are missing not zero", () => {
  const chart = chartOf(report(usage, { buckets: ["2026-11-22", ...report(usage).buckets], days: report(usage).buckets }), none, "cost", 100);
  expect(chart.columns.map((c) => [c.label, c.missing])).toEqual([["11/22", true], ["11/23", false], ["11/24", false], ["11/25", false]]);
  const top = chart.ticks[chart.ticks.length - 1]!;
  expect(top.y).toBe(0);
  expect(chart.ticks[0]).toMatchObject({ value: 0, y: 100 });
  // The 24th: Claude 10 under Codex 20 (top segment first), together 30, the top of the axis.
  const col = chart.columns[2]!;
  expect(col.segments.map((s) => s.runtime)).toEqual(["Codex", "Claude Code"]);
  expect(Math.round(col.segments[0]!.height)).toBe(67);
  expect(Math.round(col.segments[1]!.height)).toBe(33);
  expect(chart.summary).toBe("每天费用，4 天，最高 US$30.00");
  expect(labelledColumns(chart)).toEqual(new Set([0, 1, 2, 3]));
});

test("a long range labels one column a week and always the last", () => {
  const buckets = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const chart = chartOf(report([], { buckets, days: buckets }), none, "cost", 100);
  const labels = [...labelledColumns(chart)];
  expect(labels).toContain(29);
  expect(labels.slice(0, 3)).toEqual([0, 7, 14]);
});

test("明细 by machine and by day: the chosen metric first, 未定价 where nothing was priced", () => {
  const name = (id: string) => ({ mini: "Mac mini", vm: "dev-vm" })[id] ?? id;
  const machines = detailLines(usage, none, "machine", "cost", name);
  expect(machines.map((r) => [r.label, r.primary])).toEqual([["Mac mini", "US$40.00"], ["dev-vm", "US$20.00 · 部分"]]);
  const days = detailLines(usage, none, "day", "cost", name);
  expect(days.map((r) => r.key)).toEqual(["2026-11-25", "2026-11-24", "2026-11-23"]);
  const unpriced = days[0]!;
  expect(unpriced.primary).toBe("未定价");
  expect(unpriced.muted).toBe(true);
  expect(unpriced.facts).toBe("500k token");
  const tokens = detailLines(usage, none, "machine", "tokens", name);
  expect(tokens.map((r) => r.primary)).toEqual(["4M", "2.5M"]);
});
