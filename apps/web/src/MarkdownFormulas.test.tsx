import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MarkdownBody } from "./components/MarkdownBody.tsx";
import { extractMath, restoreMath } from "./markdown/math.ts";

const found = (markdown: string, streaming = false) =>
  extractMath(markdown, streaming).formulas.map(f => [f.display ? "block" : "inline", f.tex]);

describe("formulas in messages", () => {
  it("reads every way an agent writes one", () => {
    expect(found(String.raw`a \(x^2\) b $y_1$ c`)).toEqual([["inline", "x^2"], ["inline", "y_1"]]);
    expect(found("\\[\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n\\]")).toEqual([
      ["block", "\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}"],
    ]);
    expect(found("前\n$$\\sum_i i$$\n后")).toEqual([["block", "\\sum_i i"]]);
    expect(found("\\begin{cases} 1 & x \\\\ 0 & y \\end{cases}")).toEqual([["block", "\\begin{cases} 1 & x \\\\ 0 & y \\end{cases}"]]);
    expect(found("> $$\n> a + b\n> $$")).toEqual([["block", "a + b"]]);
  });

  it("leaves money, shell variables, code, links and escaped brackets alone", () => {
    for (const text of [
      "从 $5 涨到 $10", "costs $5 or $10.", "$1,200 和 300$", "花了 $20，剩 $30", "echo $HOME/$PATH", "$A 和 $B", "a \\$x\\$ b",
      "`$x$` 和 ``\\(y\\)``", "```sh\necho $x_1$\n```", "- 列表\n  ```\n  $$a$$\n  ```", "[文档](https://a.b/$x$/c)", "https://a.b/$x_1$",
      "\\[注\\]", "\\[文字\\](https://a.b)",
    ]) expect(found(text), text).toEqual([]);
  });

  it("gives back what was written", () => {
    const text = "a \\(x\\) $y$ `$z$` $$w^2$$";
    const math = extractMath(text);
    expect(math.formulas).toHaveLength(3);
    expect(restoreMath(math.text, math.formulas)).toBe(text);
  });

  it("takes a formula that a reply is still writing, and only at its end", () => {
    expect(found("推导：\n\n\\[\n\\frac{a", true)).toEqual([["block", "\\frac{a"]]);
    expect(found("推导：\n\n\\[\n\\frac{a")).toEqual([]);
    expect(found("$$x\n\n别的", true)).toEqual([]);
  });

  it("draws them, a block of its own for a display formula, also between lines of one paragraph", () => {
    const { container } = render(<MarkdownBody markdown={"前\n\\[ a^2 \\]\n后 $b$\n\n| 甲 | 乙 |\n|---|---|\n| $|c|$ | 1 |"} />);
    const body = container.querySelector(".md-body")!;
    expect([...body.children].map(el => el.className || el.tagName)).toEqual(["P", "md-math md-math--block", "P", "md-table"]);
    expect(container.querySelectorAll(".katex")).toHaveLength(4 - 1);
    expect(container.querySelector("td .katex")).not.toBeNull();
    expect(body.textContent).not.toMatch(/[\uE000\uE001]/);
  });

  it("shows the source of a formula that cannot be read", () => {
    const { container } = render(<MarkdownBody markdown={"坏的 $\\frac{1$ 公式"} />);
    expect(container.textContent).toBe("坏的 $\\frac{1$ 公式");
  });
});
