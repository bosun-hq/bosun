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
    for (const id of ["option:rel-q2:1", "option:rel-q2:2", "submit:rel-q2", "qtab:rel-q2:1", "qtab:rel-q2:3"]) {
      expect(targets[id]!.height).toBeGreaterThanOrEqual(44);
      expect(targets[id]!.width).toBeLessThanOrEqual(320);
    }
    expect(app.count("id:question-pages >> id:submit:rel-q2")).toBe(0);
    expect(app.count("id:question-pages >> id:qtab:rel-q2:1")).toBe(0);
    expect(app.shows("id:composer")).toBe(true);
    app.dispose();
  });
}

const lifecycle = (scenario: string, reducedMotion = false, phone = false) => open("./testing/AgentCardLifecycleApp.tsx", {
  width: phone ? 375 : 900, height: phone ? 820 : 900, platform: phone ? "ios" : "macos",
  reducedMotion, clock: {}, host: { params: { scenario } },
});

for (const reduced of [false, true]) {
  const mode = reduced ? "reduced" : "normal";
  test(`${mode}: a recycled List cell retires the old action without folding a different item`, async () => {
    const app = await lifecycle("recycle", reduced);
    await app.waitFor("id:mount:1 >> id:old-action");
    await app.press("id:recycle");
    await app.waitFor("id:mount:1 >> id:receipt:next");
    expect(app.count("id:old-action")).toBe(0);
    expect(app.shows("id:trace >> text:idle")).toBe(true);
    await app.press("id:toggle");
    expect(app.shows(`id:trace >> text:${reduced ? "idle" : "disclosure/next/220"}`)).toBe(true);
    app.dispose();
  });

  test(`${mode}: the host without shaders uses the decision fade and immediately drops the button`, async () => {
    const app = await lifecycle("recycle", reduced);
    await app.waitFor("id:old-action");
    await app.press("id:old-action");
    await app.waitFor("id:receipt:old");
    expect(app.count("id:old-action")).toBe(0);
    expect(app.shows(`id:trace >> text:${reduced ? "idle" : "decision/old/240/fade"}`)).toBe(true);
    app.dispose();
  });

  for (const action of ["skip", "decline"]) {
    test(`${mode}: ${action} retires the dock and returns focus once`, async () => {
      const app = await lifecycle(action, reduced);
      await app.waitUntil(() => app.enabled(`id:${action}:t-pay`));
      await app.press(`id:${action}:t-pay`);
      expect(app.count("id:question-dock")).toBe(0);
      expect(app.shows(`id:trace >> text:${reduced ? "idle" : "question/t-pay:t-pay/220"}`)).toBe(true);
      if (!reduced) {
        expect(app.shows("text:focus-0")).toBe(true);
        await app.wait(220);
      }
      expect(app.shows("text:focus-1")).toBe(true);
      app.dispose();
    });
  }
}

test("multi-select ArrowDown reaches every option, then ArrowUp moves back from the last one", async () => {
  const app = await lifecycle("arrows");
  await app.waitFor("id:choices:multi");
  await app.keyboard.press("tab");
  for (const labels of ["开发", "开发/预览", "开发/预览/测试", "开发/预览/测试/生产"]) {
    await app.keyboard.press("down");
    expect(app.shows(`text:picks-${labels}`)).toBe(true);
  }
  await app.keyboard.press("up");
  expect(app.shows("text:picks-开发/预览/生产")).toBe(true);
  app.dispose();
});

for (const overlay of ["search", "find", "approval"]) {
  test(`a ${overlay} overlay opened while the dock exits keeps focus`, async () => {
    const app = await lifecycle("skip");
    await app.waitUntil(() => app.enabled("id:skip:t-pay"));
    await app.press("id:skip:t-pay");
    await app.press(`id:${overlay}`);
    await app.wait(220);
    expect(app.shows("text:focus-0")).toBe(true);
    app.dispose();
  });
}

