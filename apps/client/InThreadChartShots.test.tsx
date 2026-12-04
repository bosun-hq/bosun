// Native (AppKit) captures of the chart blocks in a reply for the Fish Charts restyle (#674), light and dark:
//   nsh test InThreadChartShots.test.tsx --target macos
// The window is tall enough to hold the whole thread, so nothing is scrolled and every capture shows each chart where it sits
// (apps/client/testing/inthread-pairs-674.py crops them). They run on a manual clock with reduced motion, so the charts are at
// rest. The same test ran on the tree before the restyle for the "before" images. Headless runs draw nothing: there the
// steps are a smoke test.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { BROKEN_CHART, marketChart, projectArea, USAGE_BAR } from "./src/data/chartFixtures";
import { blockKey } from "./src/ui/charts/spec";

const OUT = "./screenshots/674-inthread-charts/raw";

async function snap(app: App, name: string) {
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`${OUT}/${name}.png`);
}

async function shot(app: App, name: string) {
  await app.wait(500);
  await new Promise((r) => setTimeout(r, 600));
  await snap(app, name);
}

const chartId = (item: string, value: unknown) => `bosun-chart:${blockKey(item, "bosun-chart", JSON.stringify(value))}`;

for (const scheme of ["light", "dark"] as const) {
  test(`in-thread charts ${scheme}`, async () => {
    const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 3400, clock: {}, colorScheme: scheme, reducedMotion: true });
    await app.waitFor("id:timeline");
    await app.waitFor("text:端到端加密");
    await app.press("id:thread:t-charts");
    await app.wait(50);
    const line = chartId("charts-a1", marketChart());
    const bar = chartId("charts-a2", USAGE_BAR);
    const area = chartId("charts-a2", projectArea());
    const broken = chartId("charts-a3", BROKEN_CHART);
    await app.waitFor(`id:${line}`);
    // The market recap: tiles, the four-line chart with its lunch-break band; the ranking; the area chart with ten series
    // (the ninth and tenth fold into 其他); data that does not read (its table open).
    await app.press(`id:${broken}:as-table`);
    await shot(app, `${scheme}-rest`);
    await app.hover(`id:${line}:plot`);
    await app.waitFor(`id:${line}:plot:tooltip`);
    await shot(app, `${scheme}-line-hover`);
    await app.hover(`id:${bar}:bars`);
    await shot(app, `${scheme}-bars-hover`);
    await app.hover(`id:${area}:plot`);
    await app.waitFor(`id:${area}:plot:tooltip`);
    await shot(app, `${scheme}-area-hover`);
    expect(app.shows(`id:${broken}`)).toBe(true);
  }, 120_000);

  // A reply that is still streaming shows the placeholder until the block closes, then the chart.
  test(`streamed chart ${scheme}`, async () => {
    const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, colorScheme: scheme });
    await app.waitFor("id:timeline");
    await app.waitFor("text:端到端加密");
    await app.press("id:thread:t-charts");
    await app.hover("id:composer"); // the pointer off the sidebar row, or its details popover floats over the chart
    await app.wait(50);
    await app.type("id:composer", "两只指数对比下");
    await app.submit("id:composer");
    // Look in small steps: the placeholder is on screen only while the fence is open.
    for (let i = 0; i < 100 && !app.shows("id:chart-placeholder"); i++) await app.wait(20);
    if (app.shows("id:chart-placeholder")) await snap(app, `${scheme}-streaming`);
    await app.waitFor("id:streaming", { state: "gone", timeout: 30_000 });
    await app.wait(3000);
    await snap(app, `${scheme}-streamed`);
    expect(app.texts()).toContain("上证 50 与创业板");
  }, 120_000);
}
