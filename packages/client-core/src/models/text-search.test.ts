import { expect, test } from "bun:test";
import { stripMarkdown } from "./text-search.ts";

test("a line of plain text keeps no marks of headings, task lists and tables", () => {
  const md = "# 标题\n### 小节\n- [x] 做完\n- [ ] 没做\n\n| 名称 | 数量 |\n|---|---|\n| 甲 | 1 |\n\n**好**，a | b";
  expect(stripMarkdown(md)).toBe("标题 小节 做完 没做 名称 · 数量 甲 · 1 好，a | b");
});
