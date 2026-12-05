import { expect, open, test } from "nsh/test";

test("stream completion preserves reply height and Markdown typography", async () => {
  const app = await open("./probe/ThreadPresentationProbe.tsx", { platform: "macos", width: 1000, height: 800 });
  await app.waitFor("id:streaming");
  await app.waitUntil(() => Number(app.storage()["presentation:height"]) > 0);
  const initial = Number(app.storage()["presentation:height"]);
  await app.press("id:append-reply");
  await app.waitFor("text:测试 12 passed。");
  await app.waitUntil(() => Number(app.storage()["presentation:height"]) > initial);
  const height = Number(app.storage()["presentation:height"]);
  const bold = app.spanStyle("id:assistant:presentation-reply >> text:原始请求体");
  expect(bold.fontWeight).toBe(600);
  expect(bold.fontSize).toBe(14);
  await app.press("id:finish-reply");
  await app.waitFor("id:streaming", { state: "gone" });
  await app.wait(100);
  expect(Number(app.storage()["presentation:height"])).toBe(height);
  expect(app.spanStyle("id:assistant:presentation-reply >> text:原始请求体")).toEqual(bold);
  expect(app.texts().join("\n")).not.toContain("正在生成…");
});

test("Desktop-Thread board state keeps work records collapsed and both task states visible", async () => {
  const app = await open("./probe/ThreadBoardProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:subtask:board-done");
  await app.scroll("id:timeline", -2000);
  await app.waitFor("id:worklog:pay-w1");
  expect(app.shows("text:380 KB · 4,812 行")).toBe(false);
  await app.press("id:worklog:pay-w1");
  await app.waitFor("text:380 KB · 4,812 行");
  await app.press("id:worklog:pay-w1");
  await app.waitFor("text:380 KB · 4,812 行", { state: "gone" });
  await app.scroll("id:timeline", 2000);
});

test("tool rows open failed output by default and disclose successful output on press", async () => {
  const app = await open("./probe/ThreadPresentationProbe.tsx", { platform: "macos", width: 1000, height: 800 });
  await app.waitFor("id:call-output:presentation-tools:failed");
  expect(app.shows("id:call-output:presentation-tools:read")).toBe(false);
  await app.press("id:call:presentation-tools:read");
  await app.waitFor("text:已读取签名校验与回调测试。");
  await app.press("id:call:presentation-tools:failed");
  expect(app.shows("id:call-output:presentation-tools:failed")).toBe(false);
});
