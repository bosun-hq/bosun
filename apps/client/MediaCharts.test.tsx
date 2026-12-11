// Images, attachments, files, charts and tables in the app (Desktop-Media, Desktop-Charts), on the
// fake source's two demo threads. Headless: `nsh test MediaCharts.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { BROKEN_CHART, MARKET_TABLES, marketChart, projectArea, USAGE_BAR } from "./src/data/chartFixtures";
import { fenceTables } from "./src/ui/charts/markdown";
import { blockKey } from "./src/ui/charts/spec";

const start = async (thread: string, entry = "./DemoApp.tsx"): Promise<App> => {
  const app = await open(entry, { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.waitFor("text:端到端加密");
  await app.press(`id:thread:${thread}`);
  await app.wait(50);
  return app;
};
const before = (app: App, a: string, b: string) => {
  const t = app.texts();
  return t.indexOf(a) >= 0 && t.indexOf(a) < t.indexOf(b);
};

// Block ids: the block's kind, its reply and a hash of its text (./src/ui/charts/spec.ts).
const chartId = (item: string, value: unknown) => `bosun-chart:${blockKey(item, "bosun-chart", JSON.stringify(value))}`;
const gainers = MARKET_TABLES.split("\n").slice(2, 9).join("\n");
const pairId = `bosun-tables:${blockKey("charts-a1", "bosun-tables", fenceTables(MARKET_TABLES).split("\n").slice(1, -1).join("\n"))}`;
const gainersId = `bosun-table:${blockKey("charts-a1", "bosun-table", gainers)}`;

test("user images: one at its ratio, two side by side, a grid with +N; the lightbox steps through them", async () => {
  const app = await start("t-media");
  await app.scroll("id:timeline", -4000);
  expect(app.shows("id:image:m-img-1")).toBe(true);
  expect(app.shows("id:image:m-img-3")).toBe(true);
  expect(app.shows("id:images-more:media-u3")).toBe(true);
  expect(app.texts()).toContain("+3");
  expect(app.shows("id:image:m-grid-6")).toBe(false); // behind the +3 tile
  await app.press("id:image:m-grid-5");
  await app.waitFor("id:lightbox");
  expect(app.texts()).toContain("5 / 8 · 双指缩放 · 双击 100%");
  await app.press("id:lightbox-next");
  expect(app.texts()).toContain("6 / 8 · 双指缩放 · 双击 100%");
  expect(app.texts()).toContain("IMG_2245.png");
  await app.press("id:lightbox-prev");
  await app.press("id:lightbox-prev");
  await app.press("id:lightbox-prev");
  await app.press("id:lightbox-prev");
  await app.press("id:lightbox-prev");
  expect(app.texts()).toContain("1 / 8 · 双指缩放 · 双击 100%");
  expect(app.enabled("id:lightbox-prev")).toBe(false);
  // 引用到回复: closes the viewer and adds a quote chip.
  await app.press("id:lightbox-quote");
  await app.waitFor("id:lightbox", { state: "gone" });
  expect(app.shows("id:quote:m-grid-1 >> text:IMG_2240.png")).toBe(true);
});

test("agent images: loaded with its machine, loading, machine offline, missing with 重新请求", async () => {
  const app = await start("t-media");
  await app.scroll("id:timeline", -600);
  expect(app.shows("id:agent-image:m-agent-1 >> text:dev-vm · 1440×900")).toBe(true);
  expect(app.shows("id:agent-image:m-agent-2 >> text:正在从 dev-vm 取图…")).toBe(true);
  expect(app.shows("id:agent-image:m-agent-3 >> text:dev-vm 离线，上线后自动加载")).toBe(true);
  expect(app.shows("id:agent-image:m-agent-4 >> text:文件已被删除或移动")).toBe(true);
  await app.press("id:refetch:m-agent-4");
  await app.waitFor("label:callback-old.png，加载中");
  await app.wait(2000);
  expect(app.shows("label:callback-old.png，已加载")).toBe(true);
  // A loaded agent image opens alone in the viewer (1 / 1, the others are not loaded).
  await app.press("id:agent-image:m-agent-1");
  await app.waitFor("id:lightbox");
  expect(app.texts()).toContain("dev-vm · 1440×900 · 412 KB");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });
});

