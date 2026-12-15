// Chart and table rules (docs/chart-spec.md) without the UI: parsing, fallbacks, formatting,
// the Fish axis and series, Markdown tables, sorting, CSV and the Markdown passes. The shapes (bars, lines, donut-free
// rankings) are tested in tests/client-charts.
//   nsh test Charts.test.ts
import { expect, test } from "nsh/test";
import { BROKEN_CHART, marketChart, projectArea, USAGE_BAR } from "./src/data/chartFixtures";
import { chartAxis, chartSeries, tickText } from "./src/ui/charts/axis";
import { drawExport, exportSize } from "./src/ui/charts/draw";
import { inlineText, parseInline } from "./src/ui/charts/inline";
import { fenceTables, openFence } from "./src/ui/charts/markdown";
import {
  type Chart,
  chartTable,
  checkBudget,
  foldSeries,
  LIMITS,
  rawPreview,
  splitRow,
  formatValue,
  nextSort,
  parseChart,
  isDelimiterRow,
  parseMarkdownTable,
  parseStats,
  sortOrder,
  sortRows,
  toCsv,
  UP_DOWN,
  type XYChart,
} from "./src/ui/charts/spec";

const ok = (raw: unknown): Chart => {
  const r = parseChart(JSON.stringify(raw));
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const reason = (raw: string | unknown) => {
  const r = parseChart(typeof raw === "string" ? raw : JSON.stringify(raw));
  if (r.ok) throw new Error("expected a failure");
  return r;
};

test("reads a line chart: series, band by label, value format", () => {
  const c = ok(marketChart()) as XYChart;
  expect(c.type).toBe("line");
  expect(c.series.map((s) => s.name)).toEqual(["上证 50", "上证指数", "中证 1000", "创业板"]);
  expect(c.x.length).toBe(50);
  expect(c.bands).toEqual([{ from: 24, to: 25, label: "午休" }]);
  expect(c.y).toEqual({ unit: "%", decimals: 2, signed: true });
  expect(c.series[3]!.values[49]).toBe(-3.88);
});

test("bars are a ranking, longest first, unless sort is none", () => {
  const raw = { type: "bar", x: ["DSH", "Claude Code", "Codex"], series: [{ name: "占比", values: [11, 62, 27] }], y: { unit: "%" } };
  const c = ok(raw);
  if (c.type !== "bar") throw new Error("bar");
  expect(c.bars.map((b) => b.label)).toEqual(["Claude Code", "Codex", "DSH"]);
  const kept = ok({ ...raw, sort: "none" });
  expect(kept.type === "bar" && kept.bars.map((b) => b.label)).toEqual(["DSH", "Claude Code", "Codex"]);
});

test("invalid specs fall back with a reason and the readable part as a table", () => {
  const broken = reason(BROKEN_CHART);
  expect(broken.reason).toBe("第 3 个序列缺少数值（应有 7 个，实际 3 个）");
  expect(broken.table?.head).toEqual(["", "p50", "p95", "p99"]);
  expect(broken.table?.rows[0]).toEqual(["09:00", "9", "31", "88"]);
  expect(broken.table?.rows[6]).toEqual(["15:00", "9", "33", ""]);
  expect(reason("{ not json").reason).toBe("数据不是有效的 JSON");
  expect(reason("{ not json").table).toBeNull();
  expect(reason({ type: "pie", x: [1], series: [{ values: [1] }] }).reason).toBe("不支持的图表类型「pie」（支持 line、area、bar）");
  expect(reason({ type: "line", series: [{ values: [1] }] }).reason).toBe("缺少 x 轴的取值（x）");
  expect(reason({ type: "line", x: ["a"] }).reason).toBe("没有数据序列（series）");
  expect(reason({ type: "line", x: ["a", "b"], series: [{ name: "s", values: [1, "2"] }] }).reason).toBe("第 1 个序列第 2 个值不是数字");
  expect(reason({ type: "bar", x: ["a"], series: [{ values: [1] }, { values: [2] }] }).reason).toBe("条形图只画一个序列，请拆开或改用折线");
});

test("no dual axis", () => {
  expect(reason({ type: "line", x: ["a"], y2: {}, series: [{ values: [1] }] }).reason).toBe("不支持双 Y 轴，请拆成两张图");
  expect(reason({ type: "line", x: ["a"], series: [{ values: [1], axis: "right" }] }).reason).toBe("不支持双 Y 轴，请拆成两张图");
});

test("more than eight series: the first eight keep their colour, the rest fold into one 其他, summed point by point; the table keeps all", () => {
  const c = ok(projectArea()) as XYChart;
  expect(c.series.length).toBe(9);
  expect(c.series[8]!.name).toBe("其他");
  expect(c.folded).toEqual(["mobile", "scripts"]);
  const all = projectArea().series;
  expect(c.series[8]!.values[0]).toBe(all[8]!.values[0]! + all[9]!.values[0]!);
  expect(c.series[7]!.name).toBe("infra");
  expect(chartTable(c).head.length).toBe(11);
});

test("series take the Fish tokens in order; one series is the single-series ink, 其他 the Other colour", () => {
  const four = chartSeries(ok(marketChart()) as XYChart);
  expect(four.map((s) => s.token)).toEqual(["fish-1", "fish-2", "fish-3", "fish-4"]);
  expect(four.map((s) => s.key)).toEqual(["s0", "s1", "s2", "s3"]);
  const folded = chartSeries(ok(projectArea()) as XYChart);
  expect(folded.map((s) => s.token)).toEqual(["fish-1", "fish-2", "fish-3", "fish-4", "fish-5", "fish-6", "fish-7", "fish-8", "fish-other"]);
  expect(folded[8]!.label).toBe("其他（2 个序列）");
  expect(folded[8]!.key).toBe("other");
  const one = chartSeries(ok({ type: "line", x: ["a", "b"], series: [{ name: "x", values: [1, 2] }] }) as XYChart);
  expect(one.map((s) => s.token)).toEqual(["fish-single"]);
});

test("up / down colors follow the setting: red up by default, green up when switched", () => {
  expect(UP_DOWN["red-up"]).toEqual({ up: "trend-red", down: "trend-green" });
  expect(UP_DOWN["green-up"]).toEqual({ up: "trend-green", down: "trend-red" });
});

test("values carry a true minus, a plus when signed, grouped thousands", () => {
  expect(formatValue(-1.876, { unit: "%", decimals: 2, signed: true })).toBe("−1.88%");
  expect(formatValue(5.74, { unit: "%", decimals: 2, signed: true })).toBe("+5.74%");
  expect(formatValue(0, { unit: "%", decimals: 0, signed: true })).toBe("0%");
  expect(formatValue(10439, { unit: " 亿", decimals: 0, signed: false })).toBe("10,439 亿");
});

test("stat tiles: text values as written, numbers formatted, deltas signed", () => {
  const r = parseStats(JSON.stringify({ items: [{ label: "成交额", value: 10439, unit: " 亿", note: "较昨日", delta: -8, deltaUnit: "%" }, { label: "涨停", value: "46" }] }));
  if (!r.ok) throw new Error(r.reason);
  expect(r.value[0]).toEqual({ label: "成交额", value: "10,439 亿", note: "较昨日", delta: "−8%", deltaSign: -1 });
  expect(r.value[1]!.value).toBe("46");
  const bad = parseStats(JSON.stringify([{ value: 1 }]));
  expect(bad.ok ? "" : bad.reason).toBe("第 1 个指标缺少名称（label）");
});

test("y axis: rounded steps that cover the data, the zero baseline where it is near", () => {
  const d = chartAxis(ok(marketChart()) as XYChart);
  expect(d.ticks[0]).toBe(d.min);
  expect(d.ticks[d.ticks.length - 1]).toBe(d.max);
  expect(d.min).toBeLessThan(-3.88);
  expect(d.max).toBe(0);
  const text = tickText({ unit: "%", signed: true });
  expect(d.ticks.map(text)).toContain("−2%");
  expect(d.ticks.map(text)).toContain("0%");
});

const TABLE = ["| 行业 | 涨跌幅 | 涨 / 跌家数 |", "| --- | ---: | ---: |", "| 百货 | +3.13% | 14 / 4 |", "| 半导体 | −4.41% | 0 / 25 |", "| 渔业 | +3.09% | 4 / 3 |"].join("\n");

test("Markdown tables: alignment, numeric and signed columns", () => {
  const t = parseMarkdownTable(TABLE)!;
  expect(t.head).toEqual(["行业", "涨跌幅", "涨 / 跌家数"]);
  expect(t.align).toEqual([null, "right", "right"]);
  expect(t.numeric).toEqual([false, true, false]);
  expect(t.signed).toEqual([false, true, false]);
  expect(parseMarkdownTable("| a | b |\n| x | y |")).toBeNull();
  expect(parseMarkdownTable("| `a\\|b` | **c** |\n|---|---|\n| [d](http://x) | 1 |")!.rows[0]).toEqual(["d", "1"]);
});

test("table cells: inline Markdown is read like GitHub does, and code is verbatim", () => {
  // The cell of a real answer: underscores in code were eaten as emphasis.
  const cell = "`xs.select_nth_unstable(mid)`";
  expect(parseInline(cell)).toEqual([{ text: "xs.select_nth_unstable(mid)", code: true }]);
  expect(parseMarkdownTable(`| a | b |\n|---|---|\n| ${cell} | x |`)!.rows[0]).toEqual(["xs.select_nth_unstable(mid)", "x"]);
  const kinds = (md: string) => parseInline(md).map((r) => [r.text, ...["code", "strong", "em", "del"].filter((k) => r[k as "code"])]);
  expect(kinds("a **b _c_** `d_e*f` ~~g~~ *h*")).toEqual([["a "], ["b ", "strong"], ["c", "strong", "em"], [" "], ["d_e*f", "code"], [" "], ["g", "del"], [" "], ["h", "em"]]);
  // A code span is taken first: markers inside are text, longer fences hold backticks, one padding space goes.
  expect(kinds("``a `b` c`` and ` x `")).toEqual([["a `b` c", "code"], [" and "], ["x", "code"]]);
  expect(kinds("**not `bold**` end")).toEqual([["**not "], ["bold**", "code"], [" end"]]);
  // Underscores inside a word are not emphasis; markers with no closer stay as written; a backslash escapes.
  expect(inlineText(parseInline("snake_case_name and __init__ and a_b"))).toBe("snake_case_name and init and a_b");
  expect(inlineText(parseInline("2 * 3, _open and 5 * 6"))).toBe("2 * 3, _open and 5 * 6");
  expect(inlineText(parseInline("\\*lit\\* and \\`tick\\`"))).toBe("*lit* and `tick`");
  // An unclosed backtick (a cell cut at the cell budget) is text.
  expect(inlineText(parseInline("`open_code…"))).toBe("`open_code…");
  // Links show their label (code and emphasis inside it still style), images their alt text, <br> a space.
  expect(kinds("[`a_b` **c**](http://x) ![alt](http://i) x<br>y")).toEqual([["a_b", "code"], [" "], ["c", "strong"], [" alt x y"]]);
  // Links carry their href on each span (including balanced parentheses), while images stay inert.
  expect(parseInline("[FA-1030](https://linear.app/team/issue/FA-1030_(1)) ![img](https://example.com/a.png)")).toEqual([
    { text: "FA-1030", link: "https://linear.app/team/issue/FA-1030_(1)" },
    { text: " img" },
  ]);
  // An escaped pipe is a pipe, also inside code.
  expect(parseMarkdownTable("| a | b |\n|---|---|\n| `x\\|y` | p \\| q |")!.rows[0]).toEqual(["x|y", "p | q"]);
});

test("sorting by a column keeps each row's styled runs with it", () => {
  const t = parseMarkdownTable("| k | n |\n|---|---:|\n| `a_1` | 2 |\n| **b** | 1 |")!;
  expect(sortOrder(t, 1, "asc")).toEqual([1, 0]);
  expect(t.rowSpans![0]![0]).toEqual([{ text: "a_1", code: true }]);
  expect(t.rowSpans![1]![0]).toEqual([{ text: "b", strong: true }]);
});

test("sorting: descending, ascending, then as written; numbers by value", () => {
  const t = parseMarkdownTable(TABLE)!;
  expect(sortRows(t, 1, "desc").map((r) => r[0])).toEqual(["百货", "渔业", "半导体"]);
  expect(sortRows(t, 1, "asc").map((r) => r[0])).toEqual(["半导体", "渔业", "百货"]);
  expect(nextSort(undefined, 1)).toEqual({ col: 1, dir: "desc" });
  expect(nextSort({ col: 1, dir: "desc" }, 1)).toEqual({ col: 1, dir: "asc" });
  expect(nextSort({ col: 1, dir: "asc" }, 1)).toBeUndefined();
  expect(nextSort({ col: 1, dir: "asc" }, 2)).toEqual({ col: 2, dir: "desc" });
});

test("CSV of a chart: raw numbers, quoted where needed", () => {
  const c = ok({ type: "line", x: ["a,b", "c"], series: [{ name: "s \"1\"", values: [1.5, null] }] });
  expect(toCsv(c)).toBe(',"s ""1"""\n"a,b",1.5\nc,');
});

test("tables are fenced for the native renderer; code blocks are left alone", () => {
  const md = ["text", "", TABLE, "", "```", "| a | b |", "|---|---|", "```", "> | q | r |", "> |---|---|"].join("\n");
  const out = fenceTables(md);
  expect(out).toContain(["```bosun-table", TABLE, "```"].join("\n"));
  expect(out.split("bosun-table").length).toBe(2);
  expect(fenceTables("no pipes here")).toBe("no pipes here");
});

test("a streaming reply that ends inside a chart block", () => {
  expect(openFence('before\n\n```bosun-chart\n{"type":"li')).toEqual({ lang: "bosun-chart", body: '{"type":"li' });
  expect(openFence('```bosun-chart\n{}\n```\nafter')).toBeNull();
  expect(openFence("````md\n```\ninner\n```")?.lang).toBe("md");
});

// Hardening (review of #115)

const line = (values: (number | null)[][], extra: Record<string, unknown> = {}) => ({
  type: "line",
  x: values[0]!.map((_, i) => `t${i}`),
  series: values.map((v, i) => ({ name: `s${i}`, values: v })),
  ...extra,
});

test("extreme finite values are rejected with a reason, and the readable series stay as a table", () => {
  for (const v of [1e-120, 1e300, -5e16]) {
    const r = reason(line([[1, 2, 3], [1, v, 3]]));
    expect(r.reason).toBe("第 2 个序列第 2 个值超出可画范围（绝对值应为 0 或在 1e-9 到 1e15 之间）");
    expect(r.table?.head).toEqual(["", "s0"]);
  }
  // 1e400 parses to Infinity: not a number.
  expect(reason('{"type":"line","x":["a"],"series":[{"values":[1e400]}]}').reason).toBe("第 1 个序列第 1 个值不是数字");
  expect(reason(line([[1, 2]], { y: { min: 5, max: 1 } })).reason).toBe("y 轴范围无效（min 应小于 max，且在可画范围内）");
  expect(reason(line([[1, 2]], { y: { min: 1e300 } })).reason).toBe("y 轴范围无效（min 应小于 max，且在可画范围内）");
});

test("accepted extremes give a finite axis: close, tiny, huge and flat ranges", () => {
  const cases = [
    [[1e12, 1e12 + 0.001, 1e12]],
    [[1e-9, 2e-9, 0]],
    [[1e15, -1e15, 0]],
    [[3, 3, 3]],
    [[0, 0, null]],
  ];
  for (const values of cases) {
    const c = ok(line(values, { y: { decimals: 6 } })) as XYChart;
    const d = chartAxis(c);
    expect(Number.isFinite(d.min) && Number.isFinite(d.max) && d.max > d.min).toBe(true);
    expect(d.ticks.length >= 2 && d.ticks.length <= 12).toBe(true);
    expect(d.ticks.every(Number.isFinite)).toBe(true);
    expect(d.ticks.every((tick) => tick >= d.min - Math.abs(d.min) * 1e-9 && tick <= d.max + Math.abs(d.max) * 1e-9)).toBe(true);
    const text = tickText(c.y);
    expect(d.ticks.map(text).every((label) => !label.includes("NaN") && !label.includes("Infinity"))).toBe(true);
  }
});

test("a fixed y range is the axis' range; text never throws for odd formats", () => {
  const d = chartAxis(ok(line([[1, 2, 3]], { y: { min: 0, max: 10 } })) as XYChart);
  expect([d.min, d.max]).toEqual([0, 10]);
  expect(d.ticks[0]).toBe(0);
  expect(d.ticks[d.ticks.length - 1]).toBeLessThanOrEqual(10);
  const e = chartAxis(ok(line([[1, 2, 3]], { y: { min: 1.5, max: 2.5 } })) as XYChart);
  expect([e.min, e.max]).toEqual([1.5, 2.5]);
  expect(e.ticks.length).toBeGreaterThanOrEqual(2);
  expect(e.ticks.every((tick) => tick >= 1.5 && tick <= 2.5)).toBe(true);
  expect(formatValue(1e-120, { unit: "", decimals: 200, signed: true })).toBe("+1.0e-120");
  expect(formatValue(Number.NaN, { unit: "%", decimals: 2, signed: false })).toBe("—");
  expect(formatValue(1e22, { unit: "", decimals: 2, signed: false })).toBe("1.00e+22");
});

test("folding into 其他 never makes Infinity: an overflowing sum is rejected", () => {
  const big = Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, values: [1e308, 1] }));
  expect(foldSeries(big)).toBeNull();
  const near = Array.from({ length: 10 }, () => [9e14, 1]);
  expect(reason(line(near)).reason).toBe("合并「其他」时数值超出可画范围");
});

