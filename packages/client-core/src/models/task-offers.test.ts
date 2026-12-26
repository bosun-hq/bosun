import { expect, test } from "bun:test";
import { commandDigest } from "@bosun/protocol";
import type { SubtaskItem } from "../types.ts";
import { readRetryOffer, retryConfirmation, textStart } from "./task-offers.ts";

const text = "跑一遍压测，把结果写进 docs/bench.md";
const action = {
  v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_1", from: "tsk_1.a1", target: "dev_machineA", runtime: "claude", project: "prj_1",
  workspace: "worktree", base: "a".repeat(40), text: commandDigest(text), model: "opus", modelSource: "sent", returns: null,
  attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
};
const retry = { used: 1, limit: 3, mode: "auto_edit", action };

test("a retry shows the text only when it is the text that is sent again", () => {
  expect(readRetryOffer({ retry, contextSent: { text }, reason: "invalid_base" })).toMatchObject({ text, reason: "invalid_base", project: "prj_1" });
  expect(readRetryOffer({ retry, contextSent: { text: "别的内容" } })).not.toHaveProperty("text");
  expect(readRetryOffer({})).toBeUndefined();
});

test("the confirmation names the project and warns about what happened since", () => {
  const task = { id: "tsk_1", parentThreadId: "thr_1", title: "压测", machineId: "dev_1", machine: "Mac Studio", runtime: "Claude Code", state: "failed", updatedAt: 10,
    retryOffer: readRetryOffer({ retry, reason: "invalid_base" }) } as SubtaskItem;
  const source = {
    machines: () => [{ id: "dev_1", projects: [{ id: "prj_1", name: "bosun" }] }],
    subtasks: () => [task, { ...task, id: "tsk_2", state: "done", updatedAt: 20 }],
    thread: () => ({ runUsage: [{ ts: 5 }, { ts: 15 }] }),
  } as never;
  const { lines, warnings, base } = retryConfirmation(source, task, "自动编辑");
  expect(lines.join("\n")).toContain("项目：bosun。");
  expect(lines.join("\n")).toContain("第 2 次重试");
  expect(base).toBe(action.base);
  expect(warnings).toHaveLength(3);
  expect(warnings[1]).toContain("1 个回合");
});

test("a long text is cut by lines and by length", () => {
  expect(textStart("短")).toEqual({ start: "短", cut: false });
  expect(textStart("行\n".repeat(20)).cut).toBe(true);
  expect(textStart("字".repeat(700)).start).toHaveLength(601);
});
