import { describe, expect, it } from "bun:test";
import {
  buildProjectHomes,
  buildThreadChains,
  buildWorkTasks,
  isThreadHandedOver,
  threadHistory,
  type Machine,
  type SubtaskItem,
  type ThreadSummary,
} from "../index.ts";

function thread(id: string, extra: Partial<ThreadSummary> = {}, machineId = "a", projectId = `prj_${machineId}`): ThreadSummary {
  return {
    id,
    title: id,
    location: {
      machineId, machineName: machineId, runtimeId: "codex", runtime: "Codex", project: "app", projectId, path: "",
      branch: "main", workspaceMode: "worktree", model: "", permissionMode: "auto_edit",
    },
    updatedAt: 100,
    badge: null,
    unread: 0,
    messageCount: 1,
    waiting: [],
    running: false,
    ...extra,
  };
}

const machine = (id: string, remote?: string): Machine => ({
  id, name: id, os: "Linux", online: true, lastSeen: "", runtimes: [],
  projects: [{ id: `prj_${id}`, name: "app", path: "", ...(remote ? { remote } : {}) }],
});

const ids = (threads: readonly ThreadSummary[]) => threads.map(t => t.id);
const moved = (to: string) => ({ move: { state: "moved" as const, to } });

describe("buildThreadChains", () => {
  it("follows the writer's record first, then what a device signed, and never the claim of the new thread", () => {
    const x = thread("x", { continues: "old" }, "b");
    const y = thread("y", { continues: "old" }, "c");
    expect(ids(buildThreadChains([thread("old"), x, y]).heads)).toEqual(["old", "x", "y"]);
    expect(ids(buildThreadChains([thread("old", { movedTo: "y" }), x, y]).heads)).toEqual(["x", "y"]);
    const both = buildThreadChains([thread("old", { movedTo: "y", ...moved("x") }), x, y]);
    expect(both.current("old")).toBe("x");
    // The one that was not chosen stays as a thread of its own.
    expect(both.heads.map(t => [t.id, ids(t.earlier ?? [])])).toEqual([["x", ["old"]], ["y", []]]);
  });

  it("treats a cancelled or unfinished move as no move", () => {
    const next = thread("next", { continues: "old" }, "b");
    for (const state of ["moving", "cancelled"] as const) {
      const old = thread("old", { move: { state, to: "next" } });
      expect(buildThreadChains([old, next]).current("old")).toBe("old");
      expect(isThreadHandedOver(old)).toBe(state === "moving");
    }
  });

  it("joins several moves, and starts from the first thread it can read", () => {
    const [one, two, three] = [thread("1", moved("2")), thread("2", { continues: "1", ...moved("3") }), thread("3", { continues: "2" })];
    const all = buildThreadChains([three, one, two]);
    expect(all.heads.map(t => [t.id, ids(t.earlier!)])).toEqual([["3", ["1", "2"]]]);
    expect(all.members("1")).toEqual(["1", "2", "3"]);
    const gap = buildThreadChains([one, three]);
    expect(ids(gap.heads)).toEqual(["1", "3"]);
    expect(gap.current("1")).toBe("1");
  });

  it("opens a ring after its newest thread, the same way in any order", () => {
    const ring = [thread("1", { createdAt: 1, ...moved("2") }), thread("2", { createdAt: 3, ...moved("3") }), thread("3", { createdAt: 2, ...moved("1") })];
    for (const order of [ring, [...ring].reverse(), [ring[1]!, ring[0]!, ring[2]!]]) {
      expect(buildThreadChains(order).heads.map(t => [t.id, ids(t.earlier!)])).toEqual([["2", ["3", "1"]]]);
    }
    expect(ids(buildThreadChains([thread("1", moved("1"))]).heads)).toEqual(["1"]);
  });

  it("drops the whole chain once the thread that carries on is deleted", () => {
    const old = thread("old", moved("new"));
    expect(ids(buildThreadChains([old]).heads)).toEqual(["old"]);
    expect(buildThreadChains([old], id => id === "new").heads).toEqual([]);
  });

  it("shows the old project context until the new main chat has its own", () => {
    const context = { rev: 4, goal: "g", rules: "r", decisions: [] };
    const old = thread("old", { role: "project", projectContext: context, ...moved("new") });
    const next = thread("new", { role: "project", continues: "old" }, "b");
    // Saving starts from the version of the new chat, which has none yet.
    expect(buildThreadChains([old, next]).heads[0]!.projectContext).toEqual({ ...context, rev: 0 });
    const own = { ...context, rev: 1, goal: "new" };
    expect(buildThreadChains([old, { ...next, projectContext: own }]).heads[0]!.projectContext).toEqual(own);
  });
});

