// The usage page's 费用 / token switch (#302): the token view has no money anywhere, the cost view still has it, and
// both stay honest about a model nobody priced. Pure view models, no UI.
import { expect, test } from "bun:test";
import type { UsageDay } from "../../apps/client/src/data/limits";
import type { LiveUsageHistory } from "../../apps/client/src/data/usage-history";
import { detailColumns } from "../../apps/client/src/ui/usage/detailColumns";
import { chartOf, detailLines, runtimeRows, summaryOf } from "../../apps/client/src/ui/mobile/usageCostModel";
import { perDay, type DetailMode } from "../../apps/client/src/data/usageModel";
import { runtimeLines, tipText, usageViewFor } from "../../apps/client/src/data/usageView";

const NOW = Date.parse("2026-11-25T16:40:00Z");
const DAYS = ["2026-11-23", "2026-11-24", "2026-11-25"];
const none = { machineId: null, runtime: null, account: null };

const day = (d: string, machineId: string, runtime: UsageDay["runtime"], costUsd: number, tokens: number, unpriced = 0,
  models?: UsageDay["models"]): UsageDay =>
  ({ day: d, machineId, runtime, account: null, inputTokens: tokens, outputTokens: 0, costUsd, requests: 2, unpriced, models });

const usage: UsageDay[] = [
  day("2026-11-23", "mini", "Claude Code", 30, 3_000_000, 0, [
    { model: "claude-opus-5-5", inputTokens: 2_000_000, outputTokens: 0, estimatedCostUsd: 24 },
    { model: "claude-sonnet-5-5", inputTokens: 1_000_000, outputTokens: 0, estimatedCostUsd: 6 },
  ]),
  day("2026-11-24", "vm", "Codex", 20, 2_000_000, 0, [{ model: "gpt-6-astra", inputTokens: 2_000_000, outputTokens: 0, estimatedCostUsd: 20 }]),
  day("2026-11-25", "vm", "Codex", 0, 500_000, 2, [{ model: "codex-auto-review", inputTokens: 500_000, outputTokens: 0, estimatedCostUsd: null }]),
];
const report = (extra: Partial<LiveUsageHistory> = {}): LiveUsageHistory => ({
  usage, buckets: DAYS, days: DAYS, lastScanAt: NOW, stale: false, partial: false, foldedAccounts: false, unpriced: true, hasPrice: true, ...extra,
});
const name = (id: string) => ({ mini: "Mac mini", vm: "dev-vm" })[id] ?? id;
const GROUPS: DetailMode[] = ["model", "machine", "day"];
const input = (detail: DetailMode, hourly: boolean, r = report()) => ({ report: r, filter: none, detail, hourly, machineName: name });

test("cost view exposes a scoped premium and distinguishes measured zero from missing data", () => {
  const measured = report({ usage: [
    { ...usage[0]!, fastExtraUsd: 12 },
    { ...usage[1]!, fastExtraUsd: 0 },
    { ...usage[2]!, day: "2026-11-22", fastExtraUsd: 7 },
  ] });
  expect(usageViewFor("cost", input("model", false, measured)).fastExtraUsd).toBe(12);
  expect(usageViewFor("cost", { ...input("model", false, measured), filter: { ...none, machineId: "vm" } }).fastExtraUsd)
    .toBe(0);
  expect(usageViewFor("cost", input("model", false)).fastExtraUsd).toBeNull();
});

const fastTile = (r: LiveUsageHistory, filter = none) => usageViewFor("cost", { ...input("model", false, r), filter }).tiles.find((t) => t.id === "fast-extra")!;

