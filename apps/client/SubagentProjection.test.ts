// Project synthetic Claude subagent records through the client timeline and group model.
import { expect, test } from "nsh/test";
import { elapsedLabel, formatElapsed, subagentItem } from "./src/data/subagent";
import { subagentGrouper, summarizeSubagents } from "./src/data/subagentGroup";
import type { ApprovalItem, SubagentGroupItem, SubagentItem, TimelineItem } from "./src/data/types";
import { FIRST, FIRST_APPROVAL, SECOND, SECOND_APPROVAL, START, subagentItems, subagentRecords } from "./testing/fixtures/subagentRecords";

const cards = (items: readonly TimelineItem[]) =>
  items.filter((item): item is SubagentItem => item.kind === "subagent" && !item.subagent);
const rowsOf = (items: readonly TimelineItem[]) => subagentGrouper()(items.filter((item) => !item.subagent));

test("a settled Claude subagent shows how long it really ran, not the time of its launch result", () => {
  const [first, second] = cards(subagentItems());
  expect(first!.id).toBe(FIRST);
  expect(second!.id).toBe(SECOND);
  // The records' own numbers: the card's `endedAt` is 130 ms after its start (the Task call's launch result), while
  // `usage.duration_ms` says 3.9 s and 3.6 s, and the run-progress records of the same children say 3.9 s and 3.6 s.
  const last = (id: string) => subagentRecords.filter((body) => body.item === id && body.kind === "subagent").at(-1)!;
  expect((last(FIRST).data.endedAt as number) - (last(FIRST).data.startedAt as number)).toBe(130);
  expect(last(FIRST).data.usage).toMatchObject({ duration_ms: 3_932 });
  expect(last(SECOND).data.usage).toMatchObject({ duration_ms: 3_604 });
  expect(first).toMatchObject({ state: "done", durationMs: 3_932 });
  expect(first!.endedAt! - first!.startedAt!).toBe(3_932);
  expect(second!.endedAt! - second!.startedAt!).toBe(3_604);
  expect(elapsedLabel(first!, 0)).toBe("0:03");
  expect(elapsedLabel(second!, 0)).toBe("0:03");
  // It does not move once settled.
  expect(elapsedLabel(first!, 10 ** 12)).toBe("0:03");
});

test("the card keeps the recorded end when it is not shorter than the SDK's duration", () => {
  const body = subagentRecords.find((record) => record.item === FIRST && record.kind === "subagent")!;
  const run = { ...body, status: "completed" as const,
    data: { ...body.data, startedAt: 1_000, endedAt: 61_000, usage: { duration_ms: 59_000, total_tokens: 5 } } };
  expect(subagentItem(run)).toMatchObject({ startedAt: 1_000, endedAt: 61_000, durationMs: 59_000 });
  expect(elapsedLabel(subagentItem(run), 0)).toBe("1:00");
  // While it runs, usage is progress and the end is not touched.
  const running = { ...body, status: "running" as const, data: { ...body.data, usage: { duration_ms: 9_000 } } };
  expect(subagentItem(running).endedAt).toBeUndefined();
});

test("the group's clock and token total come from the same records", () => {
  const [first, second] = cards(subagentItems());
  const summary = summarizeSubagents([first!, second!]);
  expect(summary).toMatchObject({ total: 2, working: 0, headline: "运行了 2 个子智能体", verdict: "全部完成", tokens: "35.7k tokens" });
  // One span over both runs: from the first spawn to the second's end, 5.3 s (the runs overlap).
  expect(summary.settledAt! - summary.clockStartedAt!).toBe(5_315);
  expect(formatElapsed(summary.settledAt! - summary.clockStartedAt!)).toBe("0:05");
});

test("the approvals of the spawn calls sit between the cards, and the group takes them in as the children's receipts", () => {
  const items = subagentItems().filter((item) => !item.subagent);
  const ids = items.map((item) => item.id);
  // The fixture emits: card, its spawn approval, card, its spawn approval.
  expect(ids.slice(1, 5)).toEqual([FIRST, FIRST_APPROVAL, SECOND, SECOND_APPROVAL]);
  const approvals = items.filter((item): item is ApprovalItem => item.kind === "approval");
  expect(approvals.map((approval) => [approval.state, approval.recordTool, approval.toolUse])).toEqual([
    ["approved", "Agent", "toolu_demo_first"], ["approved", "Agent", "toolu_demo_second"],
  ]);
  expect(cards(items).map((card) => card.toolUse)).toEqual(approvals.map((approval) => approval.toolUse));

  const rows = rowsOf(items);
  const group = rows.find((row): row is SubagentGroupItem => row.kind === "subagent_group")!;
  expect(group).toMatchObject({ id: `agents:${FIRST}`, members: [FIRST, SECOND], receipts: [FIRST_APPROVAL, SECOND_APPROVAL] });
  // Both receipts left the thread's rows; every other row stays where it was.
  expect(rows.some((row) => row.kind === "approval")).toBe(false);
  expect(rows.map((row) => row.id).slice(0, 2)).toEqual([ids[0], group.id]);
  expect(rows.length).toBe(items.length - 3);
});

test("a spawn approval that still waits is never taken in: it keeps its row", () => {
  // The fixture up to the second spawn's approval being asked: the first one is decided, the second waits.
  const upTo = (ts: number) => subagentItems(subagentRecords.filter((body) => body.ts <= ts)).filter((item) => !item.subagent);
  const midway = upTo(START + 1_800);
  expect(midway.filter((item) => item.kind === "approval").map((item) => (item as ApprovalItem).state)).toEqual(["approved", "pending"]);
  const rows = rowsOf(midway);
  const group = rows.find((row): row is SubagentGroupItem => row.kind === "subagent_group")!;
  expect(group.members).toEqual([FIRST, SECOND]);
  expect(group.receipts).toEqual([FIRST_APPROVAL]);
  // The pending one is right after the group, as a row of its own, with the request to decide.
  expect(rows.map((row) => row.id).slice(1, 3)).toEqual([group.id, SECOND_APPROVAL]);
  expect(rows[2]).toMatchObject({ kind: "approval", state: "pending" });
  // Before the second card exists there is only one child: its own card and its pending approval, no group.
  const first = rowsOf(upTo(START + 40));
  expect(first.map((row) => row.kind)).toEqual(["user", "subagent", "approval"]);
  expect(first[2]).toMatchObject({ state: "pending" });
});

test("a lone child keeps its approval row, and an approval of another call does not join the fold", () => {
  const items = subagentItems().filter((item) => !item.subagent);
  const lone = items.filter((item) => item.id !== SECOND && item.id !== SECOND_APPROVAL);
  expect(rowsOf(lone).map((row) => row.id).slice(1, 3)).toEqual([FIRST, FIRST_APPROVAL]);
  // An approval for some other tool call between the siblings keeps them apart.
  const other: ApprovalItem = { ...(items.find((item) => item.id === FIRST_APPROVAL) as ApprovalItem), id: "other", toolUse: "toolu_other" };
  const apart = [items[0]!, items[1]!, other, ...items.slice(2)];
  expect(rowsOf(apart).some((row) => row.kind === "subagent_group")).toBe(false);
});
