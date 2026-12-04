import { expect, open, test } from "nsh/test";

test("the live entry reports missing configuration without showing demo history", async () => {
  const app = await open("./LiveApp.tsx", { platform: "macos" });
  await app.waitFor("id:live-source-unavailable");
  expect(app.shows("id:timeline")).toBe(false);
});

test("machine settings show the runtime report and keep missing values unknown", async () => {
  const app = await open("./testing/MachineInventoryApp.tsx", { platform: "macos" });
  await app.waitFor("text:Fixture Mini");
  expect(app.shows("text:0.134.0 · 已登录 · 1 个账号")).toBe(true);
  expect(app.shows("text:健康检查通过")).toBe(true);
  expect(app.shows("text:健康状态未知")).toBe(true);
  expect(app.shows("text:会话日志上传 · 已关闭")).toBe(true);
  expect(app.shows("text:遥测 · 已关闭")).toBe(true);
  expect(app.shows("text:会话日志上传 · 未知")).toBe(true);
  expect(app.shows("text:遥测 · 未知")).toBe(true);
  expect(app.shows("text:5 小时额度 · 剩余 75%")).toBe(true);
  expect(app.shows("text:版本未知 · 登录状态未知 · 账号数未知")).toBe(true);
  expect(app.shows("text:暂未获取到额度数据")).toBe(true);
  expect(app.shows("text:尚未收到运行时清单")).toBe(true);
  expect(app.shows("text:在线状态未知")).toBe(true);
});
