import { expect, open, test } from "nsh/test";

test("the live usage page shows reported quota while keeping unavailable data explicit", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1000, height: 900 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  expect(app.shows("text:暂无数据")).toBe(true);
  expect(app.shows("id:tile-total")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-history-unavailable");
  expect(app.shows("id:usage-chart")).toBe(false);
  expect(app.shows("id:usage-heatmap")).toBe(false);
  expect(app.shows("text:演示数据")).toBe(false);

  await app.press("id:usage-tab:limits");
  await app.waitFor("text:/剩余 75%/");
  expect(app.shows("text:2 个账号")).toBe(true);
  expect(app.shows("text:已达上限 · 剩余未知 · 重置时间未知")).toBe(true);
  expect(app.shows("text:未登录")).toBe(false);
  // An observation time shows only for an old or undated figure; a fresh one has no line.
  expect(app.shows("text:更新时间未知")).toBe(true);
  expect(app.shows("text:/更新于/")).toBe(false);
  // The weekly cap is binding even though the five-hour window has 75% left.
  expect(app.shows("id:quota:Codex >> text:已达上限")).toBe(true);
  expect(app.shows("id:quota-runtime:Codex >> id:usage-quota-logo:Codex")).toBe(true);
  expect(app.shows("id:quota-meter:Codex")).toBe(false);
  expect(app.shows("text:未能确认登录状态")).toBe(false);
  expect(app.shows("text:登录状态未知")).toBe(false);
  expect(app.shows("text:当前额度未知")).toBe(false);
  expect(app.shows("text:机器离线，当前额度不可用")).toBe(true);
  expect(app.shows("text:尚未收到运行时清单")).toBe(true);
  expect(app.shows("text:/剩余 (91|12|0)%/")).toBe(false);

  await app.press("id:usage-machine");
  await app.press("id:usage-machine:mini");
  await app.waitFor("id:quota-machine:peer", { state: "gone" });
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  expect(app.shows("id:quota-runtime:Claude Code")).toBe(false);
  expect(app.shows("text:/剩余 75%/")).toBe(true);

  await app.press("id:fixture-disconnect");
  await app.waitFor("text:在线状态未知，当前额度不可用");
  expect(app.shows("text:/剩余 75%/")).toBe(false);
  await app.press("id:fixture-remove-machine");
  await app.waitFor("id:quota-machine:peer");
  expect(app.shows("id:usage-machine >> text:所有机器")).toBe(true);
});

test("signed-out, unhealthy and profile-blocked runtimes expose neither quotas nor native readings", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1200, height: 900 });
  await app.press("id:nav-usage");
  for (const tab of ["limits", "tokens"]) {
    await app.press(`id:usage-tab:${tab}`);
    await app.waitFor(tab === "limits" ? "id:quota-runtime:Codex" : "id:usage-history-unavailable");
    expect(app.shows("text:不可见的读数")).toBe(false);
    expect(app.shows("text:/剩余 9%/")).toBe(false);
    await app.press("id:usage-runtime");
    await app.waitFor("id:usage-runtime:Codex");
    for (const runtime of ["Claude Code", "OpenCode", "Antigravity", "DSH"]) {
      for (const section of ["quota-runtime", "usage-readings", "usage-runtime"]) {
        expect(app.shows(`id:${section}:${runtime}`)).toBe(false);
      }
    }
    await app.press("id:usage-runtime:all");
  }
});

test("a signed-out machine keeps history but cannot leave an invisible account filter on live quotas", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1200, height: 900 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  await app.waitFor("id:usage-account");
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:mini");
  await app.press("id:usage-runtime");
  await app.press("id:usage-runtime:Codex");
  await app.press("id:usage-account");
  await app.press("id:usage-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  await app.press("id:fixture-sign-out");
  await app.waitFor("id:tile-total >> text:US$2.00");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-limits");
  expect(app.shows("id:usage-account")).toBe(false);
  expect(app.shows("id:quota-runtime:Codex")).toBe(false);
  await app.press("id:usage-tab:cost");
  await app.waitFor("id:tile-total >> text:US$5.50");
  expect(app.shows("id:usage-account >> text:所有账号")).toBe(true);
  expect(app.shows("id:usage-runtime >> text:所有运行时")).toBe(true);
});

