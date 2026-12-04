// Permission modes rank explicitly; the order a request lists them in means nothing.
//   nsh test Modes.test.ts
import { expect, test } from "nsh/test";
import { byRank, defaultMode, effectiveMode } from "./src/data/modes";

test("reordered modes cannot widen past the cap", () => {
  const offered = ["只读", "自动", "需审批"];
  expect(effectiveMode("自动", offered, { writerCap: "需审批" })).toBe("需审批");
  expect(effectiveMode("只读", offered, { writerCap: "需审批" })).toBe("只读");
  expect(effectiveMode("自动", offered, { writerCap: "自动" })).toBe("自动");
});

test("a mode that was not offered, or is unknown, is rejected", () => {
  expect(effectiveMode("自动", ["只读", "需审批"], { writerCap: "自动" })).toBeNull();
  expect(effectiveMode("full_access", ["只读", "需审批", "full_access"], { writerCap: "自动" })).toBeNull();
});

test("missing or unknown limits fail closed", () => {
  const offered = ["只读", "需审批", "自动"];
  expect(effectiveMode("自动", offered, { writerCap: undefined })).toBe("只读");
  expect(effectiveMode("自动", offered, { writerCap: "whatever" })).toBe("只读");
  // A child thread without its inherited ceiling, and one whose ceiling is stricter than the cap.
  expect(effectiveMode("自动", offered, { writerCap: "自动", child: { ceiling: undefined } })).toBe("只读");
  expect(effectiveMode("自动", offered, { writerCap: "自动", child: { ceiling: "需审批" } })).toBe("需审批");
});

test("the card ranks modes and starts in an offered one", () => {
  expect(byRank(["自动", "只读", "需审批", "bogus"])).toEqual(["只读", "需审批", "自动"]);
  expect(defaultMode(["只读", "自动"], "需审批")).toBe("只读");
  expect(defaultMode(["只读", "需审批"], "需审批")).toBe("需审批");
  expect(defaultMode([], "需审批")).toBeNull();
});
