// Parallel subagents as data (#578): the state rules (unknown is never running, settled states latch), the fold
// of one run's siblings into a group, the group's headline / verdict / early alert, its clock and token total
// (only what the records really carry), the order of the children and the lines of a card. No UI.
//   nsh test SubagentGroups.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import {
  canReplaceSubagentState, latchSubagents, subagentItem, subagentState,
} from "./src/data/subagent";
import {
  activityLine, formatTokens, resultNeedsClamp, sortSubagents, subagentFacts, subagentGrouper, summarizeSubagents,
} from "./src/data/subagentGroup";
import type { SubagentGroupItem, SubagentItem, SubagentState, TimelineItem } from "./src/data/types";

const rec = (status: RecordBody["status"], data: RecordBody["data"] = {}, item = "itm_a"): RecordBody =>
  ({ item, kind: "subagent", status, ts: 1, run: "run_1", data: { origin: "native", title: "T", ...data } });
const agent = (id: string, state: SubagentState, over: Partial<SubagentItem> = {}): SubagentItem =>
  ({ kind: "subagent", id, state, title: id, body: "", run: "run_1", ...over });

test("a status this build does not know is 状态未知, never 运行中", () => {
  for (const status of ["pending", "running", "waiting"] as const) expect(subagentState(status)).toBe("running");
  expect(subagentState("completed")).toBe("done");
  expect(subagentState("failed")).toBe("failed");
  for (const status of ["cancelled", "interrupted", "declined"] as const) expect(subagentState(status)).toBe("cancelled");
  expect(subagentState("paused-by-a-newer-writer" as RecordBody["status"])).toBe("unknown");
  expect(subagentItem(rec("something-new" as RecordBody["status"])).state).toBe("unknown");
});

test("settled states latch in what is shown: a stale running update cannot revive a finished subagent", () => {
  for (const settled of ["done", "failed", "cancelled"] as const) {
    expect(canReplaceSubagentState(settled, "running")).toBe(false);
    expect(canReplaceSubagentState(settled, "unknown")).toBe(false);
    expect(canReplaceSubagentState(settled, settled)).toBe(true);
  }
  // Only revival is blocked (as the daemon's own guard): one outcome may be rewritten by another.
  expect(canReplaceSubagentState("cancelled", "failed")).toBe(true);
  expect(canReplaceSubagentState("running", "done")).toBe(true);
  expect(canReplaceSubagentState("running", "unknown")).toBe(true);
  // Unknown is not a settled state: it may go on to running, or to an outcome.
  expect(canReplaceSubagentState("unknown", "running")).toBe(true);
  expect(canReplaceSubagentState("unknown", "failed")).toBe(true);

  const held = new Map<string, SubagentItem>();
  const done = agent("a", "done", { body: "ok", endedAt: 9, startedAt: 1 });
  const other = agent("b", "running", { body: "Grep" });
  const first: TimelineItem[] = [done, other, { kind: "user", id: "u", md: "hi" }];
  expect(latchSubagents(held, first)).toBe(first);
  // A stale tick shows the settled version; a card that goes on running goes on updating.
  const next = [agent("a", "running", { body: "Read 12 files", startedAt: 1 }), agent("b", "running", { body: "Edit" }), first[2]!];
  const shown = latchSubagents(held, next);
  expect(shown[0]).toBe(done);
  expect(shown[1]).toBe(next[1]);
  expect(shown[2]).toBe(first[2]);
  // Rewritten with another outcome: shown. A tagged transcript item and other kinds are none of its business.
  const failed = agent("a", "failed", { endedAt: 12 });
  expect(latchSubagents(held, [failed])[0]).toBe(failed);
  const tagged = { ...agent("t", "done"), subagent: "a" } as TimelineItem;
  expect(latchSubagents(held, [tagged, { ...tagged, state: "running" } as TimelineItem])[1]).toMatchObject({ state: "running" });
});

test("a Codex child that was not found and then reports running is running, with what it is doing", () => {
  const native = { provider: "codex", thread: "t" };
  const body = (status: RecordBody["status"], states: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ ...rec(status, { title: "Review", nativeChild: "thr_a", nativeChildren: ["thr_a"], agentsStates: states, ...extra }), native });
  const lost = subagentItem(body("running", { thr_a: { status: "notFound" } }));
  const back = subagentItem(body("running", { thr_a: { status: "running" } }, { lastActivity: "Reading migrations" }));
  expect(lost.state).toBe("unknown");
  expect(back).toMatchObject({ state: "running", body: "Reading migrations" });
  const held = new Map<string, SubagentItem>();
  latchSubagents(held, [lost]);
  expect(latchSubagents(held, [back])[0]).toBe(back);
});

