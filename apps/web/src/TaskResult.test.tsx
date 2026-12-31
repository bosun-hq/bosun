import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { SubtaskItem, UserItem } from "@bosun/client-core";
import { latestLine, shortTitle, TaskResult } from "./components/Messages.tsx";

const item: UserItem = { kind: "user", id: "r1", ts: 1, md: "", subtaskResult: { taskId: "t1", failed: false } };
const task = { kind: "subtask", id: "t1", title: "修复 PostgreSQL 维护被阻塞", machine: "MacBook", runtime: "Codex", state: "done", childThreadId: "thr_child" } as SubtaskItem;
const NOTES = "先改了 `apps/web`。\n\n停下来看失败的测试。\n\n8 个测试文件**全部通过**。";

it("is a title, a state and the newest line, and a press anywhere on it opens the subtask", () => {
  const open = vi.fn();
  render(<TaskResult item={item} md={NOTES} task={task} onOpenThread={open} />);
  const card = screen.getByTestId("task-result:r1");
  expect(card).toHaveTextContent("修复 PostgreSQL 维护被阻塞完成8 个测试文件全部通过。");
  expect(card).not.toHaveTextContent("停下来");
  fireEvent.click(screen.getByText("8 个测试文件全部通过。"));
  expect(open).toHaveBeenCalledExactlyOnceWith("thr_child");
});

it("shows the whole result in place without opening the subtask", () => {
  const open = vi.fn();
  render(<TaskResult item={item} md={NOTES} task={task} onOpenThread={open} />);
  fireEvent.click(screen.getByRole("button", { name: "展开结果" }));
  expect(screen.getByText("停下来看失败的测试。")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "收起结果" }).querySelector("svg")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "收起结果" }));
  expect(screen.queryByText("停下来看失败的测试。")).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it("unfolds on a press when there is no session to open", () => {
  render(<TaskResult item={{ ...item, subtaskResult: { taskId: "t1", failed: true } }} md={NOTES} />);
  expect(screen.getByTestId("task-result:r1")).toHaveTextContent("没有完成");
  fireEvent.click(screen.getByRole("button", { name: "展开结果：子任务" }));
  expect(screen.getByText("停下来看失败的测试。")).toBeInTheDocument();
});

it("takes the outcome of a report, not its last remark", () => {
  expect(latestLine("## 结果\n\n已修复，PR #12。\n\n- 改了 a\n- 改了 b\n\n如有问题请告诉我。")).toBe("已修复，PR #12。");
  expect(latestLine("```\nlog\n```")).toBe("log");
});

it("names a task by the first thing its instruction says", () => {
  expect(shortTitle("修复登录")).toBe("修复登录");
  expect(shortTitle("请修复 `API` 的问题。已从 main 建好分支。")).toBe("请修复 API 的问题");
  expect(shortTitle("Bump v1.2.3 of the parser. Then run the tests.")).toBe("Bump v1.2.3 of the parser");
  expect(shortTitle("请在这个专用工作树中实际修复导致 PostgreSQL 维护被阻塞的问题，完成本地实现、回归测试与必要文档")).toBe("请在这个专用工作树中实际修复导致 PostgreSQL 维护被阻塞的问题");
  expect(shortTitle("。")).toBe("。");
});
