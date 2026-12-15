// Every control of the usage page changes what is shown (the demo-day regression: "the usage page does
// not work"), on a live-style source whose machines reported 14 days, and on the board fixture with its
// hourly figures. No native modules, so it runs without a Rust toolchain:
//   nsh test UsageControls.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { localDay } from "./src/data/usageModel";

const live = async (): Promise<App> => {
  const app = await open("./testing/UsageControlsApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:tile-total");
  return app;
};

const text = (app: App) => app.texts().join("\n");

test("live: range buttons change the buckets, totals and the missing-data note", async () => {
  const app = await live();
  // 30 天 (default): 30 daily columns; the machines reported 14, the rest says 暂无数据.
  expect(app.shows("id:usage-col:29")).toBe(true);
  expect(app.shows("id:usage-col:30")).toBe(false);
  expect(app.shows("id:usage-chart-missing")).toBe(true);
  await app.hover("id:usage-col:0");
  await app.waitFor("id:usage-tooltip >> text:暂无数据");
  expect(app.viewStyle("id:usage-bar:0:Claude Code")?.opacity).toBe(0);
  expect(app.shows("id:tile-total >> text:US$472.50")).toBe(true);
  expect(text(app)).toContain("每天费用");
  // 7 天: 7 columns, only reported days, the total of those days.
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  expect(app.shows("id:usage-col:6")).toBe(true);
  expect(app.shows("id:usage-chart-missing")).toBe(false);
  expect(app.shows("id:tile-total >> text:US$346.50")).toBe(true);
  // 90 天: 90 columns, the same reported total.
  await app.press("id:usage-range:90d");
  await app.waitFor("id:usage-col:89");
  expect(app.shows("id:usage-chart-missing")).toBe(true);
  expect(app.shows("id:tile-total >> text:US$472.50")).toBe(true);
  // Older peers have no hourly coverage. The hourly view shows its empty state.
  await app.press("id:usage-range:24h");
  await app.waitFor("id:usage-history-empty");
  expect(app.shows("id:usage-chart")).toBe(false);
  // Local time only.
  expect(text(app)).not.toContain("UTC");
  expect(text(app)).not.toContain("最近统计");
  expect(text(app)).not.toContain("缺少价格的请求");
});

test("live: swimlane tooltips identify individual runtimes, view switch and detail tabs change the data", async () => {
  const app = await live();
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  await app.hover("id:usage-col:6");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:Claude Code")).toBe(true);
  expect(app.shows("id:usage-tooltip >> text:US$49.00")).toBe(true);
  await app.hover("id:usage-col:Codex:6");
  expect(app.shows("id:usage-tooltip >> text:Codex")).toBe(true);
  expect(app.shows("id:usage-tooltip >> text:US$14.00")).toBe(true);
  expect(app.shows("id:by-runtime:Claude Code")).toBe(true);
  // 费用 → token.
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  expect(text(app)).toContain("每天 token");
  expect(app.shows("id:tile-total")).toBe(false);
  expect(app.shows("id:tile-tokens")).toBe(true);
  // 明细 opens on 模型 as the board does; the wire payload carries no model, so it says 暂无数据 and the other groups hold the rows.
  expect(app.shows("id:usage-detail:empty")).toBe(true);
  expect(app.shows("id:usage-detail:row:mini")).toBe(false);
  expect(app.shows("id:usage-detail:project")).toBe(false);
  expect(app.shows("id:usage-detail:project-note")).toBe(false);
  expect(app.shows("id:usage-detail:day >> text:天")).toBe(true);
  await app.press("id:usage-detail:machine");
  expect(app.shows("id:usage-detail:row:mini")).toBe(true);
  expect(app.shows("id:usage-detail:row:peer")).toBe(true);
  await app.press("id:usage-detail:day");
  expect(app.shows(`id:usage-detail:row:${localDay(Date.now())}`)).toBe(true);
  expect(app.shows("id:usage-detail:row:mini")).toBe(false);
  await app.press("id:usage-detail:machine");
  expect(app.shows("id:usage-detail:row:mini")).toBe(true);
  await app.press("id:usage-range:24h");
  await app.waitFor("id:usage-history-empty");
  // 限制: no range, the quota rows, back again.
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:usage-range:7d")).toBe(false);
  await app.press("id:usage-tab:cost");
  expect(app.shows("id:usage-range:7d")).toBe(true);
});