test("byte and depth budgets are checked before parsing; long text is cut", () => {
  const huge = JSON.stringify({ type: "line", x: ["a"], series: [{ values: [1] }], pad: "x".repeat(300_000) });
  expect(reason(huge).reason).toBe("数据太大（294 KB，最多 256 KB）");
  expect(reason(huge).table).toBeNull();
  const deep = `{"type":"line","x":["a"],"series":[{"values":[1]}],"ignored":${"[".repeat(128)}${"]".repeat(128)}}`;
  expect(reason(deep).reason).toBe("数据嵌套太深（超过 6 层）");
  expect(checkBudget('{"a":"[[[[[[[[[[[[[["}')).toBeNull(); // brackets inside strings do not count
  const stats = parseStats(JSON.stringify([{ label: "名".repeat(5000), value: "v".repeat(5000), note: "n" }]));
  if (!stats.ok) throw new Error(stats.reason);
  expect(stats.value[0]!.label.length).toBe(40);
  expect(stats.value[0]!.value.length).toBe(40);
  const long = ok(line([Array.from({ length: 30 }, (_, i) => i)], { title: "t".repeat(1000), bands: Array.from({ length: 30 }, (_, i) => ({ from: i, label: "b" })) })) as XYChart;
  expect(long.title.length).toBe(80);
  expect(long.bands.length).toBe(10);
  expect(rawPreview("r".repeat(10_000)).length).toBeLessThan(4_100);
});