test("a card keeps its role, tokens and run, each only when the record has it", () => {
  const full = subagentItem({ ...rec("completed", { title: "Explore the repo", subagentType: "general-purpose", model: "opus", usage: { total_tokens: 12_400 } }),
    native: { provider: "claude", thread: "t" } });
  expect(full).toMatchObject({ role: "general-purpose", model: "opus", tokens: 12_400, run: "run_1" });
  // The type that names the card is not repeated as its role; a bad token count is none.
  const bare = subagentItem({ ...rec("running", { subagentType: "Explore", title: "" }), run: undefined });
  expect(bare.title).toBe("Explore");
  expect("role" in bare || "run" in bare || "tokens" in bare).toBe(false);
  expect("tokens" in subagentItem(rec("completed", { usage: { total_tokens: -1 } }))).toBe(false);
  expect(subagentFacts(full)).toBe("General purpose · opus · 12.4k tokens");
  expect(subagentFacts(agent("a", "done"))).toBe("");
  expect(subagentFacts(agent("a", "done", { role: "default", tokens: 800 }))).toBe("800 tokens");
  expect(formatTokens(999)).toBe("999");
  expect(formatTokens(1_000)).toBe("1k");
  expect(formatTokens(12_345)).toBe("12.3k");
  expect(formatTokens(2_400_000)).toBe("2.4M");
});

test("siblings of one run fold into one group at the first sibling's place", () => {
  const fold = subagentGrouper();
  const user: TimelineItem = { kind: "user", id: "u", md: "go" };
  const tail: TimelineItem = { kind: "assistant", id: "z", md: "done", streaming: false };
  const a = agent("a", "running"), b = agent("b", "done"), c = agent("c", "running");
  const rows = fold([user, a, b, c, tail]);
  expect(rows.map(row => row.id)).toEqual(["u", "agents:a", "z"]);
  expect(rows[1]).toEqual({ kind: "subagent_group", id: "agents:a", members: ["a", "b", "c"], run: "run_1", receipts: [] });
  // A lone child keeps its own card; so do siblings of another run, and cards with no run to say they are siblings.
  expect(fold([user, a, tail]).map(row => row.id)).toEqual(["u", "a", "z"]);
  expect(fold([a, agent("x", "running", { run: "run_2" })]).map(row => row.id)).toEqual(["a", "x"]);
  const [p, q] = [agent("p", "running"), agent("q", "running")].map(({ run: _, ...rest }) => rest as SubagentItem);
  expect(fold([p, q]).map(row => row.id)).toEqual(["p", "q"]);
  // Something between two siblings keeps them apart; a subagent's own transcript item is not a card.
  expect(fold([a, tail, b]).map(row => row.id)).toEqual(["a", "z", "b"]);
  expect(fold([a, { ...b, subagent: "a" }]).map(row => row.id)).toEqual(["a", "b"]);
  // Two runs side by side are two groups.
  const second = [agent("d", "done", { run: "run_2" }), agent("e", "done", { run: "run_2" })];
  expect(fold([a, b, ...second]).map(row => row.id)).toEqual(["agents:a", "agents:d"]);
});

test("a group keeps its identity while its members are the same, and its id when a sibling joins", () => {
  const fold = subagentGrouper();
  const a = agent("a", "running"), b = agent("b", "running");
  const first = fold([a, b])[0] as SubagentGroupItem;
  // A child changing is not a new group: the row reads its children by id.
  expect(fold([a, agent("b", "done")])[0]).toBe(first);
  const grown = fold([a, b, agent("c", "running")])[0] as SubagentGroupItem;
  expect(grown.id).toBe(first.id);
  expect(grown.members).toEqual(["a", "b", "c"]);
});

test("the headline says started while any child runs and ran after; the verdict is the worst settled outcome", () => {
  const running = summarizeSubagents([agent("a", "running"), agent("b", "running"), agent("c", "done")]);
  expect(running).toMatchObject({ total: 3, working: 2, headline: "启动了 3 个子智能体", verdict: "2 个运行中", alert: null, state: "running" });
  // An outcome already recorded is reported while siblings still run.
  expect(summarizeSubagents([agent("a", "running"), agent("b", "running"), agent("c", "failed")]))
    .toMatchObject({ headline: "启动了 3 个子智能体", verdict: "2 个运行中", alert: "+1 个失败" });
  expect(summarizeSubagents([agent("a", "running"), agent("b", "cancelled")]).alert).toBe("+1 个已取消");
  expect(summarizeSubagents([agent("a", "running"), agent("b", "unknown")]).alert).toBe("+1 个状态未知");
  // failed > cancelled > unknown > done, counted within the worst.
  const settled = (...states: SubagentState[]) => summarizeSubagents(states.map((state, i) => agent(`s${i}`, state)));
  expect(settled("done", "done")).toMatchObject({ headline: "运行了 2 个子智能体", verdict: "全部完成", alert: null, state: "done" });
  expect(settled("done", "unknown", "cancelled", "failed", "failed")).toMatchObject({ verdict: "2 个失败", state: "failed" });
  expect(settled("done", "unknown", "cancelled")).toMatchObject({ verdict: "1 个已取消", state: "cancelled" });
  expect(settled("done", "unknown", "done")).toMatchObject({ verdict: "1 个状态未知", state: "unknown" });
  // An unknown child is never counted as running.
  expect(settled("unknown", "unknown").working).toBe(0);
});

