// A long table that streams in front of the reader (#578): it is never collapsed for the reader (no drop from 16 rows to 10 at the
// 16th, none at the end), what the person did to it (收起, a sort) is kept under the message and the table's place in it, so
// it survives every later chunk, and the durable record that replaces the stream changes nothing. Headless: `nsh test LongTableStream.test.tsx`
// (probe/LongTableStreamProbe.tsx).
import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;
const names = (app: App) => app.texts().filter((t) => /^item_\d+$/.test(t));
const start = async () => {
  const app = await open("./probe/LongTableStreamProbe.tsx", { platform: "macos", width: 1000, height: 1400, clock: {} });
  await app.waitUntil(() => app.enabled("id:chunk"));
  return app;
};

test("a table that streams past 15 rows stays whole, offers 收起, and the choice survives the next chunks and the record", async () => {
  const app = await start();
  // head + 3 rows per chunk: 5 chunks is 12 rows, 7 chunks is 18.
  for (let i = 0; i < 6; i++) await app.press("id:chunk");
  expect(names(app).length).toBe(15);
  expect(app.shows("label:收起")).toBe(false);
  await app.press("id:chunk");
  await app.waitFor("label:收起");
  expect(names(app).length).toBe(18);
  expect(names(app)[17]).toBe("item_18");
  // A person closes it: it shows 10, and the next chunks neither reopen it nor reset it.
  await app.press("label:收起");
  expect(names(app).length).toBe(10);
  await app.press("id:chunk");
  expect(names(app).length).toBe(10);
  expect(app.shows("label:显示全部 20 行")).toBe(true);
  await app.press("label:显示全部 20 行");
  expect(names(app).length).toBe(20);
  // The record replaces the stream: nothing moves.
  await app.press("id:finish");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(names(app).length).toBe(20);
  expect(app.shows("label:收起")).toBe(true);
});

test("a sort pressed while the table streams survives the next chunk", async () => {
  const app = await start();
  for (let i = 0; i < 4; i++) await app.press("id:chunk");
  await app.press("label:次数，按此列排序");
  expect(app.texts()).toContain("次数 ↓");
  await app.press("id:chunk");
  expect(app.texts()).toContain("次数 ↓");
  expect(names(app)[0]).toBe("item_12");
});