test("composer chips: states, a failed upload blocks sending until retried, remove, send with attachments", async () => {
  const app = await start("t-media", "./testing/MediaDraftApp.tsx");
  await app.waitFor("id:composer-attachments");
  expect(app.shows("id:attachment:pa-1 >> text:1.2 MB · 已加密")).toBe(true);
  expect(app.shows("id:attachment:pa-2 >> text:加密上传 62%")).toBe(true);
  expect(app.shows("id:progress:pa-2")).toBe(true);
  expect(app.shows("id:attachment:pa-3 >> text:上传失败 · ")).toBe(true);
  expect(app.shows("id:attachment:pa-4 >> text:18.4 MB · 发送时压缩")).toBe(true);
  expect(app.shows("id:attachment:pa-5 >> text:LOG")).toBe(true);
  expect(app.shows("text:1 个上传失败，发送前需要重试或移除")).toBe(true);
  // Sending is held back.
  await app.type("id:composer", "看下这几张");
  expect(app.enabled("id:send")).toBe(false);
  expect(app.value("id:composer")).toBe("看下这几张");
  await app.press("id:retry:pa-3");
  expect(app.shows("id:attachment:pa-3 >> text:加密上传 0%")).toBe(true);
  await app.wait(1_000);
  expect(app.shows("id:attachment:pa-3 >> text:2.3 MB · 已加密")).toBe(true);
  expect(app.shows("id:send-blocked")).toBe(false);
  await app.press("id:remove-attachment:pa-1");
  expect(app.shows("id:attachment:pa-1")).toBe(false);
  // Sent while IMG_2231.png is still uploading and 屏幕录制.png waits to be compressed: the chips
  // stay, sending, and the message goes once both are encrypted.
  await app.press("id:send");
  expect(app.shows("text:附件上传完成后发送")).toBe(true);
  expect(app.shows("id:attachment:pa-2 >> text:发送中 · 加密上传 62%")).toBe(true); // resumed
  expect(app.shows("id:attachment:pa-4 >> text:发送中 · 加密上传 0%")).toBe(true); // started by Send
  expect(app.value("id:composer")).toBe("看下这几张");
  await app.wait(1_000);
  await app.waitFor("text:看下这几张");
  expect(app.shows("id:composer-attachments")).toBe(false);
  expect(app.value("id:composer")).toBe("");
  // The message carries the images (a grid of three) and the log.
  expect(app.shows("id:image:pa-2")).toBe(true);
  expect(app.shows("id:image:pa-4")).toBe(true);
  expect(app.shows("id:file:pa-5")).toBe(true);
});

test("desktop composer: a pasted image becomes an attachment chip; pasted text still goes in as text", async () => {
  const app = await start("t-media");
  expect(app.shows("id:composer-attachments")).toBe(false);
  await app.paste("id:composer", { files: ["./testing/fixtures/callback-checklist.png"] });
  await app.waitFor("id:composer-attachments");
  expect(app.shows("id:composer-attachments >> text:callback-checklist.png")).toBe(true);
  expect(app.value("id:composer")).toBe("");
  await app.paste("id:composer", { text: "签名校验失败" });
  expect(app.value("id:composer")).toBe("签名校验失败");
  expect(app.count("id:composer-attachments >> text:callback-checklist.png")).toBe(1);
});

test("a source that cannot pull a machine-held file draws no 拉取 or 重新请求, and says why", async () => {
  const app = await start("t-media", "./testing/NoFetchMediaApp.tsx");
  expect(app.shows("id:file:f-bin >> text:1.8 GB · 超过 100 MB，留在 dev-vm 上，按需拉取")).toBe(true);
  expect(app.shows("id:pull:f-bin")).toBe(false);
  expect(app.shows("id:pull-unavailable:f-bin")).toBe(true);
  expect(app.shows("id:file:f-bin >> text:无法从这里拉取")).toBe(true);
  await app.scroll("id:timeline", -600);
  expect(app.shows("id:agent-image:m-agent-4 >> text:文件已被删除或移动")).toBe(true);
  expect(app.shows("id:refetch:m-agent-4")).toBe(false);
});

