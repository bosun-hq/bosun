import { expect, open, test } from "nsh/test";
import { quotaBlocks, sourceBlock } from "./src/ui/usage/RuntimeUsageReadings";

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

test("RuntimeUsageReadings fixes inverted HTTP remaining bar, filters expired readings, renders quotaGroups with notStarted, and excludes raw tokens/次 in quota mode", () => {
  const now = Date.UTC(2026, 11, 13, 10, 0);
  const hour = 3_600_000;

  // HTTP { used: 17.2, limit: 20 } must yield 14% remaining share (not inverted 86%).
  const activeHttp = sourceBlock({
    id: "relay", host: "relay.example", runtime: "all", at: now,
    values: { balance: 42.8, used: 17.2, limit: 20, reset: now + hour },
  }, true, now);
  expect(activeHttp?.lines[0]?.label).toBe("已用");
  expect(activeHttp?.lines[0]?.remaining).toBe(true);
  expect(Math.round(activeHttp?.lines[0]?.percent ?? -1)).toBe(14);

  // Expired HTTP resetAt <= now must be filtered out in quota mode.
  const expiredHttp = sourceBlock({
    id: "expired", host: "old.example", runtime: "codex", at: now - hour,
    values: { used: 18, limit: 20, reset: now },
  }, true, now);
  expect(expiredHttp).toBeNull();

  // Structured quotaGroups render with remaining share and notStarted -> 未开始.
  const structured = quotaBlocks({
    id: "agy", version: "1.6.0", login: "logged_in", accountCount: 1, limits: [],
    quotaGroups: [{
      key: "gemini", label: "Gemini 模型",
      windows: [
        { window: "five_hour", remaining: 1, resetAt: now + 5 * hour, observedAt: now, limited: false, notStarted: true },
        { window: "weekly", remaining: 0.22, resetAt: now + 19 * hour, observedAt: now, limited: false },
        { window: "secondary", remaining: 0.5, resetAt: now, observedAt: now - hour, limited: false },
      ],
    }],
    nativeUsage: [
      { label: "今日输入", value: 144_000, unit: "tokens", at: now },
      { label: "今日请求", value: 33, unit: "次", at: now },
    ],
  }, now);
  expect(structured).toHaveLength(2);
  expect(structured[0]).toMatchObject({ title: "Gemini 模型", headline: "100%", unit: "剩余" });
  expect(structured[0]!.lines[0]!.value).toContain("未开始");
  expect(structured[0]!.lines[0]!.marker).toBeNull();
  expect(structured[1]).toMatchObject({ title: "Gemini 模型", headline: "22%", unit: "剩余" });

  // Legacy nativeUsage fallback never emits tokens or 次 counters in quota mode, and drops expired resetAt <= now.
  const legacy = quotaBlocks({
    id: "agy", version: "1.5.25", login: "logged_in", accountCount: 1, limits: [],
    nativeUsage: [
      { label: "今日输入", value: 144_000, unit: "tokens", at: now },
      { label: "今日请求", value: 33, unit: "次", at: now },
      { label: "Expired · weekly 剩余", value: 10, unit: "%", at: now - hour, resetAt: now },
      { label: "Gemini · weekly 剩余", value: 25, unit: "%", at: now, resetAt: now + hour },
    ],
  }, now);
  expect(legacy).toHaveLength(1);
  expect(legacy[0]).toMatchObject({ title: "Gemini", headline: "25%", unit: "剩余" });
});

test("UsageView labels excluded unresolved legacy machines in All Machines, hides empty aliases from 所有账号, and preserves per-device legacy history", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", {
    platform: "macos", width: 1200, height: 900, host: { params: { legacy: "1" } },
  });
  await app.press("id:nav-usage");
  // Confirmed multi-machine total = $2.00 + $1.00 = $3.00 (legacy $1.00 excluded!).
  await app.waitFor("id:tile-total >> text:US$3.00");
  await app.waitFor("id:usage-history-legacy-excluded");
  expect(app.shows("text:/已从多机合计中排除缺少来源校验的旧版记录：Fixture Mini Legacy/")).toBe(true);

  // 所有账号 only exposes the single active canonical account (`账号 1`), hiding the empty alias and excluded legacy alias!
  await app.press("id:usage-account");
  await app.waitFor("id:usage-account:use_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  expect(app.shows("id:usage-account:use_eeeeeeeeeeeeeeeeeeeeeeeeee")).toBe(false);
  expect(app.shows("id:usage-account:use_bbbbbbbbbbbbbbbbbbbbbbbbbb")).toBe(false);
  await app.press("id:usage-account:all");

  // Switching to the legacy machine individually preserves its full $1.00 history with no exclusion banner!
  await app.press("id:usage-machine");
  await app.press("id:usage-machine:mini-legacy");
  await app.waitFor("id:tile-total >> text:US$1.00");
  expect(app.shows("id:usage-history-legacy-excluded")).toBe(false);
});

