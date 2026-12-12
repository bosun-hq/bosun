// The usage page's 费用 / token switch changes what is shown (#302): the token view has no money anywhere (headline,
// per-runtime lines, hourly chart, tooltip, 明细 by 模型 / 机器 / 天 or 小时), the cost view still does. The words come from
// `data/usageView.ts` (root test tests/client-usage/usage-view.test.ts); this proves the page renders only those.
//   nsh test UsageViews.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const board = () => open("./testing/UsageBoardApp.tsx", { platform: "macos", width: 1440, height: 980, clock: {} });

// Everything money in the page's content (the view switch in the top bar is called 费用 and is not content).
const MONEY = "/US\\$|\\$|未定价|费用|缓存节省|估算/";
const noMoney = (app: App, view: string) => expect(app.shows(`id:${view} >> text:${MONEY}`)).toBe(false);

test("token view: tokens are the headline and no money is drawn, on every tab", async () => {
  const app = await board();
  await app.waitFor("id:usage-cost");
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  expect(app.shows("id:tile-total")).toBe(false);
  expect(app.shows("id:tile-cache-saved")).toBe(false);
  expect(app.shows("id:tile-fast-extra")).toBe(false);
  expect(app.shows("id:tile-tokens >> text:处理的 token")).toBe(true);
  expect(app.shows("id:usage-chart-card >> text:每天 token")).toBe(true);
  expect(app.shows("id:by-runtime:Claude Code >> text:/^[0-9.]+%$/")).toBe(true);
  expect(app.shows("id:by-token-type >> text:按类型统计的 token")).toBe(true);
  expect(app.shows("id:by-speed")).toBe(false);
  expect(app.shows("id:usage-detail >> text:token")).toBe(true);
  expect(app.shows("id:usage-detail >> text:占比")).toBe(true);
  noMoney(app, "usage-tokens");
  // The tooltip of a column says tokens only.
  await app.hover("id:usage-col:24");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:Claude Code")).toBe(true);
  expect(app.shows("id:usage-tooltip >> text:/US\\$|\\$/")).toBe(false);
  // 明细 by 机器 and by 天: still no money.
  await app.press("id:usage-detail:machine");
  await app.waitFor("id:usage-detail:row:mac-mini");
  noMoney(app, "usage-tokens");
  await app.press("id:usage-detail:day");
  await app.waitFor("id:usage-detail:row:2026-11-25");
  noMoney(app, "usage-tokens");
  // 24 小时: hourly tokens, 小时 grouping.
  await app.press("id:usage-range:24h");
  await app.waitFor("id:usage-col:23");
  expect(app.shows("id:usage-chart-card >> text:每小时 token")).toBe(true);
  expect(app.shows("id:usage-detail:day >> text:小时")).toBe(true);
  noMoney(app, "usage-tokens");
}, 60_000);

test("cost view: money is the headline and the cost columns are there", async () => {
  const app = await board();
  await app.waitFor("id:usage-cost");
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-tokens");
  await app.press("id:usage-tab:cost");
  await app.waitFor("id:tile-total");
  expect(app.shows("id:tile-total >> text:/^US\\$/")).toBe(true);
  expect(app.shows("id:usage-chart-card >> text:每天费用")).toBe(true);
  expect(app.shows("id:by-runtime:Claude Code >> text:/^[0-9.]+%$/")).toBe(true);
  expect(app.shows("id:by-runtime:Claude Code >> text:/^US\\$/")).toBe(true);
  expect(app.shows("id:by-token-type")).toBe(true);
  expect(app.shows("id:usage-detail >> text:费用")).toBe(true);
  expect(app.shows("id:usage-detail >> text:占比")).toBe(true);
  await app.hover("id:usage-col:24");
  await app.waitFor("id:usage-tooltip");
  expect(app.shows("id:usage-tooltip >> text:/US\\$/")).toBe(true);
}, 60_000);