test("the 快速模式额外花费 tile shows an observed premium, $0.00 for a measured zero, and 暂无数据 for none", () => {
  const withPremium = (a: number | undefined, b: number | undefined) => report({ usage: [
    { ...usage[0]!, ...(a !== undefined && { fastExtraUsd: a }) },
    { ...usage[1]!, ...(b !== undefined && { fastExtraUsd: b }) },
    ...usage.slice(2),
  ] });
  expect(fastTile(withPremium(12.5, undefined))).toMatchObject({ label: "快速模式额外花费", value: "US$12.50" });
  expect(fastTile(withPremium(12.5, undefined)).empty).toBeUndefined();
  expect(fastTile(withPremium(12.5, undefined)).note).toBeUndefined();
  // Some days with a premium, some without: the observed days add up, the others add nothing (not a zero, not a failure).
  expect(fastTile(withPremium(12.5, 0.25)).value).toBe("US$12.75");
  expect(fastTile(withPremium(0, undefined))).toMatchObject({ value: "US$0.00" });
  expect(fastTile(withPremium(0, undefined)).empty).toBeUndefined();
  expect(fastTile(withPremium(0.004, undefined)).value).toBe("<US$0.01");
  // Nothing observed in the selection: the board's empty state, never a placeholder like 不适用.
  expect(fastTile(report())).toMatchObject({ value: "—", note: "暂无数据", empty: true });
  expect(fastTile(withPremium(12.5, undefined), { ...none, machineId: "vm" })).toMatchObject({ value: "—", note: "暂无数据", empty: true });
  // Values outside the range of an observed estimate are not measurements.
  expect(fastTile(withPremium(-1, Number.NaN)).empty).toBe(true);
  // A day outside the selected buckets does not count.
  expect(fastTile(report({ usage: [{ ...usage[0]!, day: "2026-10-01", fastExtraUsd: 9 }, ...usage.slice(1)] })).empty).toBe(true);
  expect(JSON.stringify(usageViewFor("cost", input("model", false)).tiles)).not.toContain("不适用");
});

test("the per-runtime row adds the extra only when that runtime's value is a number", () => {
  const rows = report({ usage: [{ ...usage[0]!, fastExtraUsd: 3 }, ...usage.slice(1)] });
  const view = usageViewFor("cost", input("model", false, rows));
  expect(view.runtimes.map((r) => [r.key, r.fastExtraUsd, r.facts])).toEqual([
    ["Claude Code", 3, "占费用的 60.0% · 3M token · 快速模式额外 US$3.00"],
    ["Codex", null, "占费用的 40.0% · 2.5M token"],
  ]);
  // Two days of one runtime: the observed day counts, the day without a value adds nothing.
  const codex = report({ usage: [usage[0]!, { ...usage[1]!, fastExtraUsd: 1.5 }, usage[2]!] });
  expect(usageViewFor("cost", input("model", false, codex)).runtimes.map((r) => r.facts)).toEqual([
    "占费用的 60.0% · 3M token", "占费用的 40.0% · 2.5M token · 快速模式额外 US$1.50",
  ]);
  // A measured zero is a number: it says so.
  const zero = usageViewFor("cost", input("model", false, report({ usage: [{ ...usage[0]!, fastExtraUsd: 0 }, ...usage.slice(1)] })));
  expect(zero.runtimes[0]!.facts).toBe("占费用的 60.0% · 3M token · 快速模式额外 US$0.00");
  // No runtime has a value: no row mentions the extra.
  expect(usageViewFor("cost", input("model", false)).runtimes.map((r) => r.facts).join("\n")).not.toContain("快速模式");
  // The phone's row reads from the same lines, and counts only the selected buckets.
  expect(runtimeRows(rows.usage, none, "cost", DAYS).map((r) => r.facts)).toEqual([
    "占费用的 60.0% · 3M token · 快速模式额外 US$3.00", "占费用的 40.0% · 2.5M token",
  ]);
});

test("the token view has no fast-mode tile, no premium and no currency even when the report carries one", () => {
  const rows = report({ usage: usage.map((row) => ({ ...row, fastExtraUsd: 2 })) });
  for (const detail of GROUPS) {
    const view = usageViewFor("tokens", input(detail, false, rows));
    expect(view.tiles.map((t) => t.id)).toEqual(["tokens"]);
    expect(JSON.stringify(view)).not.toMatch(MONEY);
    expect(JSON.stringify(view)).not.toContain("快速模式");
    expect(keysOf(view).filter((k) => /fast/i.test(k))).toEqual([]);
  }
  expect(runtimeRows(rows.usage, none, "tokens", DAYS).map((r) => r.facts).join("\n")).not.toMatch(MONEY);
});

