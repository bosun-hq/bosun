import { expect, open, test } from "nsh/test";

test("interleaved source deltas remain visible in both assistant rows before and after completion", async () => {
  const app = await open("./probe/InterleavedStreamProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitUntil(() => app.enabled("id:start-interleaved"));
  await app.press("id:start-interleaved");
  await app.waitFor("id:assistant:interleave-a >> text:对比签名。");
  await app.waitFor("id:assistant:interleave-b >> text:空请求体");
  expect(app.shows("id:row:interleave-a >> id:streaming")).toBe(true);
  expect(app.shows("id:row:interleave-b >> id:streaming")).toBe(true);

  await app.press("id:finish-a");
  await app.waitFor("id:assistant:interleave-b >> text:测试 12 passed。");
  expect(app.shows("id:assistant:interleave-a >> text:对比签名。")).toBe(true);
  expect(app.shows("id:row:interleave-a >> id:streaming")).toBe(false);
  expect(app.shows("id:row:interleave-b >> id:streaming")).toBe(true);

  await app.press("id:finish-b");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(app.shows("id:assistant:interleave-a >> text:对比签名。")).toBe(true);
  expect(app.shows("id:assistant:interleave-b >> text:空请求体")).toBe(true);
  expect(app.shows("id:assistant:interleave-b >> text:测试 12 passed。")).toBe(true);
});