test("tables stay within the column and row budget: rejected, folded and Markdown alike", () => {
  // 51 series: rejected, and the fallback table looks at no more than it shows.
  const many = line(Array.from({ length: 51 }, () => Array.from({ length: 600 }, (_, i) => i)));
  const r = reason(many);
  expect(r.reason).toBe("序列太多（51 个，最多 50 个）");
  expect(r.table!.head.length).toBe(LIMITS.tableColumns);
  expect(r.table!.rows.length).toBe(LIMITS.tableRows);
  // 30 series fold to 8 and an 其他 for drawing; the table view keeps 19 of them, the CSV all 30.
  const c = ok(line(Array.from({ length: 30 }, () => [1, 2]))) as XYChart;
  const t = chartTable(c);
  expect(t.head.length).toBe(LIMITS.tableColumns);
  expect(t.note).toBe("表格只显示前 19 个序列、前 2 个点（共 30 个序列、2 个点）；完整数据请复制 CSV");
  expect(toCsv(c).split("\n")[0]!.split(",").length).toBe(31);
  const wide = `| ${Array.from({ length: 40 }, (_, i) => `c${i}`).join(" | ")} |\n|${" --- |".repeat(40)}\n| ${"x".repeat(1000)} |`;
  const md = parseMarkdownTable(wide)!;
  expect(md.head.length).toBe(LIMITS.tableColumns);
  expect(md.rows[0]![0]!.length).toBe(LIMITS.cell);
});