// Currency in any shape the page writes it, and the words that only a price brings.
const MONEY = /US\$|\$|¥|未定价|费用|部分|缓存节省|快速模式额外花费|估算/;
const COST_KEY = /cost|price|usd/i;

const keysOf = (value: unknown, out: string[] = []): string[] => {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) { out.push(k); keysOf(v, out); }
  }
  return out;
};

test("the token view of every tab has no currency string and no cost field", () => {
  for (const detail of GROUPS) {
    for (const hourly of [false, true]) {
      const view = usageViewFor("tokens", input(detail, hourly));
      const text = JSON.stringify(view);
      expect(text).not.toMatch(MONEY);
      expect(keysOf(view).filter((k) => COST_KEY.test(k))).toEqual([]);
      expect(view.breakdowns).toBe(false);
      expect(view.detail.columns).not.toContain("cost");
    }
  }
  // 总览 even when no price exists at all: the token view is the same, never "未定价".
  const unknown = usageViewFor("tokens", input("model", false, report({ hasPrice: false })));
  expect(JSON.stringify(unknown)).not.toMatch(MONEY);
  expect(unknown.chart.visible).toBe(true);
});

test("the token view's 总览 is tokens: headline, per-runtime share of tokens, hourly token chart", () => {
  const view = usageViewFor("tokens", input("machine", true));
  expect(view.tiles.map((t) => [t.id, t.label, t.value])).toEqual([["tokens", "处理的 token", "5.5M"]]);
  expect(view.runtimes.map((r) => [r.key, r.amount, r.facts])).toEqual([
    ["Claude Code", "3M", "占 token 的 54.5%"], ["Codex", "2.5M", "占 token 的 45.5%"],
  ]);
  expect(view.chart).toEqual({ title: "每小时 token", unit: "token", visible: true });
});

test("the token view's 明细 is token and 占比 of tokens, sorted by tokens", () => {
  const models = usageViewFor("tokens", input("model", false)).detail.rows;
  expect(models.map((r) => [r.label, r.tokens, r.share])).toEqual([
    ["claude-opus-5-5", "2M", "36.4%"], ["gpt-6-astra", "2M", "36.4%"], ["claude-sonnet-5-5", "1M", "18.2%"], ["codex-auto-review", "500k", "9.1%"],
  ]);
  const machines = usageViewFor("tokens", input("machine", false)).detail.rows;
  expect(machines.map((r) => [r.label, r.tokens, r.share])).toEqual([["Mac mini", "3M", "54.5%"], ["dev-vm", "2.5M", "45.5%"]]);
});

test("the cost view still shows money: total, per-runtime cost and share of cost, cost by model with 占比 of cost", () => {
  const view = usageViewFor("cost", input("model", false));
  expect(view.tiles.map((t) => [t.id, t.value])).toEqual([["total", "US$50.00"], ["tokens", "5.5M"], ["cache-saved", "—"], ["fast-extra", "—"]]);
  expect(view.chart).toEqual({ title: "每天费用", unit: "US$", visible: true });
  expect(view.breakdowns).toBe(true);
  expect(view.runtimes.map((r) => [r.key, r.amount, r.facts])).toEqual([
    ["Claude Code", "US$30.00", "占费用的 60.0% · 3M token"], ["Codex", "US$20.00", "占费用的 40.0% · 2.5M token"],
  ]);
  expect(view.detail.columns).toEqual(["runtime", "token", "share", "cost"]);
  // Shares are of the cost, largest cost first, and a model with no price is 未定价 with no share.
  expect(view.detail.rows.map((r) => [r.label, r.cost, r.share])).toEqual([
    ["claude-opus-5-5", "US$24.00", "48.0%"], ["gpt-6-astra", "US$20.00", "40.0%"], ["claude-sonnet-5-5", "US$6.00", "12.0%"],
    ["codex-auto-review", "未定价", "—"],
  ]);
  expect(view.detail.rows.at(-1)).toMatchObject({ costMuted: true, shareMuted: true });
  expect(view.detail.rows.reduce((sum, r) => sum + (r.share === "—" ? 0 : parseFloat(r.share)), 0)).toBeCloseTo(100, 5);
});

