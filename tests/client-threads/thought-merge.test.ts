// Consecutive thoughts with nothing visible between them are ONE row (#302, user report: a Codex turn showed four separate
// `已思考 1 秒` lines, one per textless reasoning item). Texts join in order, the duration is the sum and shows only when
// every part has a trustworthy one, a visible item between two thoughts keeps them apart, and the merged row keeps the
// first part's id so it stays put (and open) while later parts join it. Pure projection, like the store's `displayItems`:
// apps/client is ignored by `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import { thoughtGroupRow, thoughtPartsRow, type ThoughtFrame } from "../../apps/client/src/data/thought-row";
import type { TimelineItem, WorkLogItem } from "../../apps/client/src/data/types";
import { workGrouper } from "../../apps/client/src/data/work-groups";

const thought = (id: string, reasoning: string, reasoningMs?: number): WorkLogItem =>
  ({ kind: "worklog", id, summary: "思考过程", steps: [], reasoning, ...(reasoningMs !== undefined && { reasoningMs }) });
const call = (id: string): WorkLogItem => ({
  kind: "worklog", id, toolCall: true, summary: "ls", steps: [],
  call: { id, status: "ok", summary: "ls", duration: "", kind: "shell", code: "ls" },
});
const message = (id: string): TimelineItem => ({ kind: "assistant", id, md: "好的。", streaming: false });
const approval = (id: string): TimelineItem =>
  ({ kind: "approval", id, title: "运行命令", state: "pending", risk: "low" } as unknown as TimelineItem);
const notice = (id: string): TimelineItem => ({ kind: "notice", id, text: "已重连" } as unknown as TimelineItem);

type Frames = Map<string, ThoughtFrame>;
/** What the store does: the grouper with the thought predicate and the "row is nothing at all" test over the live frames. */
function project(items: TimelineItem[], frames: Frames = new Map(), grouper = workGrouper()): TimelineItem[] {
  const hidden = (parts: WorkLogItem[]) =>
    thoughtPartsRow(parts.map(part => ({ id: part.id, text: part.reasoning, ms: part.reasoningMs })), id => frames.get(id)).mode === "none";
  return grouper(items, item => item.reasoning !== undefined || frames.has(item.id), undefined, hidden);
}
/** What the thread draws for a thought row (Timeline.tsx WorkLogRow). */
function rowOf(item: TimelineItem, frames: Frames = new Map()) {
  const w = item as WorkLogItem;
  const parts = w.thoughtParts ?? [{ id: w.id, ...(w.reasoning !== undefined && { text: w.reasoning }), ...(w.reasoningMs !== undefined && { ms: w.reasoningMs }) }];
  return thoughtPartsRow(parts, id => frames.get(id));
}

test("four textless parts, every one with a duration, are one plain line with the seconds summed", () => {
  const rows = project([thought("a", "", 8_000), thought("b", "", 9_000), thought("c", "", 7_000), thought("d", "", 8_000)]);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.id).toBe("a");
  expect(rowOf(rows[0]!)).toEqual({ mode: "plain", label: "已思考 32 秒" });
});

test("four textless parts of 1 s (the daemon's wrong values) read as one line, not four", () => {
  const rows = project([thought("a", "", 1_000), thought("b", "", 1_000), thought("c", "", 1_000), thought("d", "", 1_000)]);
  expect(rows).toHaveLength(1);
  expect(rowOf(rows[0]!)).toEqual({ mode: "plain", label: "已思考 4 秒" });
});

test("textless parts where any has no trustworthy duration draw nothing at all", () => {
  expect(project([thought("a", "", 8_000), thought("b", "", 9_000), thought("c", "", 7_000), thought("d", "")])).toHaveLength(0);
  expect(project([thought("a", "", 8_000), thought("b", "", 0)])).toHaveLength(0);
  expect(project([thought("a", ""), thought("b", "")])).toHaveLength(0);
});

test("a row with text but no duration for some part reads 思考过程; with every duration it reads 思考了 N 秒 over the sum", () => {
  const some = project([thought("a", "先看日志。", 4_000), thought("b", "再看签名。")]);
  expect(rowOf(some[0]!)).toEqual({ mode: "text", label: "思考过程", text: "先看日志。\n\n再看签名。" });
  const all = project([thought("a", "先看日志。", 4_000), thought("b", "再看签名。", 6_000)]);
  expect(rowOf(all[0]!)).toEqual({ mode: "text", label: "思考了 10 秒", text: "先看日志。\n\n再看签名。" });
});

