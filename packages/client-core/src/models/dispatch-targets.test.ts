import { expect, test } from "bun:test";
import type { Machine } from "../types.ts";
import { dispatchDraft, dispatchMachineDetail, dispatchTargets } from "./dispatch-targets.ts";

const runtime = (id: string, more = {}) => ({ id, login: "logged_in", healthy: true, version: "1", ...more });
const machine = (id: string, more: Record<string, unknown> = {}) => ({
  id, name: id.toUpperCase(), os: "Linux", online: true, lastSeen: "", projects: [{ id: "prj_b", name: "web", path: "/b" }, { id: "prj_a", name: "api", path: "/a" }],
  runtimes: [runtime("codex"), runtime("claude")], ...more,
}) as unknown as Machine;
const rule = (decision: string, more = {}) => ({ decision, projects: "all", runtimes: "all", maxMode: "auto_edit", ...more });
const reasonOf = (target: Machine, source = machine("me")) => dispatchTargets("me", [source, target])[0]!.disabledReason;

test("lists the other machines, those that can take a task first", () => {
  const rows = dispatchTargets("me", [machine("me"), machine("a", { online: false }), machine("c"), machine("b")]);
  expect(rows.map(row => [row.id, row.disabledReason])).toEqual([["b", undefined], ["c", undefined], ["a", "离线"]]);
  expect(rows[0]!.projects.map(project => project.name)).toEqual(["api", "web"]);
  expect(dispatchMachineDetail(rows[0]!)).toBe("Claude Code、Codex · 2 个项目");
});

test("says why a machine cannot take a task", () => {
  expect(reasonOf(machine("a", { presenceUnknown: true }))).toBe("在线状态未知");
  expect(reasonOf(machine("a", { runtimes: [] }))).toBe("没有报告运行器");
  expect(reasonOf(machine("a", { runtimes: [runtime("claude", { login: "logged_out" })] }))).toBe("没有可用的运行器");
  expect(reasonOf(machine("a", { projects: [] }))).toBe("没有已登记的项目");
  expect(reasonOf(machine("a", { taskPolicy: { revision: 1, default: rule("accept", { projects: [] }), peers: [] } }))).toBe("没有可用的项目");
  expect(reasonOf(machine("a", { taskPolicy: { revision: 1, default: rule("accept"), peers: [{ source: "me", decision: "reject" }] } }))).toBe("这台机器拒绝来自当前机器的任务");
});

test("a machine's own rule for the sender replaces the default one", () => {
  const target = machine("a", { taskPolicy: { revision: 1, default: rule("reject", { runtimes: ["codex"] }), peers: [{ source: "me", decision: "ask" }] } });
  const [row] = dispatchTargets("me", [machine("me"), target]);
  expect(row!.disabledReason).toBeUndefined();
  expect(row!.note).toBe("接单前需要在这台机器上批准");
  expect(row!.runtimes.every(entry => !entry.disabledReason)).toBe(true);
});

test("Antigravity needs both machines to support it, and an approval each time", () => {
  const agy = (more = {}) => machine("a", { runtimes: [runtime("agy")], ...more });
  const row = (source: Machine, target: Machine) => dispatchTargets("me", [source, target])[0]!.runtimes[0]!;
  const both = { runsSubtaskProfiles: true };
  expect(row(machine("me"), agy(both)).disabledReason).toContain("当前机器");
  expect(row(machine("me", both), agy()).disabledReason).toContain("目标机器");
  expect(row(machine("me", both), agy(both)).note).toContain("批准执行配置");
});

test("writes the instruction after the text, or a line to type the task on", () => {
  const choice = { machine: { id: "mch_1", name: "工作站" }, runtime: { id: "codex", name: "Codex" }, project: { id: "prj_1", name: "web" } } as const;
  expect(dispatchDraft("  ", choice)).toBe("请用 Bosun 把下面的任务派给另一台机器，不要在当前机器上做：\n机器：工作站\nAgent：Codex\n项目：web\n任务：");
  expect(dispatchDraft("修 @a.ts \n", { ...choice, model: { id: "gpt-5", name: "GPT-5" } })).toBe("修 @a.ts\n\n请用 Bosun 把上面的任务派给另一台机器，不要在当前机器上做：\n机器：工作站\nAgent：Codex\n模型：GPT-5\n项目：web");
});

test("tells machines of one name apart in the message", () => {
  const twins = dispatchTargets("me", [machine("me"), machine("a", { name: "Mac" }), machine("b", { name: "Mac" })]);
  expect(twins.map(row => row.told)).toEqual(["Mac（a）", "Mac（b）"]);
});
