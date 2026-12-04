// 聊天中的工具调用: which rows each mode keeps (no UI).
//   nsh test ToolDisplay.test.ts
import { expect, test } from "nsh/test";
import { readChatSettings } from "./src/data/chatSettings";
import { filterToolRows } from "./src/data/toolDisplay";
import type { TimelineItem, ToolCall } from "./src/data/types";

const call = (id: string, status: ToolCall["status"]): ToolCall => ({ id, status, summary: id, duration: "1 秒" });
const rows: TimelineItem[] = [
  { kind: "user", id: "u", md: "go", meta: undefined } as TimelineItem,
  { kind: "tools", id: "t-ok", calls: [call("a", "ok")] },
  { kind: "tools", id: "t-failed", calls: [call("b", "ok"), call("c", "failed")] },
  { kind: "tools", id: "t-running", calls: [call("d", "running")] },
  { kind: "worklog", id: "w-ok", toolCall: true, summary: "x", steps: [], calls: [call("e", "ok")] },
  { kind: "worklog", id: "w-failed", toolCall: true, summary: "x", steps: [], call: call("f", "failed") },
  { kind: "worklog", id: "w-thought", summary: "x", steps: [] },
  { kind: "assistant", id: "a", md: "done", streaming: false },
];
const ids = (list: TimelineItem[]) => list.map(item => item.id);

test("全部显示 keeps every row", () => {
  expect(ids(filterToolRows(rows, "all"))).toEqual(ids(rows));
});

test("隐藏成功的调用 keeps failed and running calls and everything that is not a call", () => {
  expect(ids(filterToolRows(rows, "failures"))).toEqual(["u", "t-failed", "t-running", "w-failed", "w-thought", "a"]);
});

test("专注模式 drops every call row, and a revealed row stays", () => {
  expect(ids(filterToolRows(rows, "focus"))).toEqual(["u", "w-thought", "a"]);
  expect(ids(filterToolRows(rows, "focus", item => item.id === "t-ok"))).toEqual(["u", "t-ok", "w-thought", "a"]);
});

test("a saved 'hide tool calls' from an earlier build reads as 专注模式", () => {
  expect(readChatSettings(null, { showToolCalls: false }).account.toolDisplay).toBe("focus");
  expect(readChatSettings(null, { showToolCalls: true }).account.toolDisplay).toBe("all");
  expect(readChatSettings(null, { toolDisplay: "failures", showToolCalls: false }).account.toolDisplay).toBe("failures");
  expect(readChatSettings(null, { toolDisplay: "nonsense" }).account.toolDisplay).toBe("all");
});
