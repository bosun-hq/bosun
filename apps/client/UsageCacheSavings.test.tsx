import { expect, open, test } from "nsh/test";

test("the cost view shows savings for priced cache reads and respects the account filter", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  await app.waitFor("id:tile-cache-saved >> text:<US$0.01");
  await app.press("id:usage-account");
  await app.press("id:usage-account:use_bbbbbbbbbbbbbbbbbbbbbbbbbb");
  await app.waitFor("id:tile-cache-saved >> text:暂无数据");
  expect(app.shows("id:tile-cache-saved >> text:<US$0.01")).toBe(false);
});

test("the fast-mode tile and runtime row show the observed premium; an account without one says 暂无数据", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  await app.waitFor("id:tile-fast-extra >> text:US$0.50");
  expect(app.shows("id:tile-fast-extra >> text:暂无数据")).toBe(false);
  expect(app.shows("id:speed-other >> text:US$5.00")).toBe(true);
  expect(app.shows("id:tile-fast-extra >> text:不适用")).toBe(false);
  expect(app.shows("id:by-runtime:Codex >> text:/快速模式额外 US\\$0\\.50/")).toBe(true);
  // Account B reported no premium: nothing is invented, neither a zero in the tile nor an extra in the row.
  await app.press("id:usage-account");
  await app.press("id:usage-account:use_bbbbbbbbbbbbbbbbbbbbbbbbbb");
  await app.waitFor("id:tile-fast-extra >> text:暂无数据");
  expect(app.shows("id:tile-fast-extra >> text:/US\\$/")).toBe(false);
  expect(app.shows("id:speed-other")).toBe(false);
  expect(app.shows("id:by-runtime:Codex >> text:快速模式额外")).toBe(false);
});

test("a measured premium of zero is a figure, not missing data", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-fast-zero");
  await app.waitFor("id:tile-fast-extra >> text:US$0.00");
  expect(app.shows("id:tile-fast-extra >> text:暂无数据")).toBe(false);
  expect(app.shows("id:by-runtime:Codex >> text:/快速模式额外 US\\$0\\.00/")).toBe(true);
});

test("按 token 类型 is built from the model buckets: no data before the sync, the priced breakdown after, then the token shares", async () => {
  const app = await open("./testing/LiveUsageApp.tsx", { platform: "macos", width: 1440, height: 980 });
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  await app.press("id:fixture-usage-history");
  await app.waitFor("id:token-type:input");
  // gpt-6.2-sol: 100 in (40 cached), 25 out; gpt-5.5 has no price: 200 in (15 cached), 75 out.
  expect(app.shows("id:token-type:cacheRead >> text:缓存读取")).toBe(true);
  expect(app.shows("id:token-type:cacheRead >> text:55 token")).toBe(true);
  expect(app.shows("id:token-type:output >> text:输出")).toBe(true);
  expect(app.shows("id:token-type:output >> text:100 token")).toBe(true);
  expect(app.shows("id:token-type:input >> text:未缓存的输入")).toBe(true);
  expect(app.shows("id:token-type:input >> text:245 token")).toBe(true);
  expect(app.shows("id:token-type:input >> text:/部分/")).toBe(true);
  expect(app.shows("id:token-type:cacheWrite")).toBe(false);
  // The model buckets cover all of this usage, so the card does not say it counts only part of it.
  expect(app.shows("id:by-token-type >> text:/仅含/")).toBe(false);
  // The legend shows an exact tooltip: the type, its cost and its tokens.
  await app.hover("id:token-type:input");
  await app.waitFor("id:token-type-tooltip");
  expect(app.shows("id:token-type-tooltip >> text:/245 token/")).toBe(true);
  // The tiles: 55 of the 300 input tokens came from the cache; the saving is under 1% of the uncached price.
  expect(app.shows("id:tile-tokens >> text:18% 来自缓存")).toBe(true);
  expect(app.shows("id:tile-cache-saved >> text:相当于不用缓存时的 <1%")).toBe(true);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  expect(app.shows("id:by-token-type >> text:按类型统计的 token")).toBe(true);
  expect(app.shows("id:token-type:input >> text:245")).toBe(true);
  expect(app.shows("id:by-token-type >> text:/US\\$/")).toBe(false);
});