test("the final subagent approval stays mounted for its own fold", async () => {
  const app = await lifecycle("subagent");
  await app.waitUntil(() => app.enabled("id:subagent-approve:read"));
  await app.press("id:subagent-approve:read");
  await app.waitFor("id:receipt-toggle:read");
  expect(app.shows("id:trace >> text:/decision\\/t-pay:read\\/240\\/(shader|fade)/")).toBe(true);
  await app.press("id:receipt-toggle:read");
  await app.waitFor("id:subagent-approval-result:read");
  expect(app.count("id:subagent-approve:read")).toBe(0);
  expect(app.count("id:subagent-approval:read")).toBe(1);
  app.dispose();
});

test("readGroups refuses unsafe runs and a moving first step preserves the open group", async () => {
  const app = await lifecycle("groups");
  await app.waitFor("id:read-group:run:step6");
  expect(app.shows("text:failed=0 running=0 write=0 mixed=0 exit=0 attachment=0")).toBe(true);
  await app.press("id:read-group:run:step6");
  expect(app.count("id:call:run:step13")).toBe(1);
  await app.press("id:run-gap:run:step0");
  await app.waitFor("id:read-group:run:step0");
  expect(app.count("id:call:run:step13")).toBe(1);
  expect(app.count("id:call:run:step0")).toBe(1);
  await app.press("id:read-group:run:step0");
  expect(app.count("id:call:run:step13")).toBe(0);
  expect(app.count("id:fade-bottom:run")).toBe(0);
  app.dispose();
});

test("the NavStack restores the first composer and a single dock when the child pops", async () => {
  const app = await lifecycle("stack", false, true);
  await app.waitFor("id:question-dock >> id:skip:t-pay");
  await app.press("id:push");
  await app.waitFor("id:question-dock >> id:skip:t-release");
  expect(app.count("id:question-dock")).toBe(1);
  expect(app.shows("id:owner >> text:t-release")).toBe(true);
  await app.press("id:pop");
  await app.waitFor("id:question-dock >> id:skip:t-pay");
  expect(app.count("id:question-dock")).toBe(1);
  expect(app.shows("id:owner >> text:t-pay")).toBe(true);
  await app.waitUntil(() => app.enabled("id:skip:t-pay"));
  await app.press("id:skip:t-pay");
  await app.wait(220);
  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("x");
  app.dispose();
});

test("the dock scrolls long options without displacing the action bar or composer", async () => {
  const app = await lifecycle("stack", false, true);
  await app.waitFor("id:question-pages >> id:option:t-pay:1");
  const frames = async (revision: number) => {
    const prefix = `frames:${revision}:`;
    await app.keyboard.press("f9");
    await app.waitUntil(() => app.texts().some(line => line.startsWith(prefix)));
    return JSON.parse(app.texts().find(line => line.startsWith(prefix))!.slice(prefix.length)) as
      Record<"option" | "footer" | "composer", { x: number; y: number; width: number; height: number }>;
  };
  const before = await frames(1);
  await app.scroll("id:question-pages", 100);
  const after = await frames(2);
  expect(after.option.y).toBeLessThan(before.option.y);
  expect(after.footer).toEqual(before.footer);
  expect(after.composer).toEqual(before.composer);
  expect(after.footer.height).toBeGreaterThanOrEqual(44);
  expect(after.footer.y + after.footer.height).toBeLessThanOrEqual(after.composer.y);
  expect(after.composer.y + after.composer.height).toBeLessThanOrEqual(820);
  app.dispose();
});

test("a narrow approval hides its hints even inside a wide desktop window", async () => {
  const app = await lifecycle("width");
  await app.waitUntil(() => app.enabled("id:approve:approval-width"));
  await app.drag("id:approval:approval-width >> text:/需要批准/", { x: 0, y: 0 });
  const hint = "id:approve:approval-width:hint";
  for (let tabs = 0; tabs < 3 && !app.count(hint); tabs++) await app.keyboard.press("tab");
  await app.waitFor(hint);
  await app.keyboard.press("f9");
  expect(app.count(hint)).toBe(0);
  await app.keyboard.press("f9");
  await app.waitFor(hint);
  app.dispose();
});
