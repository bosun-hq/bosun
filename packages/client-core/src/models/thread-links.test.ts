import { describe, expect, it } from "bun:test";
import { buildThreadChains, linkCard, linkedThreads, linkHalves, mergeThreadLinks, readThreadLinks, type ThreadSummary } from "../index.ts";

function thread(id: string, extra: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    title: id,
    location: {
      machineId: "a", machineName: "a", runtimeId: "codex", runtime: "Codex", project: "app", projectId: "prj_a", path: "",
      branch: "main", workspaceMode: "worktree", model: "", permissionMode: "auto_edit",
    },
    updatedAt: 100, badge: null, unread: 0, messageCount: 1, waiting: [], running: false,
    ...extra,
  };
}

const linked = (threads: ThreadSummary[], id: string) => linkedThreads(threads, id).map(t => t.id);

describe("linkedThreads", () => {
  it("shows a link on both sides, also when only one side recorded it", () => {
    const threads = [thread("x", { links: [{ thread: "y", at: 1 }] }), thread("y"), thread("z")];
    expect(["x", "y", "z"].map(id => linked(threads, id))).toEqual([["y"], ["x"], []]);
  });

  it("follows the newest change of the two sides", () => {
    const x = thread("x", { links: [{ thread: "y", at: 1 }] });
    const removed = [x, thread("y", { links: [{ thread: "x", at: 2, removed: true }] })];
    expect(linked(removed, "x")).toEqual([]);
    const back = [x, thread("y", { links: [{ thread: "x", at: 1, removed: true }] })];
    expect(linked(back, "y")).toEqual(["x"]);
  });

  it("follows a thread that moved, from either ID, and ignores one that is gone", () => {
    const old = thread("old", { links: [{ thread: "x", at: 1 }], movedTo: "new" });
    const { heads } = buildThreadChains([old, thread("new", { continues: "old" }), thread("x", { links: [{ thread: "gone", at: 3 }] })]);
    expect(linked(heads, "x")).toEqual(["new"]);
    expect([linked(heads, "new"), linked(heads, "old")]).toEqual([["x"], ["x"]]);
  });
});

describe("linkHalves", () => {
  it("gives each side its own half, later than what is known", () => {
    const threads = [thread("x", { links: [{ thread: "y", at: 900 }] }), thread("y")];
    expect(linkHalves(threads, "x", "y", false, 5).map(h => [h.on.id, h.links])).toEqual([
      ["x", [{ thread: "y", at: 901, removed: true }]],
      ["y", [{ thread: "x", at: 901, removed: true }]],
    ]);
    expect(linkHalves(threads, "x", "x", true, 5)).toEqual([]);
  });

  it("replaces an entry that names the thread before it moved", () => {
    const x = thread("x", { links: [{ thread: "old", at: 1 }] });
    const { heads } = buildThreadChains([thread("old", { movedTo: "new" }), thread("new", { continues: "old" }), x]);
    const halves = linkHalves(heads, "new", "x", false, 5);
    expect(halves.find(h => h.on.id === "x")!.links).toEqual([
      { thread: "new", at: 5, removed: true }, { thread: "old", at: 5, removed: true },
    ]);
    const after = heads.map(t => ({ ...t, links: mergeThreadLinks(t.links ?? [], halves.find(h => h.on.id === t.id)?.links ?? []) }));
    expect(linked(after, "x")).toEqual([]);
  });
});

it("reads only valid entries", () => {
  expect(readThreadLinks({ links: [{ thread: "x", at: 1 }, { thread: 2, at: 1 }, null, { thread: "y", at: 2, removed: true }] }))
    .toEqual([{ thread: "x", at: 1 }, { thread: "y", at: 2, removed: true }]);
  expect(readThreadLinks(undefined)).toEqual([]);
});

it("tells the other side the state and the conclusion", () => {
  expect(linkCard(thread("x", { messageCount: 0 }))).toEqual({ title: "x", state: "not_started" });
  const done = thread("x", { result: { summary: "修好了", ts: 1 } });
  expect(linkCard(done)).toEqual({ title: "x", state: "finished", summary: "修好了" });
  expect(linkCard({ ...done, running: true }).state).toBe("in_progress");
});