test("files: cards by type, a text preview whose selected lines become a quote, pulling a large file", async () => {
  const app = await start("t-media");
  expect(app.shows("id:file:f-zip >> text:ZIP")).toBe(true);
  expect(app.shows("id:preview:f-zip")).toBe(false); // no preview for archives
  expect(app.shows("id:file:f-mp4 >> label:播放")).toBe(true);
  expect(app.shows("id:file:f-bin >> text:1.8 GB · 超过 100 MB，留在 dev-vm 上，按需拉取")).toBe(true);
  expect(app.shows("id:download:f-bin")).toBe(false);
  await app.press("id:pull:f-bin");
  expect(app.shows("id:file:f-bin >> text:正在从 dev-vm 拉取 25%")).toBe(true);
  await app.wait(800);
  expect(app.shows("id:download:f-bin")).toBe(true);
  expect(app.shows("id:file:f-bin >> text:1.8 GB")).toBe(true);

  await app.scroll("id:timeline", -700);
  await app.press("id:preview:f-log");
  await app.waitFor("id:text-preview");
  expect(app.shows("id:text-preview >> text:第 1,198–1,210 行")).toBe(true);
  expect(app.enabled("id:quote-lines")).toBe(false);
  await app.press("id:line:1204");
  expect(app.shows("id:text-preview >> text:已选第 1,204 行")).toBe(true);
  expect(app.viewStyle("id:line:1204")?.backgroundColor).toBe("#fff6e5ff");
  await app.press("id:quote-lines");
  await app.waitFor("id:text-preview", { state: "gone" });
  expect(app.shows("id:quote:f-log:1204-1204 >> text:pay-callback.log L1204")).toBe(true);
});

test("a reply's stat tiles, line chart with hover, sortable tables in up / down colors", async () => {
  const app = await start("t-charts");
  await app.scroll("id:timeline", -6000);
  await app.waitFor("text:午后转弱：跌停 2 → 12 家，炸板率 18.9% → 41.0%");
  for (const s of ["上证 / 创业板", "−1.88% / −3.88%", "10,439 亿", "−317.4 亿", "较昨日 −8%"]) expect(app.texts()).toContain(s);
  const chart = chartId("charts-a1", marketChart());
  expect(app.shows(`id:${chart} >> text:主要指数分时涨跌幅`)).toBe(true);
  expect(app.shows(`id:${chart} >> text:创业板`)).toBe(true);
  // The Fish legend under the plot, one item per series; the tooltip lists them all at the hovered time.
  expect(app.shows(`id:${chart}:plot-legend:s3 >> text:创业板`)).toBe(true);
  await app.hover(`id:${chart}:plot`);
  await app.waitFor(`id:${chart}:plot:tooltip`);
  for (const name of ["上证 50", "上证指数", "中证 1000", "创业板"]) expect(app.shows(`id:${chart}:plot:tooltip >> text:${name}`)).toBe(true);
  // The table: signed numbers in the up color, sorted by a header press.
  await app.scroll("id:timeline", 400);
  // The two titled tables are one pair block (side by side where the column is wide; the headless harness cannot measure frames),
  // and each table in it keeps the id it would have alone.
  expect(app.shows(`id:${pairId}`)).toBe(true);
  expect(app.shows(`id:${pairId} >> text:涨幅前 5`)).toBe(true);
  expect(app.shows(`id:${pairId} >> text:跌幅前 5`)).toBe(true);
  expect(app.shows(`id:${pairId} >> id:${gainersId}`)).toBe(true);
  expect(app.spanStyle("text:+5.74%").color).toBe("#c8322fff"); // up: red by default (the trend-red token, light)
  expect(app.spanStyle("text:+5.74%").fontSize).toBe(13);
  expect(before(app, "水产养殖", "超市")).toBe(true);
  await app.press(`id:${gainersId}:head:1`);
  expect(app.texts()).toContain("涨跌幅 ↓");
  await app.press(`id:${gainersId}:head:1`);
  expect(app.texts()).toContain("涨跌幅 ↑");
  expect(before(app, "超市", "水产养殖")).toBe(true);
  await app.press(`id:${gainersId}:head:1`);
  expect(before(app, "水产养殖", "超市")).toBe(true);
});

/** Steps the timeline down until the block shows, then a little more so the composer is not over it. */
const scrollTo = async (app: App, id: string) => {
  for (let i = 0; i < 40 && !app.shows(`id:${id}`); i++) await app.scroll("id:timeline", 80);
  await app.scroll("id:timeline", 240).catch(() => undefined); // at the end of the timeline there is no more to scroll
};

