import { expect, it } from "vitest";
import { insertText } from "./insertText.ts";

it("puts speech at the cursor, with a space only between words that need one", () => {
  expect(insertText("", 0, "继续")).toEqual({ text: "继续", cursor: 2 });
  expect(insertText("先看测试，然后合并", 5, "再检查一遍，")).toEqual({ text: "先看测试，再检查一遍，然后合并", cursor: 11 });
  expect(insertText("Look at this", 12, "and fix it").text).toBe("Look at this and fix it");
  expect(insertText("Look  this", 5, "at").text).toBe("Look at this");
  expect(insertText("Look, then stop", 4, "again").text).toBe("Look again, then stop");
  expect(insertText("检查", 2, "composer").text).toBe("检查composer");
  expect(insertText("(", 1, "maybe").text).toBe("(maybe");
});
