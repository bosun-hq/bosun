// Inline Markdown in the cells of a reply's table (#578): code spans keep their content verbatim and
// look like the paragraphs' code, `_` inside a word is not emphasis, emphasis and strikethrough
// style their runs, an escaped pipe is a pipe, a link shows its label. Headless:
// `nsh test TableInline.test.tsx` (the cell text below is the real answer that lost its underscores).
import { expect, open, test } from "nsh/test";
import theme from "./theme.json";

const start = async () => {
  const app = await open("./testing/TableInlineApp.tsx", { platform: "macos", width: 900, height: 900, clock: {} });
  await app.waitFor("id:assistant:tbl-a1");
  await app.waitUntil(() => app.texts().some((t) => t.includes("平均")));
  return app;
};

test("code in a cell keeps its underscores and shows as a code chip", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  expect(text).toContain("xs.select_nth_unstable(mid)");
  expect(text).not.toContain("selectnthunstable");
  const chip = app.spanStyle(`text:xs.select_nth_unstable(mid)`);
  expect(chip.backgroundColor).toBe(theme.cssVars.light.fill);
  expect(chip.fontSize).toBe(12);
  // The text around it is the cell's own style, with no chip.
  const plain = app.spanStyle(`text:平均`);
  expect(plain.backgroundColor ?? null).toBeNull();
  expect(plain.fontSize).toBe(13);
  await app.setColorScheme("dark");
  expect(app.spanStyle(`text:xs.select_nth_unstable(mid)`).backgroundColor).toBe(theme.cssVars.dark.fill);
});

test("emphasis, strong and strikethrough style their runs; markers do not show", async () => {
  const app = await start();
  expect(app.spanStyle(`text:O(n)`).fontWeight).toBeGreaterThan(400);
  expect(app.spanStyle(`text:先分区`).italic).toBe(true);
  expect(app.spanStyle(`text:排序后取`).lineThrough).toBe(true);
  const text = app.texts().join("\n");
  for (const marker of ["**O(n)**", "~~排序后取~~", "*先分区*"]) expect(text).not.toContain(marker);
});

test("an escaped pipe is a pipe, a link shows its label, a code span may hold backticks, words with underscores stay", async () => {
  const app = await start();
  const text = app.texts().join("\n");
  expect(text).toContain("a | b");
  expect(text).toContain("x|y");
  expect(text).toContain("文档");
  expect(text).not.toContain("https://example.com/docs");
  expect(text).toContain("a `b` c");
  expect(text).toContain("snake_case_name");
});

test("sorting by a column moves each cell's styling with its row", async () => {
  const app = await start();
  const order = () => app.texts().filter((t) => /^(3|12|7|1|2)$/.test(t));
  expect(order()).toEqual(["3", "12", "7", "1", "2"]);
  await app.press("label:次数，按此列排序");
  expect(order()).toEqual(["12", "7", "3", "2", "1"]);
  // The row of 3 (its code chip) is now third and its cell is still a chip.
  expect(app.spanStyle("text:xs.select_nth_unstable(mid)").backgroundColor).toBe(theme.cssVars.light.fill);
});
