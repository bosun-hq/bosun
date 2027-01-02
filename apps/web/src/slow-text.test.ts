import { expect, it } from "vitest";
import { stripMarkdown } from "@bosun/client-core";
import { closeOpenMarks } from "./markdown/writing.ts";
import { extractMath } from "./markdown/math.ts";
import { replyAnnouncement } from "./state/announce.ts";
import { replyImages } from "./timeline/work.ts";

// Text that a regular expression with nested or overlapping repeats reads over and over. Each took seconds to minutes.
const fill = (piece: string) => piece.repeat(Math.ceil(30_000 / piece.length));
const readers: [string, (text: string) => unknown, string[]][] = [
  ["stripMarkdown", stripMarkdown, ["[", "![", "```", "\n", "-", "| - "]],
  ["closeOpenMarks", closeOpenMarks, ["[", "![", "[a](", "`", "**"]],
  ["replyImages", replyImages, ["[", "](", "`", "``` ", "[a](b "]],
  ["replyAnnouncement", text => replyAnnouncement(text), ["\n", " \n", "-", "|", "\n-"]],
  ["extractMath", text => extractMath(text), ["\\``", "```\\", "$ "]],
];

it.each(readers)("%s takes no time over repeated marks", (_, read, pieces) => {
  for (const piece of pieces) {
    const text = fill(piece);
    const started = performance.now();
    read(text);
    read(`${text}x`);
    expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(1_500);
  }
});

it("leaves out images in code as before", () => {
  expect(replyImages("``[a](a.png)`` 和 ![图](out/b.png)")).toEqual([{ href: "out/b.png", label: "图" }]);
  expect(replyImages("```` ` ![图](b.png)")).toEqual([{ href: "b.png", label: "图" }]);
  expect(replyImages("[a](\\[[_-](\n\t![c](out/d.png)``")).toEqual([{ href: "![c](out/d.png", label: "[_-" }]);
});

it("reads a table without its rule", () => {
  expect(replyAnnouncement("| 名 | 值 |\n| --- | :--: |\n| a | 1 |\n\n\n- 好")).toBe("名 值 a 1 好");
});