test("mixed text and textless parts: text parts join in order, textless ones add nothing to the text, only to the duration", () => {
  const trusted = project([thought("a", "第一段", 3_000), thought("b", "", 2_000), thought("c", "第三段", 5_000)]);
  expect(trusted).toHaveLength(1);
  expect(rowOf(trusted[0]!)).toEqual({ mode: "text", label: "思考了 10 秒", text: "第一段\n\n第三段" });
  const untrusted = project([thought("a", "第一段", 3_000), thought("b", "", 0), thought("c", "第三段", 5_000)]);
  expect(rowOf(untrusted[0]!)).toEqual({ mode: "text", label: "思考过程", text: "第一段\n\n第三段" });
  // A textless part that starts the group is still a part.
  const first = project([thought("a", "", 2_000), thought("b", "后面的话", 3_000)]);
  expect(first[0]!.id).toBe("a");
  expect(rowOf(first[0]!)).toEqual({ mode: "text", label: "思考了 5 秒", text: "后面的话" });
});

test("a tool call, a message, an approval or a notice between two thoughts keeps them apart", () => {
  for (const between of [call("c1"), message("m1"), approval("p1"), notice("n1")]) {
    const rows = project([thought("a", "先看", 3_000), between, thought("b", "再看", 4_000)]);
    const thoughts = rows.filter(row => row.kind === "worklog" && (row.reasoning !== undefined || row.calls));
    // The tool call folds with the thoughts around it into one run of three steps; the others leave two thought rows.
    if (between.kind === "worklog") {
      expect(rows).toHaveLength(1);
      expect((rows[0] as WorkLogItem).calls?.map(c => c.id)).toEqual(["a", "c1", "b"]);
      expect((rows[0] as WorkLogItem).calls?.every(c => !c.thoughtParts)).toBe(true);
    } else {
      expect(rows.map(row => row.id)).toEqual(["a", between.id, "b"]);
      expect(thoughts.map(row => rowOf(row).label)).toEqual(["思考了 3 秒", "思考了 4 秒"]);
    }
  }
});

test("a thought that is not drawn does not keep two thoughts apart, but leaves the row without a duration", () => {
  const rows = project([thought("a", "先看", 3_000), thought("silent", ""), thought("b", "再看", 4_000)]);
  expect(rows).toHaveLength(1);
  expect(rowOf(rows[0]!)).toEqual({ mode: "text", label: "思考过程", text: "先看\n\n再看" });
  expect((rows[0] as WorkLogItem).members).toEqual(["a", "silent", "b"]);
  // A lone one is no row, and it does not fold a tool run into pieces.
  expect(project([thought("silent", "")])).toHaveLength(0);
  const run = project([call("c1"), thought("silent", ""), call("c2")]);
  expect(run).toHaveLength(1);
  expect((run[0] as WorkLogItem).calls?.map(c => c.id)).toEqual(["c1", "c2"]);
});

test("a single thought is unchanged: same item, same row", () => {
  const one = thought("a", "先看日志。", 12_000);
  const rows = project([one]);
  expect(rows).toEqual([one]);
  expect(rows[0]).toBe(one);
  expect(rowOf(rows[0]!)).toEqual({ mode: "text", label: "思考了 12 秒", text: "先看日志。" });
  expect(rowOf(project([thought("p", "", 5_000)])[0]!)).toEqual({ mode: "plain", label: "已思考 5 秒" });
});

test("thoughts inside a run of calls are one step; the run counts it once and its call carries every part", () => {
  const rows = project([call("c1"), thought("t1", "想一想", 2_000), thought("t2", "", 3_000), thought("t3", "再想", 1_000), call("c2")]);
  expect(rows).toHaveLength(1);
  const run = rows[0] as WorkLogItem;
  expect(run.calls?.map(c => c.id)).toEqual(["c1", "t1", "c2"]);
  expect(run.summary).toBe("工作记录 · 3 步（ls、思考、ls）");
  const merged = run.calls![1]!;
  expect(merged).toMatchObject({ id: "t1", thought: true });
  expect(merged.thoughtParts?.map(part => part.id)).toEqual(["t1", "t2", "t3"]);
  expect(thoughtPartsRow(merged.thoughtParts!, () => undefined)).toEqual({ mode: "text", label: "思考了 6 秒", text: "想一想\n\n再想" });
  expect(run.members).toEqual(["c1", "t1", "t2", "t3", "c2"]);
});

