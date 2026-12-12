import { expect, open, test } from "nsh/test";
import { touchTargets } from "./testing/touch";

for (const reducedMotion of [false, true]) {
  const desktop = { platform: "macos", clock: {}, reducedMotion } as const;
  const mode = reducedMotion ? "reduced motion" : "normal motion";

  test(`${mode}: the signed receipt replaces the old controls and keeps the exact action`, async () => {
    const app = await open("./testing/ApprovalRowsApp.tsx", { ...desktop, width: 900, height: 2400 });
    await app.waitFor("id:approve:itm_ap1");
    expect(app.enabled("id:approve:itm_ap1")).toBe(false);
    await app.wait(2000);
    await app.press("id:approve:itm_ap1");
    await app.waitFor("id:receipt-toggle:itm_ap1");
    expect(app.count("id:approve:itm_ap1")).toBe(0);
    expect(app.count("id:allow-menu:itm_ap1")).toBe(0);
    expect(app.count("id:tool-args:itm_ap1")).toBe(0);
    await app.press("id:receipt-toggle:itm_ap1");
    await app.waitFor("id:receipt-action:itm_ap1");
    expect(app.shows("id:receipt-action:itm_ap1 >> text:/demo.README/")).toBe(true);
    app.dispose();
  });

  test(`${mode}: one question above the composer, paged by keyboard, then removed with focus restored`, async () => {
    const app = await open("./DemoApp.tsx", { ...desktop, width: 1440, height: 900 });
    await app.waitFor("text:端到端加密");
    await app.press("id:thread:t-release");
    await app.waitFor("id:composer-dock >> id:question-dock >> id:option:rel-q2:1");
    expect(app.count("id:submit:rel-q2")).toBe(1);
    for (let page = 1; page <= 3; page++) {
      expect(app.shows(`id:question:rel-q2 >> text:${page} / 3`)).toBe(true);
      await app.keyboard.press("1");
      await app.waitUntil(() => app.enabled("id:submit:rel-q2"));
      await app.keyboard.press("enter");
    }
    await app.waitFor("id:question:rel-q2 >> text:已回答");
    expect(app.count("id:question-dock")).toBe(0);
    expect(app.count("id:submit:rel-q2")).toBe(0);
    if (!reducedMotion) await app.wait(230);
    await app.keyboard.press("x");
    expect(app.value("id:composer")).toBe("x");
    app.dispose();
  });

  test(`${mode}: only adjacent same-kind reads fold and command and output copies expire`, async () => {
    const app = await open("./testing/ToolCardsApp.tsx", {
      ...desktop, width: 900, height: 900, host: { params: { scenario: "grouped" } },
    });
    await app.waitFor("id:worklog:a");
    await app.press("id:worklog:a");
    await app.waitFor("id:read-group:a:a");
    expect(app.count("id:call:a:b")).toBe(0);
    expect(app.count("id:call:a:d")).toBe(1);
    expect(app.count("id:read-group:a:g1")).toBe(1);
    await app.press("id:read-group:a:a");
    expect(app.count("id:call:a:b")).toBe(1);
    await app.press("id:read-group:a:a");
    expect(app.count("id:call:a:b")).toBe(0);
    await app.press("id:call:a:check");
    for (const [kind, text] of [["command", "bun test"], ["output", "3 passed"]] as const) {
      const copy = `id:copy-${kind}:a:check`;
      await app.press(copy);
      await app.waitFor(`${copy} >> text:已复制`);
      expect(app.clipboard()).toBe(text);
      await app.wait(1200);
      expect(app.shows(`${copy} >> text:已复制`)).toBe(true);
      await app.wait(240);
      expect(app.shows(`${copy} >> text:复制`)).toBe(true);
    }
    await app.press("id:call:a:check");
    expect(app.count("id:copy-output:a:check")).toBe(0);
    await app.press("id:worklog:a");
    expect(app.count("id:call:a:check")).toBe(0);
    app.dispose();
  });

  test(`${mode}: a 320pt phone retires approval controls immediately and keeps details on demand`, async () => {
    const app = await open("./testing/MobileCardsApp.tsx", {
      platform: "ios", width: 320, height: 640, clock: {}, reducedMotion, host: { params: { only: "pay-ap1" } },
    });
    await app.waitFor("id:approve:pay-ap1");
    const targets = await touchTargets(app);
    for (const id of ["approve:pay-ap1", "allow-menu:pay-ap1", "decline:pay-ap1"]) {
      expect(targets[id]!.height).toBeGreaterThanOrEqual(44);
      expect(targets[id]!.width).toBeGreaterThanOrEqual(44);
      expect(targets[id]!.width).toBeLessThanOrEqual(320);
    }
    expect(app.count("id:approve:pay-ap1:hint")).toBe(0);
    await app.wait(2000);
    await app.press("id:approve:pay-ap1");
    await app.waitFor("id:receipt-toggle:pay-ap1");
    expect(app.count("id:approve:pay-ap1")).toBe(0);
    expect(app.count("id:decline:pay-ap1")).toBe(0);
    expect(app.count("id:receipt-action:pay-ap1")).toBe(0);
    await app.press("id:receipt-toggle:pay-ap1");
    await app.waitFor("id:receipt-action:pay-ap1 >> text:bun test test/callback.test.ts");
    app.dispose();
  });

  test(`${mode}: a 320pt phone docks a single question with full-size targets`, async () => {
    const app = await open("./testing/MobileThreadApp.tsx", {
      platform: "ios", width: 320, height: 640, clock: {}, reducedMotion,
    });
    await app.waitFor("id:thread-search");
    await app.press("id:thread:t-release");
    await app.waitFor("id:question-dock >> id:option:rel-q2:1");
    expect(app.count("id:option:rel-q2:1")).toBe(1);
    const targets = await touchTargets(app);
    for (const id of ["option:rel-q2:1", "option:rel-q2:2", "submit:rel-q2"]) {
      expect(targets[id]!.height).toBeGreaterThanOrEqual(44);
      expect(targets[id]!.width).toBeLessThanOrEqual(320);
    }
    expect(app.shows("id:composer")).toBe(true);
    app.dispose();
  });
}
