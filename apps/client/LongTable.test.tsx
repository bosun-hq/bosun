// A table over 15 rows shows its first 10 and 显示全部 N 行 until opened (#578); a shorter one is whole.
// Headless: `nsh test LongTable.test.tsx` (testing/LongTableApp.tsx, fixtures only).
import { expect, open, test } from "nsh/test";
import { blockKey } from "./src/ui/charts/spec";
import { LONG_TABLE } from "./testing/LongTableApp";

const longId = `bosun-table:${blockKey("ltbl-a1", "bosun-table", LONG_TABLE)}`;
const start = async () => {
  const app = await open("./testing/LongTableApp.tsx", { platform: "macos", width: 900, height: 1200, clock: {} });
  await app.waitUntil(() => app.texts().some((t) => t === "item_1"));
  return app;
};
/** The row names of the long table (the short one comes after 短表：, and may be cut by the list's own windowing). */
const names = (app: Awaited<ReturnType<typeof start>>) => {
  const texts = app.texts();
  const end = texts.indexOf("短表：");
  return texts.slice(0, end < 0 ? undefined : end).filter((t) => /^item_\d+$/.test(t));
};

test("a long table shows 10 of 20 rows with the real count, and opens and closes", async () => {
  const app = await start();
  expect(names(app).length).toBe(10);
  expect(names(app).slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `item_${i + 1}`));
  expect(app.shows("label:显示全部 20 行")).toBe(true);
  // The 12-row table is under the limit: no control of its own.
  expect(app.count("label:显示全部 12 行")).toBe(0);
  await app.press(`id:${longId}:rows`);
  expect(names(app).length).toBe(20);
  expect(app.shows("label:收起")).toBe(true);
  expect(app.texts()).toContain("item_20");
  await app.press(`id:${longId}:rows`);
  expect(names(app).length).toBe(10);
});

test("sorting a collapsed table takes the first 10 of the sorted order; the choice survives a re-press of the sort", async () => {
  const app = await start();
  await app.press(`id:${longId}:head:1`);
  expect(app.texts()).toContain("次数 ↓");
  expect(names(app).slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `item_${20 - i}`));
  await app.press(`id:${longId}:rows`);
  await app.press(`id:${longId}:head:1`);
  expect(app.texts()).toContain("次数 ↑");
  expect(names(app).slice(0, 3)).toEqual(["item_1", "item_2", "item_3"]);
  expect(app.shows("label:收起")).toBe(true);
});