test("CSV keeps assistant text literal for spreadsheets; numbers stay numbers", () => {
  const c = ok({ type: "line", x: ["=HYPERLINK(\"http://x\")", "@SUM(A1)", "-cmd", "+5.74%"], series: [{ name: "=1+1", values: [-1.5, 2, 3, 4] }] });
  expect(toCsv(c)).toBe(`,'=1+1\n"'=HYPERLINK(""http://x"")",-1.5\n'@SUM(A1),2\n'-cmd,3\n+5.74%,4`);
  const t = parseMarkdownTable("| a | b |\n|---|---|\n| =cmd | −2.5% |")!;
  expect(toCsv(t)).toBe("a,b\n'=cmd,−2.5%");
});

// Second review of #115

test("small nonzero values never read 0: in values, tables and axis labels", () => {
  expect(formatValue(1e-9, { unit: "", decimals: 0, signed: false })).toBe("1.0e-9");
  expect(formatValue(-0.004, { unit: "%", decimals: 2, signed: true })).toBe("−0.0040%");
  expect(formatValue(0.004, { unit: "", decimals: 3, signed: false })).toBe("0.004");
  expect(formatValue(0, { unit: "%", decimals: 2, signed: true })).toBe("0.00%");
  const c = ok(line([[1e-9, 2e-9]])) as XYChart;
  expect(chartTable(c).rows.map((r) => r[1])).toEqual(["1.0e-9", "2.0e-9"]);
  // Axis labels: none of the steps above zero reads as a bare 0, and they differ.
  const labels = chartAxis(c).ticks.filter((tick) => tick !== 0).map(tickText(c.y));
  expect(labels.length).toBeGreaterThan(1);
  expect(labels).not.toContain("0");
  expect(new Set(labels).size).toBe(labels.length);
});

