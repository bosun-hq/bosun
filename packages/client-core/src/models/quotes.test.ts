import { expect, test } from "bun:test";
import { addQuote, messageQuote, withQuotes } from "./quotes.ts";

test("a quoted message is labelled with its first line that says something", () => {
  expect(messageQuote({ id: "a", md: "\n## 计划\n正文" })).toEqual({ id: "msg:a", label: "计划", text: "\n## 计划\n正文" });
  expect(messageQuote({ id: "a", md: "长".repeat(40) }).label).toBe(`${"长".repeat(36)}…`);
  expect(messageQuote({ id: "a", md: "\n" }).label).toBe("引用消息");
});

test("quotes go before the message, and one can be sent alone", () => {
  const a = { id: "a", label: "a", text: "一\n二" };
  const b = { id: "b", label: "b", text: "三" };
  expect(withQuotes([], "好")).toBe("好");
  expect(withQuotes([a, b], "好")).toBe("> 一\n> 二\n>\n> 三\n\n好");
  expect(withQuotes([a], "")).toBe("> 一\n> 二");
  expect(addQuote([a], { ...a, label: "再来" })).toEqual([a]);
});