test("the cost view keeps 未定价 honest: a runtime, a day and the total without any price", () => {
  const cost = usageViewFor("cost", input("day", false));
  expect(cost.detail.rows.find((r) => r.key === "2026-11-25")).toMatchObject({ cost: "未定价", share: "—" });
  const priceless = [day("2026-11-25", "vm", "Codex", 0, 1_000_000, 2)];
  const view = usageViewFor("cost", input("machine", false, report({ usage: priceless, hasPrice: false })));
  expect(view.tiles[0]).toMatchObject({ value: "未定价", note: "缺少估算价格" });
  expect(view.chart.visible).toBe(false);
  expect(view.runtimes[0]).toMatchObject({ amount: "未定价", facts: "1M token" });
});

test("the phone's rows follow the same rule", () => {
  expect(summaryOf(report(), none, "tokens")).toEqual({ label: "处理的 token", value: "5.5M", note: "输入 5.5M · 输出 0" });
  const tokens = [
    ...runtimeRows(usage, none, "tokens").flatMap((r) => [r.amount, r.facts]),
    ...GROUPS.filter((g) => g !== "model").flatMap((g) => detailLines(usage, none, g, "tokens", name).flatMap((r) => [r.primary, r.facts])),
    chartOf(report(), none, "tokens", 100).summary,
    ...chartOf(report(), none, "tokens", 100).ticks.map((t) => t.label),
  ].join("\n");
  expect(tokens).not.toMatch(MONEY);
  expect(runtimeRows(usage, none, "tokens").map((r) => r.facts)).toEqual(["占 token 的 54.5%", "占 token 的 45.5%"]);
  expect(detailLines(usage, none, "machine", "cost", name).map((r) => [r.primary, r.facts])).toEqual([
    ["US$30.00", "占费用的 60.0% · 3M token"], ["US$20.00 · 部分", "占费用的 40.0% · 2.5M token"],
  ]);
});

test("chart tooltips say tokens only in the token view", () => {
  const rows = perDay(usage, none, "tokens", DAYS);
  for (const row of rows) {
    expect(tipText("tokens", row)).not.toMatch(MONEY);
    for (const runtime of ["Claude Code", "Codex", "DSH"] as const) expect(tipText("tokens", row, runtime)).not.toMatch(MONEY);
  }
  expect(tipText("tokens", rows[0]!)).toBe("3,000,000");
  const costRows = perDay(usage, none, "cost", DAYS);
  expect(tipText("cost", costRows[0]!)).toBe("US$30.00");
  expect(tipText("cost", costRows[2]!)).toBe("未定价");
});

test("cost shares of models are of the total cost: usage without a model breakdown stays in the denominator", () => {
  // An old writer reported 10 of cost on another machine without any model figures.
  const withOld = [...usage, day("2026-11-24", "old", "Claude Code", 10, 100_000)];
  const view = usageViewFor("cost", input("model", false, report({ usage: withOld })));
  expect(view.detail.rows.map((r) => [r.label, r.share])).toEqual([
    ["claude-opus-5-5", "40.0%"], ["gpt-6-astra", "33.3%"], ["claude-sonnet-5-5", "10.0%"], ["codex-auto-review", "—"],
  ]);
  // Attributed 50 of a total 60: the shares sum to 50/60, below 100%.
  const sum = view.detail.rows.reduce((s, r) => s + (r.share === "—" ? 0 : parseFloat(r.share)), 0);
  expect(sum).toBeCloseTo((50 / 60) * 100, 0);
  expect(sum).toBeLessThan(100);
  // The headline is the same total the denominator uses.
  expect(view.tiles[0]!.value).toBe("US$60.00");
  expect(JSON.stringify(usageViewFor("tokens", input("model", false, report({ usage: withOld }))))).not.toMatch(MONEY);
});

test("the token table drops the cost column and keeps its share where the cost table drops it", () => {
  for (const width of [700, 960, 1200, 1440]) {
    const tokens = detailColumns(width, width < 760, false);
    expect(tokens.cost).toBe(0);
    expect(tokens.token).toBeGreaterThan(0);
    expect(tokens.share).toBeGreaterThan(0);
    expect(detailColumns(width, width < 760).cost).toBeGreaterThan(0);
  }
});