test("live: machine, runtime and account menus open and scope the page", async () => {
  const app = await live();
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  expect(app.shows("id:tile-total >> text:US$346.50")).toBe(true);
  // 所有机器 → one machine.
  await app.press("id:usage-machine");
  await app.waitFor("id:usage-machine:peer");
  await app.press("id:usage-machine:peer");
  await app.waitFor("id:tile-total >> text:US$38.50");
  expect(app.shows("id:usage-machine >> text:Fixture Peer")).toBe(true);
  expect(app.shows("id:by-runtime:Codex")).toBe(false);
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:all");
  await app.waitFor("id:tile-total >> text:US$346.50");
  // 所有运行时 → Codex.
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  await app.waitFor("id:tile-total >> text:US$77.00");
  expect(app.shows("id:by-runtime:Claude Code")).toBe(false);
  // Codex on the machine that has none: nothing reported, said so.
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:peer");
  await app.waitFor("id:usage-history-empty");
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:all");
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:all");
  await app.waitFor("id:tile-total >> text:US$346.50");
  // 所有账号 → one account.
  await app.press("id:usage-account");
  await app.press("id:usage-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  await app.waitFor("id:tile-total >> text:US$231.00");
  await app.press("id:usage-account");
  await app.press("id:usage-account:all");
  await app.waitFor("id:tile-total >> text:US$346.50");
});

test("live: refresh re-reads what the machines reported, close leaves the page", async () => {
  const app = await live();
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  const before = text(app);
  await app.press("id:fixture-report-more");
  await app.press("id:usage-refresh");
  await app.waitUntil(() => text(app) !== before);
  expect(text(app)).toContain("M");
  await app.press("id:usage-close");
  await app.waitFor("id:usage-view", { state: "gone" });
});

test("demo source: 24 小时 is 24 hourly columns with a tooltip per runtime; 7 / 30 / 90 are daily", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {} });
  await app.waitFor("id:usage-col:29");
  expect(text(app)).not.toContain("UTC");
  await app.press("id:usage-range:24h");
  await app.waitFor("id:usage-col:29", { state: "gone" });
  expect(app.shows("id:usage-col:23")).toBe(true);
  expect(app.shows("id:usage-col:24")).toBe(false);
  expect(text(app)).toContain("每小时费用");
  expect(app.shows("id:usage-chart-missing")).toBe(false);
  // Each lane has its own hit area and value for the hour.
  for (const rt of ["Claude Code", "Codex"]) expect(app.shows(`id:by-runtime:${rt}`)).toBe(true);
  await app.hover("id:usage-col:23");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:Claude Code")).toBe(true);
  await app.hover("id:usage-col:Codex:23");
  expect(app.shows("id:usage-tooltip >> text:Codex")).toBe(true);
  expect(app.shows("id:usage-tooltip >> text:/\\d\\d:00 – \\d\\d:00/")).toBe(true);
  // Machines still scope it.
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:mbp");
  await app.waitFor("id:usage-machine >> text:MacBook Pro");
  expect(app.shows("id:by-runtime:Claude Code")).toBe(false);
  await app.press("id:usage-range:7d");
  await app.waitFor("id:usage-col:7", { state: "gone" });
  expect(app.shows("id:usage-col:6")).toBe(true);
  await app.press("id:usage-range:90d");
  await app.waitFor("id:usage-col:89");
  expect(app.shows("id:usage-chart-missing")).toBe(false);
});

test("a runtime keeps its colour whatever the filter or the range leaves", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {}, reducedMotion: true });
  await app.waitFor("id:usage-col:29");
  const CLAUDE = "#ea580cff"; // fish-6
  const CODEX = "#2563ebff"; // fish-1
  expect(app.viewStyle("id:usage-bar:24:Claude Code")?.backgroundColor).toBe(CLAUDE);
  expect(app.viewStyle("id:usage-bar:24:Codex")?.backgroundColor).toBe(CODEX);
  // Codex alone is still blue, not the single-series ink.
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  await app.waitFor("id:usage-runtime >> text:Codex");
  expect(app.viewStyle("id:usage-bar:24:Codex")?.backgroundColor).toBe(CODEX);
  // Another range and the token view keep it.
  await app.press("id:usage-range:7d");
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  expect(app.viewStyle("id:usage-bar:6:Codex")?.backgroundColor).toBe(CODEX);
});

const styles = () => open("./testing/UsageBoardApp.tsx", {
  platform: "macos", width: 1440, height: 980, clock: {}, reducedMotion: true, host: { params: { styles: "1" } },
});

