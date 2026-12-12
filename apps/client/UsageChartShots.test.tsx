// Native (AppKit) captures of the usage charts for the Fish Charts restyle (#674), light and dark:
//   nsh test UsageChartShots.test.tsx --target macos
// They run on a manual clock with reduced motion, so the columns are at rest. The same test ran on the
// tree before the restyle for the "before" images (the legend steps only exist after it).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const OUT = "./screenshots/674-chart-style/raw";

// Headless runs draw nothing: there the steps are a smoke test and no file is written.
async function snap(app: App, name: string) {
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`${OUT}/${name}.png`);
}

async function shot(app: App, name: string) {
  await app.wait(500);
  await new Promise((r) => setTimeout(r, 700));
  await snap(app, name);
}

for (const scheme of ["light", "dark"] as const) {
  test(`usage charts ${scheme}`, async () => {
    const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {}, colorScheme: scheme, reducedMotion: true });
    await app.waitFor("id:usage-col:29");
    await shot(app, `${scheme}-cost`);
    await app.hover("id:usage-col:24");
    await app.waitFor("id:usage-tooltip");
    await shot(app, `${scheme}-cost-hover`);
    if (app.shows("id:usage-chart-legend:Claude Code")) {
      await app.hover("id:usage-chart-legend:Claude Code");
      await shot(app, `${scheme}-cost-legend-focus`);
    }
    await app.press("id:usage-tab:tokens");
    await app.waitFor("id:usage-tokens");
    await app.hover("id:usage-col:20");
    await app.waitFor("id:usage-tooltip");
    await shot(app, `${scheme}-tokens-hover`);
    await app.press("id:usage-range:7d");
    await app.waitFor("id:usage-col:6");
    await shot(app, `${scheme}-tokens-7d`);
    await app.press("id:usage-tab:cost");
    await app.waitFor("id:usage-cost");
    await app.press("id:usage-detail:project");
    await app.waitFor("id:usage-detail:project-note");
    await shot(app, `${scheme}-cost-empty-breakdowns`);
    // 90 天: ninety columns, the densest case.
    await app.press("id:usage-detail:model");
    await app.press("id:usage-range:90d");
    await app.waitFor("id:usage-col:89");
    await app.hover("id:usage-col:70");
    await app.waitFor("id:usage-tooltip");
    await shot(app, `${scheme}-cost-90d-hover`);
    await app.press("id:usage-tab:limits");
    await app.waitFor("id:usage-limits");
    await shot(app, `${scheme}-limits`);
    expect(app.shows("id:usage-limits")).toBe(true);
  }, 120_000);
}

// Motion: the real clock and no reduced motion. The columns grow in once the chart is in view.
test("usage chart grows in", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, colorScheme: "light", reducedMotion: false });
  for (let i = 0; i < 4; i++) await snap(app, `light-grow-${i}`);
  await new Promise((r) => setTimeout(r, 2500));
  await snap(app, "light-grow-end");
}, 60_000);

// 90 天 with motion on a real clock: ninety columns grow in within the stagger budget, and a capture on the way
// shows them part grown.
test("90 days grow in", async () => {
  const app = await open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, colorScheme: "light", reducedMotion: false });
  await app.waitFor("id:usage-col:29");
  await app.press("id:usage-range:90d");
  await app.waitFor("id:usage-col:89");
  for (let i = 0; i < 3; i++) await snap(app, `light-grow90-${i}`);
  await new Promise((r) => setTimeout(r, 2500));
  await snap(app, "light-grow90-end");
}, 60_000);

// The primitives on their own (line, sparkline, grouped and stacked bars, forecast hatch, Other): after only.
for (const scheme of ["light", "dark"] as const) {
  test(`fish primitives ${scheme}`, async () => {
    const app = await open("./testing/FishChartsApp.tsx", { platform: "macos", width: 1100, height: 1180, clock: {}, colorScheme: scheme, reducedMotion: true });
    await app.waitFor("id:fish-line-col:29");
    await shot(app, `${scheme}-prims`);
    await app.hover("id:fish-line-col:12");
    await app.waitFor("id:fish-line-chart");
    await shot(app, `${scheme}-prims-line-hover`);
    await app.hover("id:fish-stacked-col:5");
    await shot(app, `${scheme}-prims-stacked-hover`);
  }, 120_000);
}
