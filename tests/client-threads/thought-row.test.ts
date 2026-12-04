// The thread's 思考 row (#302, demo-v9 feedback): `思考了 12 秒` opening to the text, `思考中` while it streams, plain `已思考 Ns`
// for a thought with no text, and nothing when there is neither text nor a duration. Real Claude and Codex recordings carry
// empty reasoning items (`text: null` / `text: []`, no summary), so the empty cases are the common ones. No UI imports;
// apps/client is ignored by `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { opens, thoughtDuration, thoughtMs, thoughtRow } from "../../apps/client/src/data/thought-row";
import type { TimelineItem, WorkLogItem } from "../../apps/client/src/data/types";
import { workGrouper } from "../../apps/client/src/data/work-groups";

const reasoning = (item: string, data: RecordBody["data"]): RecordBody => ({ item, kind: "reasoning", status: "completed", ts: 1, data });
const command = (item: string): RecordBody => ({ item, kind: "command", status: "completed", ts: 2, data: { command: { shell: "ls" }, exitCode: 0, output: "x" } });

test("durations read as seconds, then minutes; unknown is empty", () => {
  expect(thoughtDuration(undefined)).toBe("");
  expect(thoughtDuration(-5)).toBe("");
  expect(thoughtDuration(Number.NaN)).toBe("");
  expect(thoughtDuration(0)).toBe("");
  expect(thoughtDuration(120)).toBe("1 秒");
  expect(thoughtDuration(12_400)).toBe("12 秒");
  expect(thoughtDuration(60_000)).toBe("1 分");
  expect(thoughtDuration(123_000)).toBe("2 分 3 秒");
});

test("labels: 12 秒, 59 秒, 60 秒 is 1 分, 65 秒, an hour and more; sub-second and rounding", () => {
  expect(thoughtRow({ text: "x", ms: 12_000 }).label).toBe("思考了 12 秒");
  expect(thoughtRow({ text: "x", ms: 59_000 }).label).toBe("思考了 59 秒");
  expect(thoughtRow({ text: "x", ms: 60_000 }).label).toBe("思考了 1 分");
  expect(thoughtRow({ text: "x", ms: 65_000 }).label).toBe("思考了 1 分 5 秒");
  expect(thoughtRow({ text: "x", ms: 3_599_000 }).label).toBe("思考了 59 分 59 秒");
  expect(thoughtRow({ text: "x", ms: 3_600_000 }).label).toBe("思考了 1 小时");
  expect(thoughtRow({ text: "x", ms: 3_725_000 }).label).toBe("思考了 1 小时 2 分");
  expect(thoughtRow({ text: "x", ms: 604_800_000 }).label).toBe("思考了 168 小时");
  // Rounds to the nearest second, never to 0 秒 and never to 60 秒.
  expect(thoughtRow({ text: "x", ms: 1 }).label).toBe("思考了 1 秒");
  expect(thoughtRow({ text: "x", ms: 59_600 }).label).toBe("思考了 1 分");
  expect(thoughtRow({ text: "", ms: 65_000 })).toEqual({ mode: "plain", label: "已思考 1 分 5 秒" });
});

test("an absent, zero, negative, non-finite or over-the-cap duration shows nothing extra", () => {
  for (const ms of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 604_800_001, 1e15]) {
    expect(thoughtDuration(ms)).toBe("");
    expect(thoughtRow({ text: "先看", ms })).toEqual({ mode: "text", label: "思考过程", text: "先看" });
    expect(thoughtRow({ text: "", ms })).toEqual({ mode: "none" });
  }
});

test("a recorded duration wins over a live frame's; a frame only fills in where the record has none", () => {
  expect(thoughtMs(4_000, 9_000)).toBe(4_000);
  expect(thoughtMs(undefined, 9_000)).toBe(9_000);
  expect(thoughtMs(undefined, undefined)).toBeUndefined();
  // A measured zero is the record's decision: it shows no duration, and a frame does not overrule it.
  expect(thoughtDuration(thoughtMs(0, 9_000))).toBe("");
  expect(thoughtRow({ text: "x", ms: thoughtMs(4_000, 9_000) }).label).toBe("思考了 4 秒");
});

