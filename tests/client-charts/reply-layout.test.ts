// The layout rules of the blocks in a reply (Desktop-Charts), the pure parts: a stat tile's value stays on one line, two titled tables
// are paired so the reply can set them side by side, and the up / down colours are theme tokens.
import { expect, test } from "bun:test";
import { PAIR, pairMinWidth, rowValueSize, TILE, tileValueSize } from "../../apps/client/src/ui/charts/layout";
import { fenceTables, readTablePair } from "../../apps/client/src/ui/charts/markdown";
import { parseStats } from "../../apps/client/src/ui/charts/spec";
import { textWidth } from "../../apps/client/src/ui/charts/fish/geometry";
import { MARKET_STATS, MARKET_TABLES } from "../../apps/client/src/data/chartFixtures";

const LONG = "−1.88% / −3.88%";

test("a tile value takes the largest size at which it fits on one line", () => {
  // A wide tile holds the full size.
  expect(tileValueSize(LONG, 260)).toBe(TILE.maxSize);
  // The 760 column of the app gives about 180: smaller, but never wider than the room.
  const size = tileValueSize(LONG, 180);
  expect(size).toBeLessThan(TILE.maxSize);
  expect(size).toBeGreaterThanOrEqual(TILE.minSize);
  expect(textWidth(LONG, size) * TILE.semibold).toBeLessThanOrEqual(180 - 2 * (TILE.padX + TILE.border));
  // One step more would not have fitted.
  expect(textWidth(LONG, size + 1) * TILE.semibold).toBeGreaterThan(180 - 2 * (TILE.padX + TILE.border));
  // A short figure keeps the full size in the same tile.
  expect(tileValueSize("46 / 12 / 32", 180)).toBe(TILE.maxSize);
});

test("a value that fits nowhere takes the smallest size, an unmeasured tile the largest", () => {
  expect(tileValueSize("1,234,567,890,123 / 9,876,543,210", 150)).toBe(TILE.minSize);
  expect(tileValueSize(LONG, 0)).toBe(TILE.maxSize);
  expect(tileValueSize(LONG, Number.NaN)).toBe(TILE.maxSize);
});

test("the tiles of a row share one size: the smallest any of them needs; tiles not measured yet are left out", () => {
  const values = [LONG, "46 / 12 / 32", "10,439 亿", "−317.4 亿"];
  expect(rowValueSize(values, [180, 180, 180, 180])).toBe(tileValueSize(LONG, 180));
  expect(rowValueSize(values, [])).toBe(TILE.maxSize);
  expect(rowValueSize(values, [undefined as unknown as number, 180])).toBe(tileValueSize("46 / 12 / 32", 180));
  expect(rowValueSize(values, [400, 400, 400, 400])).toBe(TILE.maxSize);
});

test("a table of a pair is at least 320 wide, and never wider than the row it is in", () => {
  expect(pairMinWidth(760)).toBe(PAIR.minWidth);
  expect(pairMinWidth(0)).toBe(PAIR.minWidth);
  expect(pairMinWidth(280)).toBe(280);
  // Two of them (and the gap) fit the 760 column of the app at 1440.
  expect(PAIR.minWidth * 2 + PAIR.gap).toBeLessThanOrEqual(760);
});

test("wide glyphs count wider than digits", () => {
  expect(textWidth("%", 20)).toBeGreaterThan(textWidth("1", 20));
  expect(textWidth("ab", 12)).toBeCloseTo(13.92, 5);
});

test("the market reply's two titled tables become one pair; the tables inside keep their own text", () => {
  const out = fenceTables(MARKET_TABLES);
  expect(out.startsWith("```bosun-tables\n**涨幅前 5**\n| 行业")).toBe(true);
  expect(out.split("bosun-tables").length).toBe(2);
  expect(out).not.toContain("bosun-table\n");
  const body = out.split("\n").slice(1, -1).join("\n");
  const pair = readTablePair(body);
  expect(pair.map((p) => p.title)).toEqual(["涨幅前 5", "跌幅前 5"]);
  // The text of the first table is what it was as a block of its own (its id and sort state follow from it).
  expect(pair[0]!.table).toBe(MARKET_TABLES.split("\n").slice(2, 9).join("\n"));
  expect(pair[1]!.table).toBe(MARKET_TABLES.split("\n").slice(12, 19).join("\n"));
});