/** A text's width in the recording context: 6.5 per Latin character, 14 per Chinese one. */
const stubWidth = (s: string) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) >= 0x2e80 ? 14 : 6.5), 0);

/** A 2D context that records the text it is given and checks that every number handed to it is finite. */
function stubContext() {
  const bad: string[] = [];
  const texts: string[] = [];
  const at: { text: string; x: number }[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (store, key) => {
      if (key === "measureText") return (s: string) => ({ width: stubWidth(s) });
      if (key === "createLinearGradient") return (...args: number[]) => (args.every(Number.isFinite) ? { addColorStop: () => undefined } : bad.push("gradient"));
      if (key === "fillText") return (text: string, ...args: unknown[]) => (texts.push(text), at.push({ text, x: Number(args[0]) }), args.forEach((a) => typeof a === "number" && !Number.isFinite(a) && bad.push(`fillText(${args})`)));
      if (key in store) return store[key as string];
      return (...args: unknown[]) => {
        for (const a of args) {
          if (typeof a === "number" && !Number.isFinite(a)) bad.push(`${String(key)}(${args.join(",")})`);
          if (Array.isArray(a) && a.some((n) => !Number.isFinite(n))) bad.push(`${String(key)}(${args.join(",")})`);
        }
      };
    },
    set: (store, key, value) => {
      store[key as string] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as Parameters<typeof drawExport>[0], bad, texts, at };
}

test("复制为图片 draws a Fish card for every kind of chart, with finite geometry, also for the extremes", () => {
  const charts = [
    ok(marketChart()),
    ok(projectArea()),
    ok(USAGE_BAR),
    ok({ type: "bar", x: ["a", "b"], series: [{ name: "n", values: [-5, 10] }], y: { unit: "%", signed: true } }),
    ...[[1e12, 1e12 + 0.001, 1e12], [1e-9, 2e-9, 0], [1e15, -1e15, 0], [3, 3, 3], [0, 0, null]].map((values) => ok(line([values], { y: { decimals: 6 } }))),
    ok(line([[1, null, 3, null, null, 2]], { type: "area" })),
  ];
  for (const c of charts) {
    const { ctx, bad, texts } = stubContext();
    const height = drawExport(ctx, c, 860);
    expect(height).toBe(exportSize(c, 860));
    expect(Number.isFinite(height) && height > 100).toBe(true);
    expect(bad).toEqual([]);
    expect(texts).toContain(c.title);
  }
  // The legend names every series; a ranking's figures are as the chart formats them.
  const { ctx, texts } = stubContext();
  drawExport(ctx, ok(marketChart()), 860);
  for (const text of ["上证 50", "创业板", "午休", "09:30", "15:00"]) expect(texts).toContain(text);
  const rank = stubContext();
  drawExport(rank.ctx, ok(USAGE_BAR), 860);
  for (const text of ["Claude Code", "62%", "27%", "11%"]) expect(rank.texts).toContain(text);
});

test("复制为图片: a long title and caption end in an ellipsis inside the card's padding; a long ranking label too", () => {
  const long = "很长的标题".repeat(16);
  const c = ok({ ...line([[1, 2]]), title: long, subtitle: "副标题".repeat(26), y: { decimals: 0 } });
  const { ctx, at } = stubContext();
  drawExport(ctx, c, 860);
  const title = at.find((a) => a.text.startsWith("很长的标题"))!;
  expect(title.text.endsWith("…")).toBe(true);
  // Nothing runs out of the card's padding.
  expect(title.x + stubWidth(title.text)).toBeLessThanOrEqual(860 - 20);
  const caption = at.find((a) => a.text.startsWith("副标题"));
  if (caption) expect(caption.x + stubWidth(caption.text)).toBeLessThanOrEqual(860 - 20);
  const rank = ok({ type: "bar", x: ["一个非常非常非常非常非常非常非常长的名称".repeat(2), "b"], series: [{ name: "n", values: [3, 1] }] });
  const r = stubContext();
  drawExport(r.ctx, rank, 860);
  expect(r.texts.some((s) => s.startsWith("一个非常") && s.endsWith("…"))).toBe(true);
});

test("a fixed y bound on one side is kept; the other side follows the data (areas from zero)", () => {
  const area = chartAxis(ok(line([[5, 40, 80]], { type: "area", y: { max: 100 } })) as XYChart);
  expect([area.min, area.max]).toEqual([0, 100]);
  const top = chartAxis(ok(line([[3, 50, 98]], { y: { min: 0 } })) as XYChart);
  expect(top.min).toBe(0);
  expect(top.max).toBeGreaterThanOrEqual(98);
  // A bound beyond all the data does not reverse the axis.
  const beyond = chartAxis(ok(line([[-5, -2]], { y: { min: 0 } })) as XYChart);
  expect(beyond.max).toBeGreaterThan(beyond.min);
});

test("bands: the same stretch twice is one band", () => {
  const c = ok({ ...line([[1, 2, 3, 4]]), bands: [{ from: "x1", to: "x2", label: "a" }, { from: 1, to: 2, label: "b" }] }) as XYChart;
  expect(c.bands.length).toBe(1);
});

test("the Markdown table pass stays within budget: rows, line length, cells, no spreads", () => {
  const head = "| a | b |\n| --- | --- |";
  const rows = Array.from({ length: 300_000 }, (_, i) => `| r${i} | ${i} |`).join("\n");
  const out = fenceTables(`${head}\n${rows}`);
  const fenced = out.slice(0, out.indexOf("\n```\n") + 4).split("\n");
  expect(fenced.length).toBe(2 + 2 + LIMITS.tableRows); // fences, header, delimiter, rows
  expect(out).toContain(`| r${LIMITS.tableRows} | ${LIMITS.tableRows} |`); // the rest stays as text
  // A header longer than a row can be is not a table.
  const wide = `| ${"x".repeat(10_000)} | b |\n| --- | --- |\n| 1 | 2 |`;
  expect(fenceTables(wide)).toBe(wide);
  // The tokenizer stops at the column budget and cuts cells.
  expect(splitRow(`|${" c |".repeat(100_000)}`).length).toBe(LIMITS.tableColumns + 1);
  expect(splitRow(`| ${"y".repeat(50_000)} |`)[0]!.length).toBeLessThan(LIMITS.cell + 2);
  // A long run of backticks inside a table gets a longer fence, found without spreading.
  const ticks = fenceTables(`| a | b |\n| --- | --- |\n| ${"`".repeat(5)} | 1 |`);
  expect(ticks.startsWith(`${"`".repeat(6)}bosun-table`)).toBe(true);
});

test("table cells are trimmed before the caps, and the delimiter row is validated per GFM cell", () => {
  // Padding does not eat the cell's text.
  expect(splitRow(`|${" ".repeat(500)}ok${" ".repeat(500)}| b |`)).toEqual(["ok", "b"]);
  expect(splitRow(`| ${"y".repeat(LIMITS.cell)}${" ".repeat(50)} |`)[0]).toBe("y".repeat(LIMITS.cell));
  // A cell over the cap is cut and marked, never left looking like what came before the cut.
  const cut = splitRow(`| ${"y".repeat(LIMITS.cell + 50)} |`)[0]!;
  expect(cut.length).toBeLessThanOrEqual(LIMITS.cell);
  expect(cut.endsWith("…")).toBe(true);
  // A delimiter cell with text hidden past the cap is not a delimiter.
  expect(isDelimiterRow(`| --- |${"-".repeat(10)}${" ".repeat(400)}x |`)).toBe(false);
  expect(isDelimiterRow(`| --- | ---${" ".repeat(400)}x |`)).toBe(false);
  expect(isDelimiterRow(`| :-- |${" ".repeat(300)}:-: |${" ".repeat(300)}--: |`)).toBe(true);
  expect(isDelimiterRow("| --- | - - |")).toBe(false);
  expect(isDelimiterRow("| --- | :: |")).toBe(false);
  expect(parseMarkdownTable(`| a | b |\n| --- | ---${" ".repeat(400)}x |\n| 1 | 2 |`)).toBeNull();
  expect(parseMarkdownTable(`|${" ".repeat(400)}a | b |\n| --- | --- |\n| 1 | 2 |`)!.head).toEqual(["a", "b"]);
});