const typed = (models: NonNullable<UsageDay["models"]>, d = "2026-11-25", runtime: UsageDay["runtime"] = "Claude Code") =>
  report({ usage: [{ ...day(d, "mini", runtime, 3, 1_000_000, 0, models), outputTokens: 50_000 }] });

test("按 token 类型 splits the model buckets into cache read, cache write, output and uncached input", () => {
  const view = usageViewFor("cost", input("model", false, typed([{
    model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3.82,
    cacheReadTokens: 600_000, cacheWriteTokens: 100_000,
  }])));
  // opus-5-5: input 4, output 20, cache read 0.2 per million; a short cache write costs 1.25 x input.
  expect(view.tokenTypes!.map((l) => [l.key, l.label, l.tokens, l.cost])).toEqual([
    ["input", "未缓存的输入", "300k", "US$1.20"],
    ["output", "输出", "50k", "US$1.00"],
    ["cacheWrite", "缓存写入", "100k", "US$0.50"],
    ["cacheRead", "缓存读取", "600k", "US$0.12"],
  ]);
  // The bar is the type's share of the total cost (the US$3.00 headline), as on the board, not of the largest row.
  expect(view.tokenTypes!.map((l) => l.bar)).toEqual([1.2 / 3, 1 / 3, 0.5 / 3, 0.12 / 3].map((v) => expect.closeTo(v, 5)));
  expect(view.tokenTypes!.every((l) => !l.partial)).toBe(true);
  expect(view.tokenTypesPartial).toBe(false);
  // A headline above the types' sum (long-context or fast requests the standard rates do not see) leaves a gap, not a full bar.
  const dearer = report({ usage: [{ ...typed([{
    model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3.82,
    cacheReadTokens: 600_000, cacheWriteTokens: 100_000,
  }]).usage[0]!, costUsd: 10 }] });
  expect(usageViewFor("cost", input("model", false, dearer)).tokenTypes!.map((l) => l.bar)).toEqual([0.12, 0.1, 0.05, 0.012].map((v) => expect.closeTo(v, 5)));
});

test("按 token 类型 and the cache notes say 部分 when the model buckets leave some usage out", () => {
  const models = [{
    model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3, cacheSavingsUsd: 2.18,
    cacheReadTokens: 600_000, cacheWriteTokens: 100_000,
  }];
  const covered = usageViewFor("cost", input("model", false, typed(models)));
  expect(covered.tokenTypesPartial).toBe(false);
  // A machine with an old writer reports totals and no model buckets (the oldWriter fixture of the detail tests).
  const old = report({ usage: [...typed(models).usage, day("2026-11-24", "old", "Claude Code", 10, 100_000)] });
  const view = usageViewFor("cost", input("model", false, old));
  expect(view.tokenTypesPartial).toBe(true);
  expect(view.tokenTypes).not.toBeNull();
  expect(view.tiles.find((t) => t.id === "tokens")!.note).toBe("60% 来自缓存 · 部分");
  expect(view.tiles.find((t) => t.id === "cache-saved")!.note).toMatch(/^相当于不用缓存时的 \d+% · 部分$/);
  expect(covered.tiles.find((t) => t.id === "tokens")!.note).toBe("60% 来自缓存");
  // Cache counts the writer only half reports count for nothing, in the card and in the cache share alike.
  const half = typed([{ model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3, cacheReadTokens: 600_000 }]);
  const halfView = usageViewFor("cost", input("model", false, half));
  expect(halfView.tokenTypes).toBeNull();
  expect(halfView.tiles.find((t) => t.id === "tokens")!.note).toMatch(/^输入 .+ · 输出 /);
});

