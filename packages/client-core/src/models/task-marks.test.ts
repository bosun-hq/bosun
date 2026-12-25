import { describe, expect, test } from "bun:test";
import {
  buildWorkTasks,
  DemoDataSource,
  DesktopBridgeDataSource,
  isNotStarted,
  renameTaskGroup,
  setTaskDone,
  setTaskGroup,
  taskGroups,
  workTaskInput,
  type BosunDataSource,
  type BridgeSnapshotPayload,
  type ThreadSummary,
} from "../index.ts";
import { answerChildApproval } from "../child-approval.ts";

const CHAT = "thr_bosun_main";
const tasksOf = (source: BosunDataSource) => buildWorkTasks(workTaskInput(source));

describe("what the person says about a task", () => {
  test("marks and groups work that was only written down, and Threads", async () => {
    const demo = new DemoDataSource();
    const find = (id: string) => tasksOf(demo).find(t => t.id === id)!;
    const ticket = demo.threads().find(t => t.id === CHAT)!.tickets!.find(t => !t.closed)!.id;
    expect(find(ticket)).toMatchObject({ status: "todo", notStarted: true });
    await setTaskGroup(demo, find(ticket), " 发布 ");
    await setTaskDone(demo, find(ticket), true);
    expect(find(ticket)).toMatchObject({ status: "done", group: "发布" });

    const quiet = { ...demo.threads().find(t => t.role !== "project")!, id: "thr_quiet", running: false, badge: null, waiting: [], updatedAt: 100 };
    const statusOf = (more: Partial<ThreadSummary>) =>
      buildWorkTasks({ threads: [{ ...quiet, ...more }], subtasks: [], machines: [], attentionItems: [] })[0]!.status;
    expect(statusOf({})).toBe("done");
    expect(statusOf({ workStatus: { value: "review", at: 200 } })).toBe("review");
    // A result that came after the mark is something new to look at.
    expect(statusOf({ badge: "new_result", workStatus: { value: "done", at: 200 } })).toBe("done");
    expect(statusOf({ badge: "new_result", workStatus: { value: "done", at: 50 } })).toBe("review");
    expect(statusOf({ running: true, workStatus: { value: "done", at: 200 } })).toBe("running");

    await renameTaskGroup(demo, tasksOf(demo), "发布", "v2");
    expect(taskGroups(tasksOf(demo))).toEqual(["v2"]);
    await setTaskGroup(demo, find(ticket), null);
    expect(find(ticket)).toMatchObject({ status: "done" });
    expect(find(ticket).group).toBeUndefined();
    demo.close();
  });

  test("tells a Thread that nobody started from a conversation", () => {
    const demo = new DemoDataSource();
    const [thread] = demo.threads().filter(t => t.role !== "project" && !t.parentThreadId);
    expect(isNotStarted(thread!)).toBe(false);
    const { lastPreview: _, ...bare } = thread!;
    expect(isNotStarted({ ...bare, running: false, badge: null, waiting: [], messageCount: 0, earlier: [] })).toBe(true);
    demo.close();
  });
});

test("the desktop app keeps marks, groups and tickets in the same synced fields, and names the profile of a request", async () => {
  const sent: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/api/desktop/action") sent.push((await req.json()) as Record<string, unknown>);
      return Response.json({ ok: true, outcome: {} });
    },
  });
  const summary = {
    id: "thr_1", title: "Main", machineId: "dev_1", machineName: "Mac", projectName: "app", runtime: "claude", model: "",
    permissionMode: "auto_edit", workspaceMode: "project", badge: "done", unreadCount: 0, pendingAttentionCount: 0,
    pinned: false, archived: false, preview: "", updatedAtMs: 1,
  };
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: `http://127.0.0.1:${server.port}`, token: "tok", client: "bosun-desktop" },
    {
      state: {
        connectionState: { kind: "reconnecting" },
        authState: { kind: "signed_in", account_id: "acc_1", device_id: "dev_c", email: "a@b.test" },
        settings: { relayUrl: "wss://relay.test/v0/ws" },
        machines: [], projects: [], threads: [summary], attention: [], subtasks: [],
      },
      threadDetails: {
        thr_1: {
          summary, isRunning: false, queuedMessages: [],
          timeline: [{
            kind: "approval_request", id: "itm_1", request_id: "apr_1", title: "spawn_tasks", reason: "", approval_type: "tool",
            status: "pending", bind: "bind_1", profile: "agy_native_default", ts_ms: 1,
          }],
        },
      },
    } as unknown as BridgeSnapshotPayload,
  );
  try {
    expect(bridge.thread("thr_1")!.items[0]).toMatchObject({ kind: "approval", profile: "agy_native_default" });
    await bridge.setThreadWorkStatus("thr_1", "done");
    await bridge.setThreadGroup("thr_1", "发布");
    await bridge.setTicketMark("thr_1", "tkt_1", { done: true, group: null });
    await bridge.saveTicket("thr_1", { id: "tkt_1", rev: 0, title: "导出", text: "" });
    await bridge.reconnect();
    expect(sent).toEqual([
      { kind: "changeTask", threadId: "thr_1", change: { type: "workStatus", value: "done" } },
      { kind: "changeTask", threadId: "thr_1", change: { type: "group", name: "发布" } },
      { kind: "changeTask", threadId: "thr_1", change: { type: "ticketMark", ticket: "tkt_1", done: true, group: null } },
      { kind: "changeTask", threadId: "thr_1", change: { type: "saveTicket", ticket: "tkt_1", rev: 0, title: "导出", text: "" } },
      { kind: "connectLiveRelay", relayUrl: "wss://relay.test/v0/ws" },
    ]);
  } finally {
    bridge.close();
    server.stop(true);
  }
});

test("a waiting subtask is answered in its own Thread", async () => {
  const answered: unknown[][] = [];
  const source = {
    thread: (id: string) => (id === "thr_child" ? { items: [{ kind: "approval", id: "apr_9", state: "pending" }] } : undefined),
    approve: async (...args: unknown[]) => void answered.push(args),
  } as unknown as BosunDataSource;
  const task = { id: "tsk_1", childThreadId: "thr_child" } as Parameters<typeof answerChildApproval>[1];
  await answerChildApproval(source, task, "approve_once");
  expect(answered).toEqual([["thr_child", "apr_9", "approve_once"]]);
  await expect(answerChildApproval(source, { ...task, childThreadId: "thr_other" }, "decline")).rejects.toThrow("请打开子任务");
});