test("the shared usage page shows the current-account quota at phone width", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "ios", width: 390, height: 844 });
  await app.press("id:toggle-sidebar");
  await app.press("id:nav-usage");
  await app.waitFor("id:sidebar", { state: "gone" });
  await app.press("id:usage-tab:limits");
  await app.waitFor("text:/剩余 75%/");
  expect(app.shows("id:quota-runtime:Codex")).toBe(true);
});


test("synced totals, token history and quota use the same account filter on desktop", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1000, height: 900 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  await app.waitFor("id:tile-total >> text:US$5.50");
  expect(app.shows("id:usage-history-partial")).toBe(true);
  expect(app.shows("text:/缺少价格的请求计入 token/")).toBe(false);
  expect(app.shows("id:usage-history-freshness")).toBe(false);
  expect(app.shows("text:/UTC/")).toBe(false);

  await app.press("id:usage-account");
  await app.press("id:usage-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  await app.waitFor("id:tile-total >> text:US$2.00");
  expect(app.shows("text:/缺少价格的请求计入 token/")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:tile-tokens >> text:125");
  await app.waitFor("id:usage-detail");
  expect(app.shows("id:usage-detail:machine")).toBe(true);
  await app.press("id:usage-detail:day");
  await app.press("id:usage-tab:limits");
  await app.waitFor("text:/剩余 75%/");
  expect(app.shows("text:/剩余 25%/")).toBe(false);
  await app.press("id:usage-account");
  await app.press("id:usage-account:all");
  await app.waitFor("text:/剩余 25%/");
});

test("iPhone displays synced token history in the shared usage view", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "ios", width: 390, height: 844 });
  await app.press("id:toggle-sidebar");
  await app.press("id:nav-usage");
  await app.press("id:fixture-usage-history");
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:tile-tokens >> text:400");
  expect(app.shows("id:usage-account")).toBe(true);
  expect(app.shows("id:sidebar")).toBe(false);
});

test("model details: the cost view shows cost and its share (未定价 for an unpriced model), the token view tokens and theirs", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  const priced = "id:usage-detail:row:Codex/gpt-6.2-sol";
  const unpriced = "id:usage-detail:row:Codex/gpt-5.5";
  await app.waitFor(priced);
  expect(app.shows("id:by-runtime:Codex >> id:by-runtime:Codex:logo")).toBe(true);
  // 费用: the share is of the total cost (US$5.50 in the headline), and a model nobody priced has none.
  expect(app.shows(`${priced} >> text:<US$0.01`)).toBe(true);
  expect(app.shows(`${priced} >> text:<0.1%`)).toBe(true);
  expect(app.shows(`${unpriced} >> text:未定价`)).toBe(true);
  expect(app.shows(`${unpriced} >> text:—`)).toBe(true);
  expect(app.shows("id:usage-detail >> text:费用")).toBe(true);
  // token: the same rows, tokens and their share of the tokens; nothing priced, no 费用 column.
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  await app.waitFor(priced);
  expect(app.shows(`${priced} >> text:31.3%`)).toBe(true);
  expect(app.shows(`${unpriced} >> text:68.8%`)).toBe(true);
  expect(app.shows("id:usage-tokens >> text:/US\\$|\\$|未定价|费用/")).toBe(false);
});

