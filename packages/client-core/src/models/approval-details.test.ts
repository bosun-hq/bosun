import { expect, test } from "bun:test";
import { approvalDetails } from "./approval-details.ts";

const nameOf = (id: string) => (id === "dev_mac" ? "工作站" : undefined);
const details = (action: unknown, type = "tool") => approvalDetails({ type, action }, nameOf);

test("a subtask approval says what each task is and where it runs", () => {
  const task = { target: "dev_mac", runtime: "codex", mode: "auto_edit", model: "gpt-6.2-sol", text: "修好登录\n再跑测试", digest: "x" };
  const where = ["工作站", "Codex", "gpt-6.2-sol", "自动编辑"];
  expect(details({ server: "bosun", name: "spawn_task", input: { ...task, scopeSummary: {} } })).toEqual({ tasks: [{ text: task.text, where }] });
  expect(details({ server: "bosun", name: "spawn_task", input: { ...task, mode: "auto" } }).tasks).toEqual([{ text: task.text, where }]);
  const two = details({ server: "bosun", name: "spawn_tasks", input: { tasks: [task, { text: "写文档", target: "dev_gone", refs: [1], model: null }] } });
  expect(two.tasks).toEqual([{ text: task.text, where }, { text: "写文档", where: ["未知机器", "1 处引用"] }]);
});

test("a tool shows its whole input, also a Bosun tool with a task that can't be read", () => {
  expect(details({ server: "github", name: "create_issue", input: { title: "坏了", labels: ["bug"] } })).toEqual({
    tool: { server: "github", name: "create_issue", writes: false, args: [["title", "坏了"], ["labels", '["bug"]']] },
  });
  const odd = details({ server: "bosun", name: "spawn_tasks", input: { tasks: [{ text: "好的" }, { prompt: "?" }] } });
  expect(odd.tasks).toBeUndefined();
  expect(odd.tool?.args[0]?.[1]).toContain('"prompt":"?"');
});

test("other approvals stay as they are", () => {
  expect(details({ command: "make" }, "command")).toEqual({});
  expect(approvalDetails({ type: "tool" }, nameOf)).toEqual({});
});