test("按 token 类型: an unpriced model's tokens count but not its cost, and usage without a breakdown says nothing", () => {
  const mixed = usageViewFor("cost", input("model", false, typed([
    { model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 0, estimatedCostUsd: 1, cacheReadTokens: 600_000, cacheWriteTokens: 0 },
    { model: "codex-auto-review", inputTokens: 200_000, outputTokens: 0, estimatedCostUsd: null, cacheReadTokens: 100_000, cacheWriteTokens: 0 },
  ]))).tokenTypes!;
  expect(mixed.find((l) => l.key === "cacheRead")).toMatchObject({ tokens: "700k", cost: "US$0.12", partial: true });
  expect(mixed.find((l) => l.key === "input")).toMatchObject({ partial: true });
  // Only the unpriced model has this type: no cost, not a zero.
  const onlyUnpriced = usageViewFor("cost", input("model", false, typed([
    { model: "codex-auto-review", inputTokens: 200_000, outputTokens: 0, estimatedCostUsd: null, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ]))).tokenTypes!;
  expect(onlyUnpriced).toEqual([{ key: "input", label: "未缓存的输入", tokens: "200k", cost: "—", costMuted: true, partial: false, bar: 1 }]);
  // No model rows, or rows from a writer without cache counts: the card has no data.
  expect(usageViewFor("cost", input("model", false, typed([]))).tokenTypes).toBeNull();
  expect(usageViewFor("cost", input("model", false)).tokenTypes).toBeNull();
  // A bucket outside the selected range does not count.
  expect(usageViewFor("cost", input("model", false, typed([
    { model: "claude-opus-5-5", inputTokens: 10, outputTokens: 0, estimatedCostUsd: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ], "2026-10-01"))).tokenTypes).toBeNull();
});

test("the cost view's tiles say how much came from the cache and the saving's share, as the board does", () => {
  const withCache = typed([{
    model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3, cacheSavingsUsd: 2.18,
    cacheReadTokens: 600_000, cacheWriteTokens: 100_000,
  }]);
  const tiles = usageViewFor("cost", input("model", false, withCache)).tiles;
  expect(tiles.find((t) => t.id === "tokens")!.note).toBe("60% 来自缓存");
  // US$3.00 paid, US$2.18 saved: the saving is 2.18 / 5.18 of what it would cost uncached.
  expect(tiles.find((t) => t.id === "cache-saved")).toMatchObject({ value: "US$2.18", note: "相当于不用缓存时的 42%", noteTone: "success" });
  // No model breakdown: the plain split and the plain basis, no green.
  const bare = usageViewFor("cost", input("model", false)).tiles;
  expect(bare.find((t) => t.id === "tokens")!.note).toMatch(/^输入 .+ · 输出 /);
  expect(bare.find((t) => t.id === "cache-saved")!.noteTone).toBeUndefined();
  // A net loss is not a share of anything: the basis note stays.
  const loss = typed([{ ...withCache.usage[0]!.models![0]!, cacheSavingsUsd: -0.5 }]);
  expect(usageViewFor("cost", input("model", false, loss)).tiles.find((t) => t.id === "cache-saved")).toMatchObject({ value: "−US$0.50", note: "按标准 API 价格估算" });
  // The token view keeps the input and output split and has no cache tile.
  expect(usageViewFor("tokens", input("model", false, withCache)).tiles.map((t) => t.note)).toEqual(["输入 1M · 输出 50k"]);
});

test("the token view has no 按 token 类型 and no money", () => {
  const view = usageViewFor("tokens", input("model", false, typed([
    { model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 50_000, estimatedCostUsd: 3.82, cacheReadTokens: 600_000, cacheWriteTokens: 100_000 },
  ])));
  expect("tokenTypes" in view).toBe(false);
  expect(view.breakdowns).toBe(false);
});

test("runtime pricing, token facts and premiums respect machine and account together", () => {
  const rows = [
    { ...day(DAYS[0]!, "mini", "Codex", 0, 500, 2), account: "a" },
    { ...day(DAYS[0]!, "mini", "Codex", 20, 2000000, 0), account: "b", fastExtraUsd: 5 },
    { ...day(DAYS[0]!, "peer", "Codex", 10, 1000000, 0), account: "a", fastExtraUsd: 2 },
  ];
  const scope = { machineId: "mini", runtime: "Codex", account: "a" };
  expect(runtimeLines("cost", rows, scope)[0]).toMatchObject({ amount: "未定价", facts: "500 token", fastExtraUsd: null });
  expect(runtimeLines("cost", rows, { ...scope, account: "b" })[0]).toMatchObject({
    amount: "US$20.00", facts: "占费用的 100.0% · 2M token · 快速模式额外 US$5.00", fastExtraUsd: 5,
  });
});
