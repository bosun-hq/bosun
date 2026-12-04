// What 播报 reads: Markdown stripped, cut on code points, no start for the person's own send (no UI).
//   nsh test ReplyAnnouncement.test.ts
import { expect, test } from "nsh/test";
import { announcesStart, replyAnnouncement } from "./src/announce";

test("Markdown syntax is not read out", () => {
  const md = "## 结果\n\n- **修复** 了 `sign.py` 的 [排序问题](https://example.test/x)\n- 见 ![图](a.png)\n\n> 引用\n\n```ts\nconst a = 1;\n```\n\n| 列 | 值 |\n|---|---|\n| a | b |";
  const spoken = replyAnnouncement(md);
  expect(spoken).toBe("结果 修复 了 sign.py 的 排序问题 见 图 引用 const a = 1; 列 值 a b");
  expect(spoken).not.toMatch(/[#*`>|\[\]()]/);
});

test("text that only looks like syntax is read as written", () => {
  expect(replyAnnouncement("a < b and c > d")).toBe("a < b and c > d");
  expect(replyAnnouncement("打开 snake_case_name.py 和 my_var_2")).toBe("打开 snake_case_name.py 和 my_var_2");
  expect(replyAnnouncement("2*3*4 = 24")).toBe("2*3*4 = 24");
  expect(replyAnnouncement("a * b, c_d")).toBe("a * b, c_d");
  // Real emphasis and real tags still go.
  expect(replyAnnouncement("*斜体* 和 _斜体_ 和 **粗体** 和 __粗体__ 和 ~~删除~~")).toBe("斜体 和 斜体 和 粗体 和 粗体 和 删除");
  expect(replyAnnouncement("<b>粗</b>和<div class=\"x\">块</div>")).toBe("粗和块");
});

test("the cut is on a code point, never inside a surrogate pair", () => {
  const spoken = replyAnnouncement("😀".repeat(10), 4);
  expect(spoken).toBe("😀😀😀😀…");
  expect(Array.from(replyAnnouncement("a".repeat(600))).length).toBe(501);
  expect(replyAnnouncement("短回复")).toBe("短回复");
});

test("a run that starts right after the person's own send is not announced", () => {
  const base = { working: true, wasWorking: false, now: 100_000 };
  expect(announcesStart({ ...base, sentAt: 99_000 })).toBe(false);
  expect(announcesStart({ ...base, sentAt: 0 })).toBe(true);
  expect(announcesStart({ ...base, sentAt: 0, wasWorking: true })).toBe(false);
  expect(announcesStart({ ...base, sentAt: 0, working: false })).toBe(false);
});
