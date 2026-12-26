import { describe, expect, it } from "vitest";
import { closeOpenMarks } from "./writing.ts";
import { extractMath } from "./math.ts";
import { unfinishedTex } from "./formula.tsx";

describe("the end of a reply that is still being written", () => {
  it.each([
    ["这是 **重", "这是 **重**"],
    ["这是 **重点*", "这是 **重点**"],
    ["这是 **重点**", "这是 **重点**"],
    ["这是 **", "这是"],
    ["用 `bun te", "用 `bun te`"],
    ["用 `a ** b` 和 **c", "用 `a ** b` 和 **c**"],
    ["**看 `x", "**看 `x`**"],
    ["一 *斜", "一 *斜*"],
    ["2 * 3 = 6", "2 * 3 = 6"],
    ["* 一项", "* 一项"],
    ["~~旧", "~~旧~~"],
    ["见 [文档](https://exa", "见 文档"],
    ["见 [文", "见 文"],
    ["见 [文档](https://example.com)", "见 [文档](https://example.com)"],
    ["标题\n-", "标题\n"],
    ["- [", ""],
    ["- 一项", "- 一项"],
    ["说明\n\n| 名称 | 数", "说明\n"],
    ["说明\n\n| 名称 | 数量 |\n|---", "说明\n"],
    ["| 名称 | 数量 |\n|---|---|", "| 名称 | 数量 |\n|---|---|"],
    ["| a | b |\n|---|---|\n| **x", "| a | b |\n|---|---|\n| **x**"],
    ["```ts\nconst a = **", "```ts\nconst a = **"],
  ])("%j", (written, shown) => expect(closeOpenMarks(written)).toBe(shown));

  it("never leaves an odd number of bold marks, wherever the text stops", () => {
    const text = "先看 **一** 和 `**` 再看 **二**，然后 [**三**](https://example.com) 完";
    for (let end = 0; end <= text.length; end++) {
      const shown = closeOpenMarks(text.slice(0, end)).replace(/`[^`]*`/g, "");
      expect((shown.split("**").length - 1) % 2, text.slice(0, end)).toBe(0);
    }
  });

  it("reads a formula from its first mark on", () => {
    expect(extractMath("面积 $\\pi r", true).formulas).toMatchObject([{ tex: "\\pi r", open: true }]);
    expect(extractMath("一共 $5", true).formulas).toEqual([]);
    expect(extractMath("公式 \\", true).text).toBe("公式 ");
    expect(extractMath("公式 \\(", true).text).not.toContain("\\(");
  });

  it("offers the part of a formula that can be drawn", () => {
    expect(unfinishedTex("\\frac{a}{b")).toContain("\\frac{a}{b}");
    expect(unfinishedTex("x^")).toContain("x");
    expect(unfinishedTex("a + \\sq")).toContain("a + ");
  });
});
