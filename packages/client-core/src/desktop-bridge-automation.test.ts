import { afterEach, expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./index.ts";

let bridge: DesktopBridgeDataSource;
afterEach(() => bridge.close());

/** The desktop app's side, with one machine that keeps a plan and the webhooks. */
function open(subtasks: Record<string, unknown>[] = [], attention: Record<string, unknown>[] = []) {
  const actions: Record<string, any>[] = [];
  const webhooks: Record<string, unknown>[] = [];
  const snapshot = (): any => ({
    state: {
      connectionState: "connected",
      authState: { accountId: "acc_desk", deviceId: "dev_desk" },
      machines: [{ id: "dev_a", name: "Studio", platform: "linux", online: true, isLocal: true, lastSeenMs: 1, runtimes: [] }],
      projects: [], subtasks, attention,
      threads: [{
        id: "thr_a", title: "接口性能", machineId: "dev_a", machineName: "Studio", projectName: "bosun", runtime: "claude", permissionMode: "auto_edit",
        workspaceMode: "local", branch: "", badge: "done", unreadCount: 0, pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 1,
      }],
      usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
    },
    threadDetails: {},
  });
  const answer = (command: Record<string, any>): Record<string, unknown> => {
    switch (command.op) {
      case "plan_lifecycle_list": return { plans: [{ id: "plan_1", threadId: "thr_a", title: "拆分接口", state: "active", steps: [], updatedAt: 1 }] };
      case "webhook_list": return { webhooks };
      case "webhook_create": {
        const webhook = { id: "whb_1", threadId: command.thread, name: command.name, enabled: true, createdAt: 1 };
        webhooks.push(webhook);
        return { webhook };
      }
      default: return { wakes: [], decisions: [], watches: [], sessions: [] };
    }
  };
  bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", artifactExternalBrowser: false },
    snapshot(),
    {
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        if (!init?.body) return new Response("{}", { status: 404 });
        const parsed = JSON.parse(init.body);
        const action = parsed.action ?? parsed;
        actions.push(action);
        const outcome = action.kind === "changeMachine" ? { answer: answer(action.command) } : {};
        return Response.json({ ok: true, outcome, snapshot: snapshot() });
      }) as never,
    },
  );
  return actions;
}

test("the desktop app shows the plans of a machine and creates a webhook there", async () => {
  const actions = open();
  await bridge.refreshAutomation!();
  expect(bridge.planLifecycles!().map(plan => plan.id)).toEqual(["plan_1"]);
  expect(bridge.webhookBindings!()).toEqual([]);

  await bridge.createWebhook!({ machineId: "dev_a", threadId: "thr_a", name: "CI", secret: "0123456789abcdef", allowedEvents: ["push"] });
  expect(actions.at(-1)).toMatchObject({ kind: "changeMachine", machineId: "dev_a", command: { op: "webhook_create", thread: "thr_a", name: "CI" } });
  expect(bridge.webhookBindings!().map(webhook => webhook.name)).toEqual(["CI"]);
});

test("a question of a subtask keeps its options, counts as a question, and is answered by its id", async () => {
  const actions = open(
    [{
      id: "tsk_1", threadId: "thr_a", title: "选缓存", status: "waiting_input", machineId: "dev_a", machineName: "Studio", runtime: "codex", summary: "",
      blockingReason: "用哪个缓存？", openQuestion: { id: "q_1", options: ["Redis", "内存"] }, updatedAtMs: 1,
    }],
    [{ id: "att_1", threadId: "thr_a", threadTitle: "接口性能", machineName: "Studio", kind: "subtask_input", requestId: "tsk_1", title: "用哪个缓存？", subtitle: "", createdAtMs: 1 }],
  );
  expect(bridge.subtasks()[0]).toMatchObject({ pendingPrompt: "用哪个缓存？", question: { id: "q_1", options: ["Redis", "内存"] } });
  expect(bridge.attentionItems().map(item => item.kind)).toEqual(["question"]);
  await bridge.replyToSubtask("tsk_1", "Redis", "q_1");
  expect(actions.at(-1)).toMatchObject({ kind: "replySubtask", subtaskId: "tsk_1", text: "Redis", question: "q_1" });
});