test("tables that are not a titled pair stay separate blocks", () => {
  const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
  // No title on the second.
  const one = fenceTables(`**甲**\n\n${table}\n\n${table}`);
  expect(one).not.toContain("bosun-tables");
  expect(one.split("```bosun-table\n").length).toBe(3);
  // Text between them.
  const between = fenceTables(`**甲**\n\n${table}\n\n中间一段\n\n**乙**\n\n${table}`);
  expect(between).not.toContain("bosun-tables");
  // A table alone, and a third table after a pair.
  expect(fenceTables(`**甲**\n\n${table}`)).not.toContain("bosun-tables");
  const three = fenceTables(`**甲**\n\n${table}\n\n**乙**\n\n${table}\n\n**丙**\n\n${table}`);
  expect(three.split("```bosun-tables").length).toBe(2);
  expect(three.split("```bosun-table\n").length).toBe(2);
  // A bold line that is not only a title is not one.
  expect(fenceTables(`**甲** 与 **乙**\n\n${table}\n\n**丙**\n\n${table}`)).not.toContain("bosun-tables");
});

test("a pair whose cells hold backticks is fenced beyond them", () => {
  const table = "| a | b |\n| --- | --- |\n| ```` | 2 |";
  const out = fenceTables(`**甲**\n\n${table}\n\n**乙**\n\n${table}`);
  expect(out.startsWith("`````bosun-tables")).toBe(true);
  expect(readTablePair(out.split("\n").slice(1, -1).join("\n")).length).toBe(2);
});

test("the market stat tiles read with the long figure on the first", () => {
  const r = parseStats(JSON.stringify(MARKET_STATS));
  expect(r.ok && r.value[0]!.value).toBe(LONG);
});

const TABLE = "| a | b |\n| --- | --- |\n| 1 | 2 |";
const PAIRED = `**甲**\n\n${TABLE}\n\n**乙**\n\n${TABLE}`;

test("two tables quoted inside a code block stay text, whatever the fence", () => {
  const inner = `**甲**\n\n\`\`\`bosun-table\n${TABLE}\n\`\`\`\n\n**乙**\n\n\`\`\`bosun-table\n${TABLE}\n\`\`\``;
  const md = `\`\`\`\`md\n${inner}\n\`\`\`\``;
  expect(fenceTables(md)).toBe(md);
  // Pipe tables inside code are not fenced either, and so are not paired.
  const code = `\`\`\`\`md\n${PAIRED}\n\`\`\`\``;
  expect(fenceTables(code)).toBe(code);
  // Outside of it, the same two do pair.
  expect(fenceTables(`${md}\n\n${PAIRED}`)).toContain("```bosun-tables");
  expect(fenceTables(`${md}\n\n${PAIRED}`).split("bosun-tables").length).toBe(2);
});

test("titled bosun-table fences the reply wrote itself pair too, with no pipe table to fence", () => {
  const own = `**甲**\n\n\`\`\`bosun-table\n${TABLE}\n\`\`\`\n\n**乙**\n\n\`\`\`bosun-table\n${TABLE}\n\`\`\``;
  const out = fenceTables(own);
  expect(out.startsWith("```bosun-tables\n**甲**")).toBe(true);
  expect(readTablePair(out.split("\n").slice(1, -1).join("\n")).map((p) => p.title)).toEqual(["甲", "乙"]);
});

test("a reply with Windows line ends pairs like one with LF", () => {
  const crlf = PAIRED.replaceAll("\n", "\r\n");
  expect(fenceTables(crlf)).toBe(fenceTables(PAIRED));
  expect(fenceTables(crlf)).toContain("```bosun-tables");
});

test("a pair that streams in: the first table alone, then the pair once the second has its header", () => {
  const first = fenceTables(`**甲**\n\n${TABLE}`);
  expect(first).toContain("```bosun-table\n");
  expect(first).not.toContain("bosun-tables");
  // The second title with no table yet: still the first alone.
  const titleOnly = fenceTables(`**甲**\n\n${TABLE}\n\n**乙**`);
  expect(titleOnly).not.toContain("bosun-tables");
  // The second table's header and delimiter have arrived: one pair, with the second still short.
  const partial = fenceTables(`**甲**\n\n${TABLE}\n\n**乙**\n\n| a | b |\n| --- | --- |`);
  expect(partial.startsWith("```bosun-tables\n**甲**")).toBe(true);
  expect(readTablePair(partial.split("\n").slice(1, -1).join("\n")).length).toBe(2);
  // Another row arrives: the same pair, longer.
  const more = fenceTables(`**甲**\n\n${TABLE}\n\n**乙**\n\n| a | b |\n| --- | --- |\n| 3 | 4 |`);
  expect(readTablePair(more.split("\n").slice(1, -1).join("\n"))[1]!.table).toContain("| 3 | 4 |");
});
