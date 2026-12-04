// The run-progress pill's data (#379): clock, counts, and what hides it. No UI.
//   nsh test RunProgressModel.test.ts
import { expect, test } from "nsh/test";
import { backgroundText, clockText, progressItemTime, progressView, subagentText, subtaskItem, type ProgressItem } from "./src/data/progress";
import type { SubtaskSummary } from "./src/data/types";

const task = (state: SubtaskSummary["state"], over: Partial<SubtaskSummary> = {}): SubtaskSummary => ({
  id: `st-${state}`, title: `任务 ${state}`, machine: "dev-vm", runtime: "Codex", state, ...over,
});
const item = (state: ProgressItem["state"], id: string = state): ProgressItem => ({ id, title: id, state });

test("the clock reads m:ss under an hour and h:mm:ss after", () => {
  expect(clockText(0)).toBe("0:00");
  expect(clockText(59_999)).toBe("0:59");
  expect(clockText(137_000)).toBe("2:17");
  expect(clockText(3_599_000)).toBe("59:59");
  expect(clockText(3_600_000 + 59_000)).toBe("1:00:59");
  expect(clockText(-5)).toBe("0:00");
});

test("subagent text counts running (and waiting), done and failed, and is empty with none", () => {
  expect(subagentText([])).toBeNull();
  expect(subagentText([item("done", "a"), item("done", "b"), item("done", "c")])).toBe("3 个已完成");
  expect(subagentText([item("running", "a"), item("waiting", "b"), item("done", "c")])).toBe("2 个运行中 · 1 个已完成");
  expect(subagentText([item("failed")])).toBe("1 个失败");
  // A stopped one is counted too, in the words of the group row in the thread.
  expect(subagentText([item("running", "a"), item("cancelled", "b"), item("interrupted", "c")])).toBe("1 个运行中 · 1 个已取消 · 1 个已中断");
});

test("a listed subagent has a time only when the source published it: live while it runs, the recorded length after", () => {
  expect(progressItemTime({ ...item("running"), startedAt: 1_000 })).toEqual({ live: true, from: 1_000 });
  expect(progressItemTime({ ...item("waiting"), startedAt: 1_000 })).toEqual({ live: true, from: 1_000 });
  expect(progressItemTime({ ...item("done"), startedAt: 1_000, endedAt: 4_000 })).toEqual({ live: false, from: 1_000, to: 4_000 });
  // No start, or a finished one with no end: no time, never one measured to now.
  expect(progressItemTime(item("running"))).toBeNull();
  expect(progressItemTime({ ...item("done"), startedAt: 1_000 })).toBeNull();
  expect(progressItemTime({ ...item("failed"), endedAt: 4_000 })).toBeNull();
});

test("background text counts only the running ones", () => {
  expect(backgroundText([])).toBeNull();
  expect(backgroundText([item("done")])).toBeNull();
  expect(backgroundText([item("running", "a"), item("running", "b"), item("done", "c")])).toBe("2 个后台任务");
});

test("no start time means no pill", () => {
  expect(progressView(null, [task("running")], true)).toBeNull();
  expect(progressView({ startedAt: 0 }, [], true)).toBeNull();
  expect(progressView({ startedAt: Number.NaN }, [], true)).toBeNull();
  expect(progressView({ startedAt: 1_000 }, [], true)).toMatchObject({ startedAt: 1_000, subagents: [], background: [] });
});

test("published subagents win; subtasks fill in only when none are published", () => {
  const published = [item("running", "native")];
  expect(progressView({ startedAt: 1, subagents: published }, [task("running")], true)?.subagents).toEqual(published);
  expect(progressView({ startedAt: 1 }, [task("running")], true)?.subagents.map((i) => i.id)).toEqual(["st-running"]);
});

test("a subtask counts for this turn while live, or when it finished since the turn began", () => {
  expect(subtaskItem(task("waiting_approval"), 1_000)).toMatchObject({ state: "waiting" });
  expect(subtaskItem(task("not_started"), 1_000)).toMatchObject({ state: "waiting" });
  expect(subtaskItem(task("running", { childThreadId: "c1" }), 1_000)).toMatchObject({ state: "running", childThreadId: "c1" });
  expect(subtaskItem(task("done", { updatedAt: 2_000 }), 1_000)).toMatchObject({ state: "done" });
  expect(subtaskItem(task("done", { updatedAt: 500 }), 1_000)).toBeNull();
  expect(subtaskItem(task("done"), 1_000)).toBeNull();
  expect(subtaskItem(task("failed", { updatedAt: 2_000 }), 1_000)).toMatchObject({ state: "failed" });
  expect(subtaskItem(task("cancelled", { updatedAt: 2_000 }), 1_000)).toMatchObject({ state: "failed" });
});

test("background tasks are desktop only", () => {
  const progress = { startedAt: 1, background: [item("running", "bg")] };
  expect(progressView(progress, [], true)?.background).toHaveLength(1);
  expect(progressView(progress, [], false)?.background).toHaveLength(0);
});