test("a ranking takes the pointer by row, an area chart with ten series shows 其他 as the ninth in the legend", async () => {
  const app = await start("t-charts");
  const bar = chartId("charts-a2", USAGE_BAR);
  await scrollTo(app, `${bar}:bars`);
  await app.hover(`id:${bar}:bars`);
  await app.waitFor(`id:${bar}:bars:tooltip`);
  expect(app.shows(`id:${bar}:bars:tooltip >> text:Codex`)).toBe(true);
  expect(app.shows(`id:${bar}:bars:tooltip >> text:27%`)).toBe(true);
  const area = chartId("charts-a2", projectArea());
  await scrollTo(app, `${area}:plot`);
  expect(app.shows(`id:${area}:plot-legend:s7 >> text:infra`)).toBe(true);
  expect(app.shows(`id:${area}:plot-legend:other >> text:其他（2 个序列）`)).toBe(true);
  await app.hover(`id:${area}:plot`);
  await app.waitFor(`id:${area}:plot:tooltip`);
});

test("chart toolbar: table view, copy CSV, copy image where the platform renders one, full screen", async () => {
  const app = await start("t-charts");
  await app.scroll("id:timeline", -1200);
  const bar = chartId("charts-a2", USAGE_BAR);
  await app.waitFor(`id:${bar}`);
  expect(app.shows(`id:${bar}:bars`)).toBe(true);
  await app.press(`id:${bar}:table`);
  expect(app.shows(`id:${bar}:bars`)).toBe(false);
  expect(app.shows(`id:${bar}:data >> text:62%`)).toBe(true);
  await app.press(`id:${bar}:table`);
  expect(app.shows(`id:${bar}:bars`)).toBe(true);
  await app.press(`id:${bar}:csv`);
  expect(app.clipboard()).toBe(",占比\nClaude Code,62\nCodex,27\nDSH,11");
  expect(app.shows(`id:${bar} >> text:已复制 CSV`)).toBe(true);
  // Headless runs render no offscreen canvas: the card says so instead of copying.
  await app.press(`id:${bar}:image`);
  await app.waitFor(`id:${bar} >> text:这台设备不能复制图片`);
  await app.press(`id:${bar}:full`);
  await app.waitFor("id:chart-fullscreen");
  expect(app.shows("id:chart-fullscreen >> text:本周用量占比")).toBe(true);
  // The ranking's figures show in the full-screen view too (it is not in a scroll: the chart still starts).
  await app.waitFor("id:chart-fullscreen >> text:62%");
  await app.press("id:chart-fullscreen-close");
  await app.waitFor("id:chart-fullscreen", { state: "gone" });
});

test("invalid chart data falls back: reason, the readable part as a table, the raw data", async () => {
  const app = await start("t-charts");
  const broken = chartId("charts-a3", BROKEN_CHART);
  await app.waitFor(`id:${broken}`);
  expect(app.shows(`id:${broken} >> text:这段图表数据无法渲染`)).toBe(true);
  expect(app.shows(`id:${broken} >> text:第 3 个序列缺少数值（应有 7 个，实际 3 个），可以用表格查看能读懂的部分。`)).toBe(true);
  await app.press(`id:${broken}:as-table`);
  expect(app.shows(`id:${broken}:data >> text:p95`)).toBe(true);
  await app.press(`id:${broken}:raw`);
  expect(app.shows(`id:${broken}:raw-text`)).toBe(true);
  expect(app.texts().join("\n")).toContain('"name":"p99","values":[88,97,91]');
});

test("streaming: a placeholder until the chart's block closes, then the chart", async () => {
  const app = await start("t-charts");
  await app.type("id:composer", "两只指数对比下");
  await app.submit("id:composer");
  await app.waitFor("id:chart-placeholder");
  expect(app.texts()).toContain("正在生成图表…（数据还在流式输出）");
  await app.waitFor("id:streaming", { state: "gone", timeout: 30_000 });
  expect(app.shows("id:chart-placeholder")).toBe(false);
  expect(app.texts()).toContain("上证 50 与创业板");
  expect(app.texts()).toContain("创业板午后跌幅扩大，上证 50 相对抗跌。");
});