test("Antigravity transient unknown-login stays visible on Usage Limits and runtime picker without stale balance and recovers live via scoped recheck", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", {
    platform: "macos", width: 1200, height: 900, host: { params: { agyFlap: "1" } },
  });
  await app.press("id:nav-usage");
  await app.press("id:usage-tab:limits");
  // Under All Runtimes: Antigravity stays visible with explicit unavailable/recheck state and ZERO stale 91% balance!
  await app.waitFor("id:quota-runtime:Antigravity");
  await app.waitFor("id:quota-recheck:Antigravity:dev_mbp_agy_test");
  expect(app.shows("id:quota-runtime:Antigravity >> text:未能确认登录状态")).toBe(true);
  expect(app.shows("text:/剩余 91%/")).toBe(false);

  // Runtime picker keeps Antigravity selectable (does not vanish or kick back to All Runtimes).
  await app.press("id:usage-runtime");
  await app.waitFor("id:usage-runtime:Antigravity");
  await app.press("id:usage-runtime:Antigravity");
  await app.waitFor("id:usage-runtime >> text:Antigravity");
  await app.waitFor("id:quota-recheck:Antigravity:dev_mbp_agy_test");
  expect(app.shows("id:quota-runtime:Codex")).toBe(false);

  // Clicking scoped 重新检测 triggers refreshRuntimes(machineId) and recovers live weekly 91%!
  await app.press("id:quota-recheck:Antigravity:dev_mbp_agy_test");
  await app.waitFor("id:quota-runtime:Antigravity >> text:/剩余 91%/");
  expect(app.shows("id:quota-recheck:Antigravity:dev_mbp_agy_test")).toBe(false);
});

test("same-name duplicate offline Mac mini can be safely retired and restored while keeping online count, quota offline status, and history consistent", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", {
    platform: "macos", width: 1200, height: 900, host: { params: { dupMini: "1" } },
  });
  // Before retiring: separate same-name hosts are disambiguated (never merged by name!), StatusBar shows 2/3, Usage Limits shows offline row.
  await app.waitFor("id:status-machines >> text:2/3 台");
  await app.press("id:nav-usage");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:quota-machine:dev_mini0000000000000000000mc63");
  expect(app.shows("text:demo-Mac-mini.local (mc63)")).toBe(true);

  // Open Settings -> Machines & Services -> select offline legacy Mac mini -> retire reversibly.
  await app.press("id:settings");
  await app.press("id:settings-nav:machines");
  await app.waitFor("id:settings-machine:dev_mini0000000000000000000mc63");
  await app.press("id:settings-machine:dev_mini0000000000000000000mc63");
  await app.waitFor("id:settings-machine-retire");
  await app.press("id:settings-machine-retire");
  await app.waitFor("id:settings-machine-retired-banner");
  await app.waitFor("id:settings-machine-restore");
  await app.press("id:chat-settings-close");

  // StatusBar online count (2/2) and Usage Limits offline row (gone!) now agree.
  await app.waitFor("id:status-machines >> text:2/2 台");
  expect(app.shows("id:quota-machine:dev_mini0000000000000000000mc63")).toBe(false);

  // StatusBar Codex shared quota popover uses canonical unadorned `demo-Mac-mini.local` (ZERO `(lvus)`!).
  await app.press("id:status-quota");
  await app.waitFor("id:quota-details");
  expect(app.shows("id:quota-details >> text:Fixture MacBook、demo-Mac-mini.local")).toBe(true);
  expect(app.shows("id:quota-details >> text:/demo-Mac-mini\\.local \\(lvus\\)/")).toBe(false);
  await app.press("id:status-quota");

  // Usage Cost preserves canonical unadorned active Mini AND disambiguated retired history!
  await app.press("id:usage-tab:cost");
  await app.waitFor("id:tile-total >> text:US$3.00");
  await app.press("id:usage-machine");
  await app.waitFor("id:usage-machine:dev_mini0000000000000000000lvus >> text:demo-Mac-mini.local");
  expect(app.shows("id:usage-machine:dev_mini0000000000000000000lvus >> text:/\\(lvus\\)/")).toBe(false);
  await app.waitFor("id:usage-machine:dev_mini0000000000000000000mc63 >> text:demo-Mac-mini.local (mc63)（已停用）");
  await app.press("id:usage-machine:dev_mini0000000000000000000mc63");
  await app.waitFor("id:tile-total >> text:US$1.00");

  // While retired, if presence becomes unknown it explicitly says 在线状态未知 (never 此离线设备!).
  await app.press("id:fixture-dup-presence-unknown");
  await app.press("id:settings");
  await app.press("id:settings-nav:machines");
  await app.waitFor("id:settings-inactive-machines");
  expect(app.shows("id:settings-inactive-machines >> text:状态未知 · 已停用")).toBe(true);
  await app.press("id:settings-machine:dev_mini0000000000000000000mc63");
  await app.waitFor("id:settings-machine-retired-banner >> text:已停用并隐藏（在线状态未知）");
  expect(app.shows("text:此离线设备已停用并隐藏")).toBe(false);

  // Restoring with presenceUnknown=true explicitly shows presence unknown in Usage Limits (never offline!).
  await app.waitFor("id:settings-machine-restore");
  await app.press("id:settings-machine-restore");
  await app.waitFor("id:settings-machine-retired-banner", { state: "gone" });
  expect(app.shows("id:settings-machine-retire")).toBe(false);
  await app.press("id:chat-settings-close");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:quota-machine:dev_mini0000000000000000000mc63 >> text:在线状态未知，当前额度不可用");
  expect(app.shows("id:quota-machine:dev_mini0000000000000000000mc63 >> text:机器离线，当前额度不可用")).toBe(false);
});
