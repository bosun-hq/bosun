// Seed data for the Desktop-Charts board: a market recap with stat tiles, a multi-series line chart
// with a lunch-break band and two ranking tables; a bar chart, Markdown tables (one wide enough to
// scroll), an area chart with more than eight series and a chart whose data is broken. The numbers
// are made up ("数据为示意").
import type { SeedSummary } from "./fixtures";
import type { TimelineItem } from "./types";

export const CHARTS_THREAD_ID = "t-charts";

const MIN = 60_000;

export function chartsSummary(now: number): SeedSummary {
  return {
    id: CHARTS_THREAD_ID,
    title: "午后行情复盘",
    location: { machineId: "mac-mini", runtime: "Claude Code", project: "market-notes", path: "~/notes/market", model: "Opus", branch: "main", mode: "需审批" },
    updatedAt: now - 80 * MIN,
    badge: null,
    messageCount: 7,
  };
}

/** 09:30–11:30 and 13:00–15:00 every 5 minutes: 50 points. */
export function tradingTimes(): string[] {
  const out: string[] = [];
  const add = (from: number, to: number) => {
    for (let t = from; t <= to; t += 5) out.push(`${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
  };
  add(9 * 60 + 30, 11 * 60 + 30);
  add(13 * 60, 15 * 60);
  return out;
}

/** A seeded walk from `start` to exactly `end`, weaker after the lunch break. */
function walk(seed: number, n: number, start: number, end: number, noise: number): number[] {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648 - 0.5;
  };
  const raw: number[] = [start];
  for (let i = 1; i < n; i++) raw.push(raw[i - 1]! + rand() * noise - (i > 25 ? noise * 0.08 : 0));
  // Bend the walk so it ends at `end`.
  const drift = end - raw[n - 1]!;
  return raw.map((v, i) => Math.round((v + (drift * i) / (n - 1)) * 100) / 100);
}

export function indexSeries(): { name: string; values: number[] }[] {
  const n = tradingTimes().length;
  return [
    { name: "上证 50", values: walk(11, n, -0.42, -1.0, 0.16) },
    { name: "上证指数", values: walk(23, n, -0.61, -1.88, 0.18) },
    { name: "中证 1000", values: walk(37, n, -1.12, -3.73, 0.2) },
    { name: "创业板", values: walk(53, n, -1.36, -3.88, 0.22) },
  ];
}

const fence = (lang: string, value: unknown) => `\`\`\`${lang}\n${JSON.stringify(value)}\n\`\`\``;

export const MARKET_STATS = {
  items: [
    { label: "上证 / 创业板", value: "−1.88% / −3.88%", note: "14:06" },
    { label: "涨停 / 跌停 / 炸板", value: "46 / 12 / 32", note: "跌停 2 → 12" },
    { label: "成交额", value: 10439, unit: " 亿", note: "较昨日", delta: -8, deltaUnit: "%" },
    { label: "北向资金", value: -317.4, unit: " 亿", decimals: 1, signed: true, note: "净流出" },
  ],
};

export function marketChart() {
  return {
    type: "line",
    title: "主要指数分时涨跌幅",
    subtitle: "相对昨收 · 每 5 分钟",
    x: tradingTimes(),
    y: { unit: "%", decimals: 2, signed: true },
    series: indexSeries(),
    bands: [{ from: "11:30", to: "13:00", label: "午休" }],
  };
}

export const MARKET_TABLES = [
  "**涨幅前 5**",
  "",
  "| 行业 | 涨跌幅 | 涨 / 跌家数 |",
  "| --- | ---: | ---: |",
  "| 水产养殖 | +5.74% | 4 / 0 |",
  "| 文化用品 | +3.69% | 3 / 2 |",
  "| 百货 | +3.13% | 14 / 4 |",
  "| 渔业 | +3.09% | 4 / 3 |",
  "| 超市 | +2.71% | 7 / 0 |",
  "",
  "**跌幅前 5**",
  "",
  "| 行业 | 涨跌幅 | 涨 / 跌家数 |",
  "| --- | ---: | ---: |",
  "| 半导体设备 | −4.41% | 0 / 25 |",
  "| IT 服务 | −2.65% | 14 / 121 |",
  "| 贵金属 | −2.65% | 1 / 12 |",
  "| 玻璃玻纤 | −2.60% | 0 / 17 |",
  "| 广告营销 | −2.52% | 2 / 27 |",
].join("\n");

export const USAGE_BAR = {
  type: "bar",
  title: "本周用量占比",
  subtitle: "按 token，3 台机器合计",
  x: ["Claude Code", "Codex", "DSH"],
  y: { unit: "%", decimals: 0 },
  series: [{ name: "占比", values: [62, 27, 11] }],
};

const RUNTIME_TABLE = [
  "| 运行时 | 流式 | 审批 | 恢复 |",
  "| --- | --- | --- | --- |",
  "| Claude Code | 逐字 | canUseTool | resume |",
  "| Codex | 逐字 | requestApproval | thread/resume |",
  "| DSH | 按块 | ACP permission | session/resume |",
].join("\n");

/** Wide enough to scroll sideways: the first column stays. */
const WEEK_TABLE = [
  "| 项目 | 周一 | 周二 | 周三 | 周四 | 周五 | 周六 | 周日 | 合计（千 token） | 较上周 |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  "| pay-gateway | 412 | 388 | 501 | 466 | 392 | 41 | 12 | 2,212 | +18% |",
  "| berth | 233 | 310 | 287 | 344 | 298 | 0 | 64 | 1,536 | +4% |",
  "| pay-core | 128 | 96 | 143 | 151 | 172 | 8 | 0 | 698 | −12% |",
  "| platform-web | 54 | 61 | 22 | 0 | 37 | 0 | 0 | 174 | −31% |",
  "| market-notes | 18 | 22 | 19 | 25 | 31 | 4 | 9 | 128 | +9% |",
].join("\n");

const PROJECTS = ["pay-gateway", "berth", "pay-core", "platform-web", "market-notes", "bosun", "docs", "infra", "mobile", "scripts"];

export function projectArea() {
  const hours = ["09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00"];
  return {
    type: "area",
    title: "各项目每小时用量",
    subtitle: "千 token · 10 个项目",
    x: hours,
    y: { unit: "k", decimals: 0 },
    series: PROJECTS.map((name, p) => ({
      name,
      values: hours.map((_, h) => Math.round((60 - p * 5) * (0.6 + 0.4 * Math.sin((h + p) / 2.2)))),
    })),
  };
}

/** The third series stops short: the client falls back to a table and says why. */
export const BROKEN_CHART = {
  type: "line",
  title: "回调延迟（ms）",
  x: ["09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00"],
  series: [
    { name: "p50", values: [9, 10, 9, 11, 12, 10, 9] },
    { name: "p95", values: [31, 35, 30, 44, 52, 38, 33] },
    { name: "p99", values: [88, 97, 91] },
  ],
};

export function chartsTimeline(): TimelineItem[] {
  return [
    { kind: "user", id: "charts-u1", md: "更新下最新的行情表现", meta: "来自 iPhone · 14:06" },
    {
      kind: "worklog",
      id: "charts-w1",
      summary: "工作了 2 分 14 秒 · 抓取 3 个数据源",
      steps: [
        { id: "charts-w1-1", title: "抓取指数分时", detail: "5 分钟线" },
        { id: "charts-w1-2", title: "抓取行业涨跌", detail: "申万二级" },
        { id: "charts-w1-3", title: "抓取北向资金" },
      ],
    },
    {
      kind: "assistant",
      id: "charts-a1",
      md: [
        "### 午后转弱：跌停 2 → 12 家，炸板率 18.9% → 41.0%",
        "",
        fence("bosun-stats", MARKET_STATS),
        "",
        fence("bosun-chart", marketChart()),
        "",
        MARKET_TABLES,
      ].join("\n"),
      streaming: false,
      meta: "Mac mini · Claude Code · 14:08 · 数据为示意",
    },
    { kind: "user", id: "charts-u2", md: "本周用量和各运行时对比呢", meta: "来自这台 Mac · 14:12" },
    {
      kind: "assistant",
      id: "charts-a2",
      md: [
        "本周 Claude Code 用得最多：",
        "",
        fence("bosun-chart", USAGE_BAR),
        "",
        "三个运行时的能力对比：",
        "",
        RUNTIME_TABLE,
        "",
        "按项目和天：",
        "",
        WEEK_TABLE,
        "",
        fence("bosun-chart", projectArea()),
      ].join("\n"),
      streaming: false,
      meta: "Mac mini · Claude Code · 14:13",
    },
    { kind: "user", id: "charts-u3", md: "回调延迟画一下", meta: "来自这台 Mac · 14:15" },
    {
      kind: "assistant",
      id: "charts-a3",
      md: ["今天的回调延迟：", "", fence("bosun-chart", BROKEN_CHART), "", "p99 只采到了上午的数据。"].join("\n"),
      streaming: false,
      meta: "Mac mini · Claude Code · 14:16",
    },
  ];
}

/** What the fake agent streams in this thread: a chart that draws once its fence closes. */
export function chartReply(text: string): string {
  const x = ["10:00", "11:00", "13:00", "14:00", "15:00"];
  return [
    `收到：「${text}」。这是两只指数今天的走势：`,
    "",
    fence("bosun-chart", {
      type: "line",
      title: "上证 50 与创业板",
      subtitle: "相对昨收",
      x,
      y: { unit: "%", decimals: 2, signed: true },
      series: [
        { name: "上证 50", values: [-0.31, -0.52, -0.74, -0.95, -1.0] },
        { name: "创业板", values: [-1.2, -1.95, -2.8, -3.41, -3.88] },
      ],
    }),
    "",
    "创业板午后跌幅扩大，上证 50 相对抗跌。",
  ].join("\n");
}
