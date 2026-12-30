import { expect, test } from "vitest";
import type { TimelineItem, ToolStep } from "@bosun/client-core";

import { runHeader, runMarks } from "./tool-run.ts";
import { settleStops, switchesInPlace, timelineRows, turnAnswers } from "./work.ts";

const shell = (id: string, status: ToolStep["status"] = "ok"): TimelineItem => ({
  kind: "tool_run", id, summary: id, quiet: true, ts: 1,
  steps: [{ id: `${id}:0`, kind: "shell", status, title: id, code: id, duration: "", call: { kind: "shell", summary: "" } }],
});
const edit = (id: string, path: string, status: ToolStep["status"] = "ok"): TimelineItem => ({
  kind: "tool_run", id, summary: id, ts: 1,
  steps: [{ id: `${id}:0`, kind: "edit", status, title: path, duration: "", diff: { path, kind: "update", added: 2, removed: 1, lines: [] } }],
});
const thought = (id: string, text: string, durationMs = 0): TimelineItem => ({ kind: "reasoning", id, summary: "", text, durationMs, ts: 1 });
const user = (id: string, steer = false): TimelineItem => ({ kind: "user", id, md: id, ts: 1, ...(steer ? { steer } : {}) });
const answer = (id: string, run?: string): TimelineItem => ({ kind: "assistant", id, md: id, ts: 1, streaming: false, ...(run ? { run } : {}) });

test("commands and the thoughts between them are one row, and empty thinking is none", () => {
  const rows = timelineRows([user("u"), shell("a"), thought("t1", " "), shell("b"), thought("t2", "计划"), thought("t3", "再想"), shell("c"), answer("x")], false);
  expect(rows.map(row => row.kind)).toEqual(["user", "calls", "assistant"]);
  const run = rows[1]!;
  expect(run.kind === "calls" && run.calls.map(call => call.thought?.length ?? call.code)).toEqual(["a", "b", 2, "c"]);
  expect(timelineRows([thought("t", "计划")], false)[0]).toMatchObject({ kind: "thought", id: "t" });
});

test("only the turn that works has live runs, and a steering message does not end it", () => {
  const items = [user("u1"), shell("old", "running"), user("u2"), shell("a"), user("s", true), shell("b", "running")];
  const runs = timelineRows(items, true).filter(row => row.kind === "calls");
  expect(runs.map(row => [row.id, row.turn, row.trailing])).toEqual([["old:0", false, false], ["a:0", true, false], ["b:0", true, true]]);
  expect(timelineRows(items, false).some(row => row.kind === "calls" && row.turn)).toBe(false);
});

test("a turn that changed several files ends with them, once it is over", () => {
  const items = [user("u"), edit("a", "x.ts"), answer("m"), edit("b", "y.ts"), edit("c", "x.ts"), edit("d", "z.ts", "failed"), edit("e", "w.ts", "declined"), answer("n")];
  const last = timelineRows(items, false).at(-1)!;
  expect(last.kind === "rollup" && last.files.map(file => [file.path, file.added, file.changes.length])).toEqual([["x.ts", 4, 2], ["y.ts", 2, 1]]);
  expect(timelineRows(items, true).some(row => row.kind === "rollup")).toBe(false);
  expect(timelineRows([user("u"), edit("a", "x.ts")], false).at(-1)!.kind).toBe("files");
});

test("a run says what it did, what it does and what waits", () => {
  const calls = (items: TimelineItem[]) => {
    const row = timelineRows(items, true)[0]!;
    return row.kind === "calls" ? row.calls : [];
  };
  const done = calls([shell("a"), shell("b")]);
  expect(runHeader(done, { live: false })).toMatchObject({ sentence: "已运行 2 条命令", succeeded: true });
  expect(runHeader(done, { live: true })).toMatchObject({ sentence: "正在运行 2 条命令", live: true });
  expect(runHeader(calls([shell("a", "running")]), { live: false, waiting: true }).sentence).toBe("1 条命令待审批");
  // Its turn is over, so it does not run.
  expect(runHeader(calls([shell("a"), shell("b", "running")]), { live: false })).toMatchObject({ live: false, succeeded: false });
});

test("each turn has one footer, under its last answer", () => {
  const items = [user("u1"), answer("a"), shell("c"), answer("b"), user("u2"), answer("d", "r1"), answer("e", "r2")];
  expect(turnAnswers(items)).toEqual({ owners: new Set(["b", "d", "e"]), tail: "e" });
});

test("says once that a run was stopped", () => {
  const stop = { kind: "notice", id: "s", ts: 1, tone: "neutral", title: "已请求停止", body: "", quiet: true, code: "interrupt_requested" };
  const ask = (id: string) => ({ kind: "user", id, md: "", ts: 1 });
  const cut = { kind: "assistant", id: "a", md: "x", ts: 1, streaming: false, interrupted: true };
  const titles = (items: object[], working: boolean) => settleStops(items as never, working).flatMap(item => (item.kind === "notice" ? [item.title] : []));
  expect(titles([ask("1"), stop], true)).toEqual(["已请求停止"]);
  expect(titles([ask("1"), cut, stop, { ...stop, id: "s2" }], false)).toEqual([]);
  expect(titles([ask("1"), stop, { ...stop, id: "s2" }], false)).toEqual(["已停止生成"]);
  expect(titles([ask("1"), stop, ask("2")], true)).toEqual(["已停止生成"]);
});

test("shows a switch of agents above the turn that the new agent answered first", () => {
  const change = (id: string): TimelineItem => ({ kind: "notice", id, tone: "info", title: "已切换运行时", body: "", quiet: true, code: "runtime_handoff", ts: 1 });
  const order = (items: TimelineItem[]) => switchesInPlace(items).map(item => item.id);
  expect(order([user("1"), answer("a"), user("2"), user("more", true), shell("s"), answer("b"), change("c"), user("3"), answer("d")]))
    .toEqual(["1", "a", "c", "2", "more", "s", "b", "3", "d"]);
  expect(order([user("1"), answer("a"), change("c"), user("2"), answer("b"), change("e")])).toEqual(["c", "1", "a", "e", "2", "b"]);
  expect(order([answer("a"), change("c")])).toEqual(["a", "c"]);
});

test("folds what the agent warns about by itself", () => {
  const warn = (id: string, title: string) => ({ kind: "notice", id, ts: 1, tone: "warning", title, body: "", code: "configWarning" });
  expect(timelineRows([warn("1", "a"), warn("2", "a"), warn("3", "b")] as never, false)).toEqual([
    { kind: "warnings", id: "warnings:1", config: true, lines: [{ text: "a", count: 2 }, { text: "b", count: 1 }] },
  ]);
});

test("a refused command is counted as refused, not as failed", () => {
  const [row] = timelineRows([shell("a"), shell("b", "failed"), shell("c", "declined")], false);
  const header = runHeader(row!.kind === "calls" ? row!.calls : [], { live: false });
  expect([header.succeeded, runMarks(header)]).toEqual([false, "1 个失败、1 个已拒绝"]);
});