test("stacked focus dims other series without dropping their exact figures or changing the totals", async () => {
  const app = await styles();
  await app.waitFor("id:usage-col:29");
  await app.press("id:fixture-style:stacked");
  await app.waitFor("id:usage-stacked");
  await app.press("id:by-runtime:Codex");
  expect(Math.round(100 * app.viewStyle("id:by-runtime:Claude Code")!.opacity)).toBe(42);
  expect(app.shows("id:by-runtime:Codex >> text:已聚焦")).toBe(true);
  expect(app.shows("id:by-runtime:Claude Code >> text:已聚焦")).toBe(false);
  await app.hover("id:usage-col:24");
  await app.waitFor("id:usage-tooltip");
  for (const line of ["Claude Code", "Codex", "合计"]) expect(app.shows(`id:usage-tooltip >> text:${line}`)).toBe(true);
  await app.press("id:by-runtime:Codex");
  expect(app.viewStyle("id:by-runtime:Claude Code")?.opacity).toBe(1);
  expect(app.shows("text:已聚焦")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.press("id:usage-range:24h");
  await app.hover("id:usage-col:23");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:/ token$/")).toBe(true);
  expect(app.shows("id:usage-tokens >> text:/US\\$|费用/")).toBe(false);
  await app.setColorScheme("dark");
  await app.setViewport(390, 844);
  await app.press("id:by-runtime:Claude Code");
  expect(Math.round(100 * app.viewStyle("id:by-runtime:Codex")!.opacity)).toBe(42);
});

test("the cumulative plot and matrix use the same range and switch live on narrow dark panels", async () => {
  const app = await styles();
  await app.waitFor("id:usage-col:29");
  await app.press("id:fixture-style:cumulative_matrix");
  await app.waitFor("id:usage-matrix");
  expect(app.shows("id:usage-density-legend >> text:少")).toBe(true);
  expect(app.shows("id:usage-density-legend >> text:多")).toBe(true);
  await app.hover("id:usage-col:29");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:累计（部分）")).toBe(true);
  expect(app.shows("id:usage-tooltip >> text:US$13,671.73")).toBe(true);
  await app.hover("id:usage-cell:Codex:29");
  expect(app.shows("id:usage-tooltip >> text:Codex")).toBe(true);
  await app.setColorScheme("dark");
  await app.setViewport(390, 844);
  await app.press("id:usage-tab:tokens");
  await app.press("id:usage-range:90d");
  await app.waitFor("id:usage-cell:Codex:89");
  await app.hover("id:usage-cell:Codex:89");
  expect(app.shows("id:usage-tooltip >> text:/ token$/")).toBe(true);
  expect(app.shows("id:usage-tokens >> text:/US\\$|费用/")).toBe(false);
  await app.press("id:fixture-style:swimlanes");
  await app.waitFor("id:usage-matrix", { state: "gone" });
  expect(app.shows("id:usage-col:89")).toBe(true);
});

test("one runtime alone has no legend and shows its value as the tooltip's main figure", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {}, reducedMotion: true });
  await app.waitFor("id:usage-col:29");
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  await app.waitFor("id:usage-runtime >> text:Codex");
  expect(app.shows("id:usage-chart-legend:Codex")).toBe(false);
  await app.hover("id:usage-col:24");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:/US\\$\\d/")).toBe(true);
});

test("native readings follow the selected tab and machine", async () => {
  const app = await live();
  expect(text(app)).not.toContain("Gemini Models");
  expect(app.shows("id:usage-readings:Antigravity")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-readings:Antigravity >> text:/72[.]5[Kk] token/");
  expect(app.shows("id:usage-readings:Antigravity >> text:今日输入")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> text:/12[.]3[Kk] .* 200[Kk]/")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> text:/1[.]99[Kk] token/")).toBe(true);
  expect(text(app)).not.toContain("fixture-thread");
  expect(app.shows("id:usage-readings:所有运行时 >> text:/4[Kk] token/")).toBe(true);
  expect(text(app)).not.toContain("$5,000.00 / $20,000.00");
  expect(text(app)).not.toContain("Gemini Models");
  await app.press("id:usage-tab:limits");
  await app.waitFor("text:Fixture Mini · Gemini Models");
  expect(text(app)).toContain("剩余 26% · 2 天后重置");
  expect(app.shows("id:usage-readings:Antigravity >> role:progressbar")).toBe(true);
  expect(app.shows("id:usage-readings:Antigravity >> text:26%")).toBe(true);
  expect(text(app)).toContain("$5,000.00 / $20,000.00");
  expect(text(app)).toContain("11,234.00");
  expect(text(app)).toContain("最近刷新失败");
  expect(app.shows("id:usage-readings:所有运行时 >> text:/4[Kk] token/")).toBe(false);
  expect(app.shows("id:usage-readings:Antigravity >> text:/72[.]5[Kk]/")).toBe(false);
  expect(app.shows("id:usage-readings:Antigravity >> text:今日输入")).toBe(false);
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:peer");
  expect(text(app)).not.toContain("Gemini Models");
});