test("ids are stable while parts arrive: the first part's id, and the row is reused while its parts are the same", () => {
  const grouper = workGrouper();
  const a = thought("a", "一", 1_000);
  const b = thought("b", "二", 1_000);
  const one = project([a], new Map(), grouper);
  const two = project([a, b], new Map(), grouper);
  const twoAgain = project([a, b], new Map(), grouper);
  const three = project([a, b, thought("c", "三", 1_000)], new Map(), grouper);
  expect([one[0]!.id, two[0]!.id, three[0]!.id]).toEqual(["a", "a", "a"]);
  expect(twoAgain[0]).toBe(two[0]);
  expect((three[0] as WorkLogItem).thoughtParts?.map(part => part.id)).toEqual(["a", "b", "c"]);
  // A live placeholder (no record yet) that is rebuilt each time does not make the merged row a new object.
  const frames: Frames = new Map([["p2", { text: "流", streaming: true }]]);
  const placeholder = (): WorkLogItem => ({ kind: "worklog", id: "p2", summary: "思考", steps: [] });
  const live1 = project([a, placeholder()], frames, grouper);
  const live2 = project([a, placeholder()], new Map([["p2", { text: "流式", streaming: true }]]), grouper);
  expect(live2[0]).toBe(live1[0]);
});

test("a streaming last part makes the group 思考中; an earlier part that streams does not, and the seconds are left out while it does", () => {
  const frames: Frames = new Map([["b", { text: "后", streaming: true }]]);
  const rows = project([thought("a", "先", 3_000), { kind: "worklog", id: "b", summary: "思考", steps: [] }], frames);
  expect(rows).toHaveLength(1);
  expect(rowOf(rows[0]!, frames)).toEqual({ mode: "streaming", label: "思考中", text: "先\n\n后" });
  // It ends with a measured time: the frame's duration counts where the record has none.
  const done: Frames = new Map([["b", { text: "后", streaming: false, ms: 4_000 }]]);
  expect(rowOf(rows[0]!, done)).toEqual({ mode: "text", label: "思考了 7 秒", text: "先\n\n后" });
  // The first part streaming while a later one exists is not the group streaming.
  const early: Frames = new Map([["a", { text: "先", streaming: true }]]);
  const group = project([thought("a", "先"), thought("b", "后", 1_000)], early);
  expect(rowOf(group[0]!, early).mode).toBe("text");
  // A streaming part with no text yet is still 思考中 (it opens once there is text).
  expect(thoughtGroupRow([{ text: "先", ms: 1_000 }, { text: "", streaming: true }])).toEqual({ mode: "streaming", label: "思考中", text: "先" });
});

test("a recorded duration wins over a frame's per part; the frame fills in only where the record has none", () => {
  const frames: Frames = new Map([["a", { text: "", streaming: false, ms: 9_000 }], ["b", { text: "", streaming: false, ms: 9_000 }]]);
  const rows = project([thought("a", "", 2_000), { kind: "worklog", id: "b", summary: "思考", steps: [] }], frames);
  expect(rowOf(rows[0]!, frames)).toEqual({ mode: "plain", label: "已思考 11 秒" });
  // A recorded zero is the record's decision: the frame does not overrule it, and the group has no trustworthy duration.
  expect(project([thought("a", "", 0), thought("b", "", 9_000)])).toHaveLength(0);
});

test("duration sums: a zero, negative, non-finite or over-cap part, or a sum over the cap, leaves the group without seconds", () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 604_800_001]) {
    expect(thoughtGroupRow([{ text: "x", ms: 5_000 }, { text: "x", ms: bad }])).toEqual({ mode: "text", label: "思考过程", text: "x\n\nx" });
    expect(thoughtGroupRow([{ text: "", ms: 5_000 }, { text: "", ms: bad }])).toEqual({ mode: "none" });
  }
  expect(thoughtGroupRow([{ text: "x", ms: 5_000 }, { text: "x" }]).label).toBe("思考过程");
  // Each part is valid and at the cap, but the sum is not a duration.
  expect(thoughtGroupRow([{ text: "x", ms: 604_800_000 }, { text: "x", ms: 1_000 }]).label).toBe("思考过程");
  // Rounding happens on the sum, not per part: 4 x 0.4 s is 2 秒, never 0.
  expect(thoughtGroupRow(Array.from({ length: 4 }, () => ({ text: "", ms: 400 })))).toEqual({ mode: "plain", label: "已思考 2 秒" });
  expect(thoughtGroupRow([{ text: "", ms: 30_000 }, { text: "", ms: 35_000 }])).toEqual({ mode: "plain", label: "已思考 1 分 5 秒" });
  expect(thoughtGroupRow([])).toEqual({ mode: "none" });
});
