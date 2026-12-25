import { describe, expect, it } from "bun:test";
import {
  briefHeadline,
  buildThreadChains,
  buildWorkTasks,
  canHaveBrief,
  diffTexts,
  openTickets,
  readProjectTicket,
  withTicket,
  type ProjectTicket,
  type ThreadSummary,
} from "../index.ts";

function thread(id: string, extra: Partial<ThreadSummary> = {}, machineId = "a"): ThreadSummary {
  return {
    id,
    title: id,
    location: {
      machineId, machineName: machineId, runtimeId: "codex", runtime: "Codex", project: "app", projectId: `prj_${machineId}`,
      path: "", branch: "main", workspaceMode: "worktree", model: "", permissionMode: "auto_edit",
    },
    updatedAt: 100, badge: null, unread: 0, messageCount: 1, waiting: [], running: false,
    ...extra,
  };
}

const ticket = (id: string, extra: Partial<ProjectTicket> = {}): ProjectTicket => ({
  id, rev: 1, title: id, text: "", by: "user", createdAt: 1, updatedAt: 1, closed: false, ...extra,
});
const ids = (tickets: ProjectTicket[] = []) => tickets.map(t => t.id);

describe("diffTexts", () => {
  const lines = (a: string, b: string) => diffTexts("x", a, b).lines.map(l => `${{ add: "+", del: "-", context: " ", hunk: "" }[l.type]}${l.text}`);

  it("shows changed lines with a little of what is around them", () => {
    expect(lines("1\n2\n3\n4\n5\n6\n7\n8", "1\n2\n3\n4\n5\n6\nseven\n8\n9")).toEqual([" 5", " 6", "-7", "+seven", " 8", "+9"]);
    expect(diffTexts("x", "a\nb", "a\nc\nb")).toMatchObject({ added: 1, removed: 0 });
    expect(diffTexts("x", "a\nb", "a\nc\nb").lines.map(l => [l.oldLine, l.newLine])).toEqual([[1, 1], [undefined, 2], [2, 3]]);
  });

  it("handles empty, equal and very long texts", () => {
    expect(lines("", "a\n")).toEqual(["+a"]);
    expect(lines("a", "")).toEqual(["-a"]);
    expect(lines("a", "a")).toEqual([]);
    const long = (mark: string) => Array.from({ length: 1500 }, (_, i) => `${mark}${i}`).join("\n");
    expect(diffTexts("x", long("a"), long("b"))).toMatchObject({ added: 1500, removed: 1500 });
  });
});

describe("briefs", () => {
  it("are named by their first sentence", () => {
    expect(briefHeadline("## 目标\n\n- [ ] 改用 `gcm`\n")).toBe("改用 gcm");
    expect(briefHeadline("# 只有标题")).toBe("只有标题");
    expect(briefHeadline("\n\n")).toBe("");
  });

  it("belong to Threads of a project with a main chat", () => {
    const chat = thread("new", { role: "project", earlier: [{ id: "old" } as never] });
    expect(canHaveBrief(thread("t", { homeThreadId: "new" }), [chat])).toBe(true);
    expect(canHaveBrief(thread("t", { parentThreadId: "old" }), [chat])).toBe(true);
    expect(canHaveBrief(thread("t", { parentThreadId: "other" }), [chat])).toBe(false);
    expect(canHaveBrief(chat, [chat])).toBe(false);
  });

  it("stay with a Thread that moved until the new machine has its own", () => {
    const brief = { rev: 4, text: "做这个", by: "agent" as const, ts: 1 };
    const moved = (extra: Partial<ThreadSummary> = {}) =>
      buildThreadChains([thread("old", { brief, move: { state: "moved", to: "new" } }), thread("new", { continues: "old", ...extra }, "b")]).heads[0]!;
    expect(moved().brief).toEqual({ ...brief, rev: 0 });
    expect(moved({ brief: { ...brief, rev: 1, text: "改过" } }).brief).toMatchObject({ rev: 1, text: "改过" });
  });
});

describe("tickets", () => {
  it("are read only when complete, and an older version never replaces a newer one", () => {
    expect(readProjectTicket({ id: "t", rev: 1, title: " " }, 5)).toBeUndefined();
    expect(readProjectTicket({ id: "t", rev: 1, title: "x", state: "someday" }, 5)).toMatchObject({ closed: true, createdAt: 5 });
    const newer = [ticket("t", { rev: 3 })];
    expect(withTicket(newer, ticket("t", { rev: 2 }))).toEqual(newer);
  });

  it("leave the list when closed, or when a Thread names them", () => {
    const chat = thread("chat", { role: "project", tickets: [ticket("a"), ticket("b", { createdAt: 2 }), ticket("c", { closed: true }), ticket("d", { createdAt: 3 })] });
    expect(ids(openTickets(chat, [chat, thread("t", { ticketId: "d" })]))).toEqual(["b", "a"]);
    const tasks = buildWorkTasks({ threads: [chat], subtasks: [], attentionItems: [], machines: [] });
    expect(tasks.filter(t => t.ticket).map(t => [t.id, t.status, t.threadId])).toEqual([["d", "todo", "chat"], ["b", "todo", "chat"], ["a", "todo", "chat"]]);
  });

  it("move with the main chat, and one closed there does not come back", () => {
    const old = thread("old", { role: "project", move: { state: "moved", to: "new" }, tickets: [ticket("a", { rev: 3 }), ticket("b"), ticket("c", { closed: true })] });
    const head = (tickets?: ProjectTicket[]) =>
      buildThreadChains([old, thread("new", { role: "project", continues: "old", ...(tickets ? { tickets } : {}) }, "b")]).heads[0]!;
    expect(head().tickets).toEqual([ticket("a", { rev: 0 }), ticket("b", { rev: 0 })]);
    const now = head([ticket("a", { rev: 2, closed: true })]);
    expect(ids(openTickets(now, [now]))).toEqual(["b"]);
  });
});
