import { expect, open, test, type App } from "nsh/test";

const stripColors = (app: App, prefix = "") =>
  ["output", "input", "cacheRead", "cacheWrite"].map(key => app.viewStyle(`id:strip:${prefix}${key}`)?.backgroundColor);

for (const reducedMotion of [false, true]) {
  test(`ratio strips retain each type's color across metrics, ranges and devices, reduced motion = ${reducedMotion}`, async () => {
    const colorScheme = reducedMotion ? "dark" : "light";
    const desktop = await open("./testing/UsageBoardApp.tsx", {
      platform: "macos", width: 1440, height: 900, clock: {}, reducedMotion, colorScheme,
    });
    await desktop.waitFor("id:strip:token-type:cacheWrite");
    const colors = stripColors(desktop, "token-type:");
    expect(colors.every(Boolean)).toBe(true);
    expect(new Set(colors).size).toBe(4);
    await desktop.press("id:usage-range:24h");
    await desktop.press("id:usage-tab:tokens");
    await desktop.waitFor("id:usage-tokens");
    expect(stripColors(desktop, "token-type:")).toEqual(colors);
    // Only Claude reports cache writes in this inventory.
    await desktop.press("id:usage-runtime");
    await desktop.press("id:usage-runtime:Codex");
    await desktop.waitFor("id:strip:token-type:cacheWrite", { state: "gone" });
    expect(stripColors(desktop, "token-type:").slice(0, 3)).toEqual(colors.slice(0, 3));
    desktop.dispose();

    const phone = await open("./testing/MobileUsageApp.tsx", {
      platform: "ios", width: 390, height: 844, clock: {}, reducedMotion, colorScheme,
    });
    await phone.waitFor("id:tab:usage");
    await phone.press("id:tab:usage");
    await phone.waitFor("id:usage-limits");
    await phone.press("id:usage-tab:0");
    await phone.waitFor("id:strip:cacheWrite");
    expect(stripColors(phone)).toEqual(colors);
    await phone.press("id:usage-tab:1");
    await phone.waitFor("id:usage-tokens");
    expect(stripColors(phone)).toEqual(colors);
    phone.dispose();
  });

  test(`context stays scoped to the reporting machine and runtime, reduced motion = ${reducedMotion}`, async () => {
    const app = await open("./testing/UsageControlsApp.tsx", {
      platform: "macos", width: 328, height: 500, reducedMotion, host: { params: { context: "1" } },
    });
    await app.waitFor("id:context-grid");
    expect(app.shows("id:context-used:39")).toBe(true);
    expect(app.shows("id:context-used:40")).toBe(false);
    expect(app.texts().join(" ")).toContain("12.3k / 200k");
    expect(app.texts().join(" ")).toContain("Antigravity 上报");
    await app.hover("id:context-legend:used");
    expect(app.viewStyle("id:context-used:0")?.opacity).toBe(1);
    expect(Math.round(100 * app.viewStyle("id:context-remaining:39")!.opacity)).toBe(22);
    await app.hover("id:context-legend:remaining");
    expect(Math.round(100 * app.viewStyle("id:context-used:0")!.opacity)).toBe(22);
    expect(app.viewStyle("id:context-remaining:39")?.opacity).toBe(1);
    await app.setViewport(212, 500);
    await app.waitFor("id:context-strip");
    expect(app.count("id:context-used:1")).toBe(0);
    await app.press("id:fresh");
    expect(app.shows("id:runtime-context")).toBe(false);
    await app.press("id:previous");
    await app.waitFor("id:runtime-context >> text:20k / 200k · 10.0%");
    expect(app.shows("id:runtime-context >> text:/12.3[Kk]/")).toBe(false);
    await app.press("id:peer");
    expect(app.shows("id:runtime-context")).toBe(false);
    await app.press("id:other");
    expect(app.shows("id:runtime-context")).toBe(false);
    await app.press("id:mini");
    await app.waitFor("id:context-strip");
    app.dispose();
  });

  test(`changing ranges retargets retained slots without leaking stale cells, reduced motion = ${reducedMotion}`, async () => {
    const app = await open("./testing/UsageBoardApp.tsx", {
      platform: "macos", width: 1024, height: 820, reducedMotion, host: { params: { styles: "1" } },
    });
    await app.waitFor("id:usage-col:29");
    await app.press("id:usage-range:90d");
    await app.waitFor("id:usage-col:89");
    await app.press("id:usage-range:7d");
    expect(app.count("id:usage-col:7")).toBe(0);
    await app.press("id:fixture-style:cumulative_matrix");
    await app.waitFor("id:usage-cell:Codex:6");
    await app.press("id:usage-range:24h");
    await app.hover("id:usage-cell:Codex:23");
    expect(app.shows("id:usage-tooltip >> text:Codex")).toBe(true);
    expect(app.shows("id:usage-tooltip >> text:/\\d\\d:00 – \\d\\d:00/")).toBe(true);
    await app.press("id:fixture-style:stacked");
    await app.waitFor("id:usage-stacked");
    await app.press("id:usage-range:7d");
    await app.waitFor("id:usage-col:6");
    expect(app.count("id:usage-col:7")).toBe(0);
    await app.press("id:usage-tab:tokens");
    await app.waitFor("id:usage-tokens");
    await app.hover("id:usage-col:6");
    expect(app.shows("id:usage-tooltip >> text:/ token$/")).toBe(true);
    await app.press("id:by-runtime:Codex");
    await app.press("id:by-runtime:Claude Code");
    expect(app.shows("id:by-runtime:Claude Code >> text:已聚焦")).toBe(true);
    expect(Math.round(100 * app.viewStyle("id:by-runtime:Codex")!.opacity)).toBe(42);
    app.dispose();
  });
}

test("the phone uses a single context strip even when 40 cells could fit", async () => {
  const app = await open("./testing/UsageControlsApp.tsx", {
    platform: "ios", width: 390, height: 844, host: { params: { context: "1" } },
  });
  await app.waitFor("id:context-strip");
  expect(app.count("id:context-used:1")).toBe(0);
  expect(app.shows("id:context-legend:remaining")).toBe(true);
  app.dispose();
});
