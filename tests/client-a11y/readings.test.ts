import { expect, test } from "bun:test";
import { asGroup, rawLines } from "../../apps/client/src/ui/a11y";
import { readAs } from "../../apps/client/src/ui/mobile/usageCostModel";

test("a row reads as one sentence: its parts in order, the empty ones left out", () => {
  expect(readAs("Claude Code", "US$12.30", "3 次会话")).toBe("Claude Code，US$12.30，3 次会话");
  expect(readAs("总费用", "US$12.30", "")).toBe("总费用，US$12.30");
  expect(readAs("暂无数据", " ", "")).toBe("暂无数据");
});

test("raw parameters are read a line at a time, as JSON.stringify writes them", () => {
  const raw = JSON.stringify({ server: "berth", input: { service: "relay" } }, null, 2);
  expect(rawLines(raw)).toEqual(['{', '  "server": "berth",', '  "input": {', '    "service": "relay"', '  }', '}']);
  expect(rawLines(raw).join("\n")).toBe(raw);
  expect(rawLines('{"tool":"deploy"}')).toEqual(['{"tool":"deploy"}']);
  expect(rawLines("a\r\nb")).toEqual(["a", "b"]);
});

test("the group a labelled container spreads is a group that is not one element", () => {
  expect(asGroup).toEqual({ role: "group" });
});