describe("chains in projects and tasks", () => {
  it("keeps the project, its place and its threads when the main chat moves", () => {
    const old = thread("chat", { role: "project", createdAt: 1, ...moved("chat2") });
    const next = thread("chat2", { role: "project", continues: "chat", createdAt: 9 }, "b");
    // Created between the two. The chat that moved is still the older one.
    const rival = thread("rival", { role: "project", createdAt: 5 });
    const member = thread("t", { homeThreadId: "chat" }, "c");
    const { heads } = buildThreadChains([old, next, rival, member]);
    // Without a remote, the directory on the other machine would otherwise count as another project.
    const machines = [machine("a"), machine("b"), machine("c")];
    const homes = buildProjectHomes(machines, heads);
    const home = homes.ofThread("t")!;
    expect(home.chat!.id).toBe("chat2");
    expect(home.key).toBe(buildProjectHomes(machines, [old]).ofChat("chat")!.key);
    expect(homes.ofChat("chat")?.key).toBe(home.key);
    expect(homes.ofThread("chat")?.key).toBe(home.key);
  });

  it("lists a chain once and gives it the subtasks of the older thread", () => {
    const { heads } = buildThreadChains([
      thread("old", { ...moved("new"), badge: "waiting_approval" }),
      thread("new", { continues: "old" }, "b"),
    ]);
    const subtask: SubtaskItem = {
      kind: "subtask", id: "s", parentThreadId: "old", parentThreadTitle: "old", title: "s", machine: "a", machineOnline: true,
      runtime: "Codex", permissionMode: "auto_edit", state: "done", summary: "", updatedAt: 1, ts: 1,
    };
    const tasks = buildWorkTasks({
      threads: heads, subtasks: [subtask], machines: [], attentionItems: [],
      openedPullRequests: new Map([["old", [{ repo: "a/b", number: 1, url: "https://github.com/a/b/pull/1" }]]]),
    });
    expect(tasks.map(t => [t.id, t.threadId, t.parentTitle, t.pullRequests.length])).toEqual([
      ["new", "new", undefined, 1],
      ["s", "new", "new", 0],
    ]);
  });
});

describe("threadHistory", () => {
  const user = (md: string) => ({ kind: "user", md });
  const assistant = (md: string) => ({ kind: "assistant", md });
  const bytes = (text: string) => new TextEncoder().encode(text).length;

  it("holds what was said across the chain, and the result", () => {
    expect(threadHistory([
      { summary: { result: { summary: "stale", ts: 1 } }, items: [user("a"), { kind: "reasoning", md: "secret" }] },
      { summary: { result: { summary: "done", ts: 2 } }, items: [assistant("b"), assistant(" ")] },
    ])).toBe("User:\na\n\nAssistant:\nb\n\nResult:\ndone");
    expect(threadHistory([])).toBe("");
  });

  it("keeps the newest messages within 32 KiB, also of text that takes several bytes a character", () => {
    const items = Array.from({ length: 40 }, (_, i) => user(`${i}:${"线".repeat(999)}`));
    const text = threadHistory([{ summary: { result: { summary: "果".repeat(20_000), ts: 1 } }, items }]);
    expect(bytes(text)).toBeLessThanOrEqual(32 * 1024);
    expect(bytes(text)).toBeGreaterThan(31 * 1024);
    expect(text).toContain("39:线");
    expect(text).not.toContain("\n0:线");
    expect(text).not.toContain("\uFFFD");
    const single = threadHistory([{ summary: {}, items: [assistant("🙂".repeat(20_000))] }]);
    expect(single.startsWith("Assistant:\n…🙂")).toBe(true);
    expect(bytes(single)).toBeLessThanOrEqual(32 * 1024);
  });
});
