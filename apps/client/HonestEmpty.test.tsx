import { expect, open, test } from "nsh/test";

// A real source (the cached projection) that reports no usage, quota, limits or servers: every screen
// that would show such figures says nothing or says so plainly, and invents nothing (#302).
const start = async (width = 1200) => {
  const app = await open("./testing/HonestEmptyApp.tsx", { platform: "macos", width, height: 820, clock: {} });
  await app.waitFor("id:statusbar");
  return app;
};

const everything = (app: Awaited<ReturnType<typeof start>>) => app.texts().join(" ");

test("the status bar shows no quota without a reported account", async () => {
  const app = await start();
  expect(app.shows("id:status-quota")).toBe(false);
  expect(app.shows("id:quota-details")).toBe(false);
  expect(app.shows("id:status-running")).toBe(true);
  expect(everything(app)).not.toContain("演示");
});

test("the usage page says 暂无数据 on cost and token and invents no figures", async () => {
  const app = await start();
  await app.press("id:nav-usage");
  await app.waitFor("id:usage-history-unavailable");
  expect(app.shows("text:暂无数据")).toBe(true);
  expect(app.shows("id:tile-total")).toBe(false);
  expect(app.shows("id:usage-chart")).toBe(false);
  await app.press("id:usage-tab:tokens");
  await app.waitFor("id:usage-history-unavailable");
  expect(app.shows("id:usage-chart")).toBe(false);
  await app.press("id:usage-range:24h");
  expect(app.shows("text:暂无数据")).toBe(true);
  expect(app.shows("id:tile-total")).toBe(false);
  expect(everything(app)).not.toContain("演示数据");
});

test("the limits tab lists no account and no remaining share", async () => {
  const app = await start();
  await app.press("id:nav-usage");
  await app.press("id:usage-tab:limits");
  await app.waitFor("id:usage-limits");
  expect(app.shows("text:未连接，当前额度不可用")).toBe(true);
  expect(app.shows("text:/剩余/")).toBe(false);
  expect(app.shows("id:quota-machine:machine")).toBe(false);
  expect(app.shows("id:usage-account")).toBe(false);
  expect(everything(app)).not.toContain("演示数据");
});

test("the details card has no servers section without discovered servers", async () => {
  const app = await start();
  await app.press("id:toggle-details");
  await app.waitFor("id:details");
  expect(app.shows("id:details-servers")).toBe(false);
  expect(app.shows("id:reveal-folder")).toBe(false);
  expect(everything(app)).not.toContain("演示");
});
