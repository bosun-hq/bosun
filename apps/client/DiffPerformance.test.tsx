import { type App, expect, open, test } from "nsh/test";

const start = () => open("./testing/DiffPerformanceApp.tsx", {
  platform: "macos", width: 1440, height: 900,
});

test("large diff preserves source text, token styles and line sides", async () => {
  const app = await start();
  await app.waitFor("id:diff-line:new:90");
  expect(app.shows('text:    raw = request.get_data()')).toBe(true);
  expect(app.shows('text:    log.debug("verified-000")')).toBe(true);
  expect(app.spanStyle("text:get_data >> nth=0")).toMatchObject({
    color: "#0f7480ff", backgroundColor: "#00b48947", fontSize: 13,
  });
  expect(app.spanStyle("text:dumps >> nth=0")).toMatchObject({ color: "#0f7480ff", backgroundColor: "#f54b453d" });

  await app.press("id:diff-split");
  await app.waitFor("id:diff-line:old:90");
  expect(app.shows("id:diff-line:new:90")).toBe(true);
  expect(app.shows("id:diff-line:new:91")).toBe(true);
  expect(app.shows("id:diff-line:old:91")).toBe(true);
  expect(app.shows("id:diff-empty:old")).toBe(true);
  await app.press("id:diff-line:new:91");
  await app.waitFor("id:diff-selection");
  expect(app.texts()).toContain("已选 1 行");
});

test("large diff scrolls from the first row to the final row", async () => {
  const app = await start();
  await app.waitFor("id:diff-line:new:88");
  const end = "id:diff-line:new:1837";
  expect(app.shows(end)).toBe(false);
  // AppKit can coalesce wheel events. Stop on the final row, with a bounded
  // number of shorter gestures so each stays below the native driver timeout.
  for (let step = 0; step < 24 && !app.shows(end); step++) {
    await app.scroll("id:diff-unified-lines", 5_000);
  }
  await app.waitFor(end);
  expect(app.shows('text:    log.debug("verified-249")')).toBe(true);
  expect(app.shows("id:diff-line:new:88")).toBe(false);
}, 180_000);

async function scroll(app: App, layout: "unified" | "split", phase: string, distance: number) {
  const started = performance.now();
  console.log(`diff-perf ${layout} ${phase} start ${distance}pt`);
  await app.scroll(`id:diff-${layout}-lines`, distance);
  console.log(`diff-perf ${layout} ${phase} end ${Math.round(performance.now() - started)}ms`);
}

for (const layout of ["unified", "split"] as const) {
  test(`large diff scroll benchmark (${layout})`, async () => {
    const app = await start();
    await app.waitFor("id:diff-line:new:88");
    if (layout === "split") {
      await app.press("id:diff-split");
      await app.waitFor("id:diff-line:new:88");
    }
    // Keep the gesture away from the list end so overscroll is outside the sample.
    await app.wait(1_500);
    await scroll(app, layout, "forward", 6_000);
    expect(app.shows("id:diff-line:new:88")).toBe(false);
    expect(app.shows("id:diff-line:new:1837")).toBe(false);
    await scroll(app, layout, "back", -6_000);
    await app.waitFor("id:diff-line:new:88");
  }, 120_000);
}