test("the clock needs every start and every end; a missing one omits it instead of measuring to now", () => {
  // Overlapping runs count once, an idle gap between runs does not: 0–10s and 5–20s cover 20s, 100–110s adds 10s.
  const overlap = summarizeSubagents([
    agent("a", "done", { startedAt: 0, endedAt: 10_000 }), agent("b", "done", { startedAt: 5_000, endedAt: 20_000 }),
    agent("c", "done", { startedAt: 100_000, endedAt: 110_000 }),
  ]);
  expect(overlap.settledAt).toBe(110_000);
  expect(overlap.settledAt! - overlap.clockStartedAt!).toBe(30_000);
  // Running children end at now: the clock starts at the earliest of them, less the time settled siblings covered before it.
  const live = summarizeSubagents([agent("a", "done", { startedAt: 0, endedAt: 10_000 }), agent("b", "running", { startedAt: 40_000 })]);
  expect(live.settledAt).toBeNull();
  expect(45_000 - live.clockStartedAt!).toBe(15_000);
  // A settled child with no end, or any child with no start, makes the length unknown.
  expect(summarizeSubagents([agent("a", "done", { startedAt: 0 }), agent("b", "done", { startedAt: 0, endedAt: 5 })]).clockStartedAt).toBeNull();
  expect(summarizeSubagents([agent("a", "running"), agent("b", "running", { startedAt: 5 })]).clockStartedAt).toBeNull();
  expect(summarizeSubagents([agent("a", "done", { durationMs: 5_000 }), agent("b", "done", { durationMs: 5_000 })]).clockStartedAt).toBeNull();
  // An unknown child with no end is unknown too.
  expect(summarizeSubagents([agent("a", "unknown", { startedAt: 0 }), agent("b", "running", { startedAt: 1 })]).clockStartedAt).toBeNull();
});

test("the token total is shown only once no child runs and every child reports its tokens", () => {
  expect(summarizeSubagents([agent("a", "done", { tokens: 8_000 }), agent("b", "done", { tokens: 4_400 })]).tokens).toBe("12.4k tokens");
  // A running child's count is still growing: no total yet.
  expect(summarizeSubagents([agent("a", "done", { tokens: 8_000 }), agent("b", "running", { tokens: 4_400 })]).tokens).toBeNull();
  expect(summarizeSubagents([agent("a", "done", { tokens: 8_000 }), agent("b", "done")]).tokens).toBeNull();
  expect(summarizeSubagents([agent("a", "done"), agent("b", "done")]).tokens).toBeNull();
});

test("children are listed needs-you first, then running, failed and done, each in the record's order", () => {
  const kids = [agent("d1", "done"), agent("f", "failed"), agent("r1", "running"), agent("w", "running"), agent("c", "cancelled"),
    agent("r2", "running"), agent("u", "unknown"), agent("d2", "done")];
  expect(sortSubagents(kids, child => child.id === "w").map(child => child.id)).toEqual(["w", "r1", "r2", "f", "c", "u", "d1", "d2"]);
  expect(sortSubagents([], () => false)).toEqual([]);
});

test("a card's activity is one plain line and a long result is clamped", () => {
  expect(activityLine("运行 `pytest tests/test_sign.py -x`")).toBe("运行 pytest tests/test_sign.py -x");
  expect(activityLine("## Reading\n\n- src/a.ts\n- src/b.ts")).toBe("Reading · src/a.ts · src/b.ts");
  expect(activityLine("  [docs](https://x.test/a)  ")).toBe("docs");
  expect(activityLine("")).toBe("");
  expect(resultNeedsClamp("短结果")).toBe(false);
  expect(resultNeedsClamp("x".repeat(221))).toBe(true);
  expect(resultNeedsClamp("a\nb\nc\nd")).toBe(false);
  expect(resultNeedsClamp("a\nb\nc\nd\ne")).toBe(true);
});
