// "下一个等你处理的事项" (apps/client/src/data/waiting-order.ts): approvals and questions first, then plan reviews, then the
// rest; oldest first inside a kind; repeated presses walk the list and wrap, and a list that changed between presses goes
// on after the item shown last. Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import { attention } from "../../apps/client/src/data/pending-approvals";
import type { ThreadSummary } from "../../apps/client/src/data/types";
import { firstWaitingItem, markOf, nextWaiting, waitingOrder, waitingRank, type WaitingEntry } from "../../apps/client/src/data/waiting-order";

const entry = (key: string, kind: string, since: number): WaitingEntry => ({ pendingKey: key, kind, since });
const keys = (list: readonly WaitingEntry[]) => list.map((e) => e.pendingKey);

/** Presses the key `n` times over a list that may change before each press; returns the keys shown. */
function walk(lists: readonly (readonly WaitingEntry[])[]): string[] {
  let mark: ReturnType<typeof markOf> | null = null;
  const shown: string[] = [];
  for (const list of lists) {
    const next = nextWaiting(list, mark);
    if (!next) { shown.push("-"); continue; }
    mark = markOf(next);
    shown.push(next.pendingKey);
  }
  return shown;
}

describe("order", () => {
  test("approvals and questions first, then plans, then the rest; oldest first inside a kind", () => {
    const list = [
      entry("secret-old", "secret", 1), entry("plan-new", "plan", 50), entry("approval-new", "approval", 40),
      entry("plan-old", "plan", 5), entry("question-mid", "question", 20), entry("reply-old", "reply", 2), entry("approval-old", "approval", 30),
    ];
    expect(keys(waitingOrder(list))).toEqual(["reply-old", "question-mid", "approval-old", "approval-new", "plan-old", "plan-new", "secret-old"]);
    expect(waitingRank("approval")).toBe(waitingRank("question"));
    expect(waitingRank("question")).toBeLessThan(waitingRank("plan"));
    expect(waitingRank("plan")).toBeLessThan(waitingRank("secret"));
  });

  test("equal times keep one order, by key", () => {
    expect(keys(waitingOrder([entry("b", "approval", 1), entry("a", "approval", 1)]))).toEqual(["a", "b"]);
  });
});

describe("walk", () => {
  const list = [entry("a1", "approval", 10), entry("p1", "plan", 1), entry("q1", "question", 20)];

  test("repeated presses go through the list in order and wrap", () => {
    expect(walk([list, list, list, list])).toEqual(["a1", "q1", "p1", "a1"]);
  });

  test("nothing waiting: nothing happens", () => {
    expect(nextWaiting([], null)).toBeUndefined();
    expect(walk([[], list])).toEqual(["-", "a1"]);
  });

  test("a single item is shown again on every press", () => {
    expect(walk([[list[0]!], [list[0]!]])).toEqual(["a1", "a1"]);
  });

  test("the item shown last was answered: the walk goes on with the one after it, not from the top", () => {
    const afterAnswer = list.filter((e) => e.pendingKey !== "q1");
    // a1, then q1; q1 is answered; the next press shows p1 (after q1), not a1.
    expect(walk([list, list, afterAnswer])).toEqual(["a1", "q1", "p1"]);
  });

  test("a new item that sorts before the last one does not restart the walk; one after it comes next", () => {
    const withEarlier = [...list, entry("a0", "approval", 5)];
    expect(walk([list, withEarlier])).toEqual(["a1", "q1"]);
    const withLater = [...list, entry("a2", "approval", 15)];
    expect(walk([list, withLater])).toEqual(["a1", "a2"]);
  });

  test("the last one shown was the last in order and is gone: wraps to the first", () => {
    expect(walk([list, list, list, list.filter((e) => e.pendingKey !== "p1")])).toEqual(["a1", "q1", "p1", "a1"]);
  });
});

describe("the card that takes the focus", () => {
  type Item = { id: string; kind: string; state?: string; subagent?: string };
  test("the thread's most urgent waiting card, the earliest of its kind; decided cards and subagents' cards are skipped", () => {
    const mixed: Item[] = [
      { id: "plan", kind: "plan_review", state: "waiting" },
      { id: "done", kind: "approval", state: "approved" },
      { id: "sub", kind: "approval", state: "pending", subagent: "sa_1" },
      { id: "ap1", kind: "approval", state: "pending" },
      { id: "q1", kind: "question", state: "waiting" },
    ];
    expect(firstWaitingItem(mixed)).toBe("ap1");
    const later: Item[] = [
      { id: "secret", kind: "secret", state: "waiting" },
      { id: "plan", kind: "plan_review", state: "waiting" },
    ];
    expect(firstWaitingItem(later)).toBe("plan");
    expect(firstWaitingItem([{ id: "u", kind: "user" }])).toBeUndefined();
  });
});

describe("等你处理 entries carry what the walk needs", () => {
  const thread = (id: string, waiting: ThreadSummary["waiting"], updatedAt: number): ThreadSummary => ({
    id, title: id, location: { machineId: "dev_mac", runtime: "claude" }, updatedAt, badge: null, messageCount: 0,
    waiting, subtasks: [],
  } as unknown as ThreadSummary);

  test("each row has its stable key, its most urgent kind and since when it waits", () => {
    const rows = attention([thread("t_plan", ["plan"], 5), thread("t_both", ["secret", "approval"], 9)], (id) => id);
    const byThread = Object.fromEntries(rows.map((row) => [row.threadId, row]));
    expect(byThread.t_plan).toMatchObject({ pendingKey: "thread:t_plan", kind: "plan", since: 5 });
    expect(byThread.t_both).toMatchObject({ pendingKey: "thread:t_both", kind: "approval", since: 9 });
    // The newer approval still comes before the older plan.
    expect(keys(waitingOrder(rows))).toEqual(["thread:t_both", "thread:t_plan"]);
  });
});