test("a thought with text is a line that opens: 思考了 N 秒, or 思考过程 when the duration is unknown", () => {
  expect(thoughtRow({ text: "先看日志", ms: 12_000 })).toEqual({ mode: "text", label: "思考了 12 秒", text: "先看日志" });
  expect(thoughtRow({ text: "先看日志" })).toEqual({ mode: "text", label: "思考过程", text: "先看日志" });
  expect(opens(thoughtRow({ text: "先看日志" }))).toBe(true);
});

test("a thought that streams is 思考中; it opens only once it has text", () => {
  expect(thoughtRow({ text: "", streaming: true })).toEqual({ mode: "streaming", label: "思考中", text: "" });
  expect(opens(thoughtRow({ text: "", streaming: true }))).toBe(false);
  expect(opens(thoughtRow({ text: "先", streaming: true }))).toBe(true);
  // The duration is not shown while it is still going.
  expect(thoughtRow({ text: "先", streaming: true, ms: 3000 }).label).toBe("思考中");
});

test("a thought with no text is plain 已思考 N 秒 when the duration is known, and nothing otherwise", () => {
  expect(thoughtRow({ text: "", ms: 5_000 })).toEqual({ mode: "plain", label: "已思考 5 秒" });
  expect(thoughtRow({ text: "  \n", ms: 5_000 })).toEqual({ mode: "plain", label: "已思考 5 秒" });
  expect(thoughtRow({ text: undefined })).toEqual({ mode: "none" });
  expect(thoughtRow({ text: "" })).toEqual({ mode: "none" });
  expect(opens(thoughtRow({ text: "", ms: 5_000 }))).toBe(false);
});

test("records: the shapes real runtimes write (null text, empty array, redacted) are no row; a duration keeps a plain one", () => {
  for (const data of [{ summary: [], text: null }, { summary: [], text: [] }, { summary: [], text: null, redacted: true }, { summary: [], text: "" }]) {
    expect(timelineItem(reasoning("r", data))).toBeUndefined();
  }
  const withText = timelineItem(reasoning("r", { summary: [], text: "先看日志", durationMs: 4_000 })) as WorkLogItem;
  expect(withText).toMatchObject({ kind: "worklog", reasoning: "先看日志", reasoningMs: 4_000 });
  const summaryOnly = timelineItem(reasoning("r", { summary: ["看签名"], text: null })) as WorkLogItem;
  expect(summaryOnly.reasoning).toBe("看签名");
  // Contract #796: an invalid optional duration is ignored, a measured zero is valid but shows nothing on a textless item.
  for (const durationMs of [-1, 1.5, "7000", null, 604_800_001]) {
    expect(timelineItem(reasoning("r", { summary: [], text: null, durationMs }))).toBeUndefined();
  }
  expect(timelineItem(reasoning("r", { summary: [], text: null, durationMs: 0 }))).toMatchObject({ reasoningMs: 0 });
  expect(timelineItem(reasoning("r", { summary: [], text: "先看", durationMs: -1 }))).toMatchObject({ reasoning: "先看" });
  expect((timelineItem(reasoning("r", { summary: [], text: "先看", durationMs: -1 })) as WorkLogItem).reasoningMs).toBeUndefined();
  // No text but a recorded duration: the item exists (reasoning is empty) and reads as plain text.
  const plain = timelineItem(reasoning("r", { summary: [], text: null, durationMs: 7_000 })) as WorkLogItem;
  expect(plain).toMatchObject({ kind: "worklog", reasoning: "", reasoningMs: 7_000 });
  expect(thoughtRow({ text: plain.reasoning, ms: plain.reasoningMs })).toEqual({ mode: "plain", label: "已思考 7 秒" });
});

test("a run carries each thought's text and duration into its row", () => {
  const items = [reasoning("r1", { summary: [], text: "先看日志", durationMs: 3_000 }), command("c1")].flatMap(body => timelineItem(body) ?? []);
  const folded = workGrouper()(items as TimelineItem[], item => item.reasoning !== undefined);
  const run = folded[0] as WorkLogItem;
  expect(run.calls?.map(call => call.thought ?? false)).toEqual([true, false]);
  expect(run.calls?.[0]).toMatchObject({ thought: true, output: "先看日志", thoughtMs: 3_000 });
});