for (const phone of [false, true]) test(`53-week token calendar on ${phone ? "phone" : "desktop"} keeps empty dates blank`, async () => {
  const app = await open("./testing/LiveUsageApp.tsx", {
    platform: phone ? "ios" : "macos", width: phone ? 390 : 1200, height: 900, host: { params: { apiKey: "history" } },
  });
  await app.press(phone ? "id:tab:usage" : "id:nav-usage");
  expect(app.shows("id:usage-heatmap")).toBe(false);
  await app.press(phone ? "id:usage-tab:1" : "id:usage-tab:tokens");
  await app.waitFor("id:usage-heatmap");
  const day = "id:heat-day:" + new Date().toISOString().slice(0, 10);
  expect(app.shows("id:usage-heatmap >> text:暂无数据")).toBe(false);
  await app.press(day);
  await app.waitFor("id:usage-heatmap >> text:/400 token/");
  await app.press(phone ? "id:heat-metric:1" : "id:heat-metric:requests");
  await app.press(day);
  await app.waitFor("id:usage-heatmap >> text:/5 次请求/");
  await app.press(phone ? "id:heat-metric:2" : "id:heat-metric:cost");
  await app.press(day);
  await app.waitFor("id:usage-heatmap >> text:/US\\$5.50.*部分/");
  await app.press(phone ? "id:usage-tab:0" : "id:usage-tab:cost");
  await app.waitFor("id:usage-heatmap", { state: "gone" });
});

test("limited live windows and low native, relay and live readings rank together with amber bars", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", {
    platform: "macos", width: 1280, height: 1000, host: { params: { warnings: "1" } },
  });
  await app.press("id:nav-usage");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-readings:所有运行时 >> text:$17.20 / $20.00");
  const text = app.texts().join("\n");
  const expected = ["有账号已达上限", "剩余 4%", "relay.example", "剩余 15%", "剩余 86%"];
  for (const label of expected) expect(text).toContain(label);
  for (let i = 1; i < expected.length; i++) expect(text.indexOf(expected[i - 1]!)).toBeLessThan(text.indexOf(expected[i]!));
  const fill = (id: string) => app.viewStyle(`id:quota-fill:${id}`)?.backgroundColor;
  expect(fill("weekly")).toBeDefined();
  expect(fill("每周")).toEqual(fill("weekly"));
  expect(fill("已用")).toEqual(fill("weekly"));
  expect(fill("five_hour")).toBeDefined();
  expect(fill("five_hour")).not.toEqual(fill("weekly"));
  app.dispose();
});

for (const platform of ["macos", "ios"] as const) {
  const phone = platform === "ios";
  const detail = async (apiKey: string) => {
    const app = await open("./testing/LiveUsageApp.tsx", {
      platform, width: phone ? 390 : 1440, height: phone ? 844 : 1100, host: { params: { apiKey } },
    });
    await app.press(phone ? "id:tab:settings" : "id:settings");
    const page = phone ? "id:machine-row:mini" : "id:settings-nav:runtimes";
    await app.waitFor(page);
    await app.press(page);
    await app.waitFor("id:settings-runtime:mini:codex");
    expect(app.shows("label:Codex，API 密钥授权，详情")).toBe(true);
    await app.press("id:settings-runtime:mini:codex");
    await app.waitFor("id:runtime-detail:codex");
    expect(app.texts().join(" ")).toContain("API 密钥授权");
    return app;
  };

  if (!phone) test("a runtime detail left open across the hour rechecks the last day before navigating", async () => {
    const app = await detail("rollover");
    await app.waitFor("label:查看用量");
    await app.press("id:fixture-next-hour");
    await app.press("label:查看用量");
    await app.waitFor("id:usage-runtime >> text:Codex");
    await app.waitFor("id:tile-total >> text:US$5.50");
  });

  test(`${platform}: a key-only runtime without history cannot link to other providers' limits`, async () => {
    const app = await detail("accounts");
    expect(app.shows("label:查看用量")).toBe(false);
  });

  test(`${platform}: a key-only runtime with history opens its own usage, not subscription limits`, async () => {
    const app = await detail("history");
    await app.press("label:查看用量");
    await app.waitFor("id:usage-view");
    await app.waitFor("id:usage-runtime >> text:Codex");
    expect(app.shows("id:usage-machine >> text:Fixture Mini")).toBe(true);
    await app.waitFor(phone ? "id:usage-total-value >> text:US$5.50" : "id:tile-total >> text:US$5.50");
    expect(app.shows("id:usage-limits")).toBe(false);
  });
}
