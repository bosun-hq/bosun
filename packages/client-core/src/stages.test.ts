import { afterEach, expect, test } from "bun:test";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";
import { buildWorkTasks, DemoDataSource, DesktopBridgeDataSource, integrateCommand, readStageFields, workTaskInput, type SubtaskItem } from "./index.ts";

afterEach(closeSessions);

const HEAD = "7d1e0c4b9a52f3680e4c1d7b2a95f8e36c0b4d71";
const BASE = "b40f6a2d81c97e5530af2b6c4d18e9073f5a6c22";
const TARGET = "refs/heads/bosun/thr_1";
const INTEGRATION = {
  state: "confirm", level: "each", head: HEAD, target: TARGET, base: BASE, files: [{ path: "src/a.ts", added: 3, removed: 1 }],
  fileCount: 1, added: 3, removed: 1, review: { task: "tsk_2", verdict: "pass", summary: "可以合并", findings: [] },
};
const SHOWN = { ...INTEGRATION, review: { task: "tsk_2", verdict: "pass", summary: "可以合并" } };
const about = (thread: string) => ({ op: "task_integrate", thread, task: "tsk_1", attempt: "tsk_1.a1", origin: "user" });

test("a decision signs the commit and the branch that the card shows, and only a capable machine offers the levels", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({});
  await until(() => session.machines().some(m => m.id === h.machine.device));
  expect(session.stageLevel(h.thread)).toBeUndefined();
  h.announce({ taskIntegration: true });
  await until(() => session.stageLevel(h.thread) !== undefined);
  expect(session.stageLevel(h.thread)).toBe("merge");

  const card = (task: string, extra: Wire) => h.publish({
    item: `itm_${task}`, kind: "task", ts: 1, status: "completed",
    data: { task, attempt: `${task}.a1`, title: "", state: "done", target: { machine: h.machine.device, runtime: "claude" }, ...extra },
  });
  card("tsk_1", { integration: INTEGRATION });
  h.publish({ item: "itm_tsk_3", kind: "task", ts: 1, status: "pending", data: {
    task: "tsk_3", attempt: "tsk_3.a1", title: "", state: "queued", target: { machine: h.machine.device, runtime: "claude" }, dependsOn: ["tsk_1"], held: true, reason: "sending_commits",
    queue: { reason: "fan_out", position: 1, limit: 4 },
  } });
  await until(() => session.subtasks().length === 2);
  const find = (id: string) => session.subtasks().find(s => s.id === id);
  expect(find("tsk_1")!.integration).toEqual(SHOWN as never);
  expect(find("tsk_3")).toMatchObject({ held: true, dependsOn: ["tsk_1"], currentAction: "正在把起点的提交发给目标机器" });

  const sent: Wire[] = [];
  let refuse = false;
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    sent.push(body);
    h.reply(envelope, refuse ? { outcome: "rejected", reason: "stale" } : { outcome: "accepted", disposition: "applied", thread: h.thread });
  });
  await session.integrateSubtask("tsk_1", { action: "merge" });
  await session.integrateSubtask("tsk_1", { action: "return", reason: " 补上测试 " });
  await session.integrateSubtask("tsk_3", { action: "start" });
  await session.setStageLevel(h.thread, "auto");
  expect(sent).toEqual([
    { ...about(h.thread), action: "merge", head: HEAD, target: TARGET },
    { ...about(h.thread), action: "return", head: HEAD, target: TARGET, reason: "补上测试" },
    { ...about(h.thread), task: "tsk_3", attempt: "tsk_3.a1", action: "start" },
    { op: "task_stages_set", thread: h.thread, level: "auto", origin: "user" },
  ]);
  await expect(session.integrateSubtask("tsk_3", { action: "merge" })).rejects.toMatchObject({ code: "stale" });
  expect(sent).toHaveLength(4);
  refuse = true;
  await expect(session.integrateSubtask("tsk_1", { action: "merge" })).rejects.toThrow("提交或分支刚刚变过");
});

test("the desktop app shows the same stages and hands over the same commands", async () => {
  const actions: Wire[] = [];
  const thread = { id: "thr_1", title: "", machineId: "dev_a", machineName: "A", runtime: "claude", permissionMode: "auto_edit", updatedAtMs: 1, stages: "each" };
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "tok_test", client: "bosun-desktop", accountSettings: true },
    {
      state: {
        connectionState: "connected", authState: { accountId: "acc", deviceId: "dev" }, projects: [], threads: [thread], attention: [], settings: {},
        machines: [{ id: "dev_a", name: "A", platform: "linux", online: true, lastSeenMs: 1, runtimes: [], reported: { taskIntegration: true } }],
        subtasks: [{
          id: "tsk_1", threadId: "thr_1", threadTitle: "", title: "", machineId: "dev_a", runtime: "claude", status: "completed", attemptId: "tsk_1.a1",
          updatedAtMs: 1, offers: { integration: INTEGRATION, reviews: "tsk_0", held: true, ts: 1 },
        }],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {},
    } as never,
    { fetchImpl: async (_, init) => { actions.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, outcome: { kind: "subtaskMoved", handoff: null } }); } },
  );
  expect(bridge.subtasks()[0]).toMatchObject({ integration: SHOWN, reviews: "tsk_0", held: true });
  expect(bridge.stageLevel("thr_1")).toBe("each");
  await bridge.integrateSubtask("tsk_1", { action: "merge" });
  await bridge.setStageLevel("thr_1", "merge");
  expect(actions).toEqual([
    { kind: "moveSubtask", command: { ...about("thr_1"), action: "merge", head: HEAD, target: TARGET } },
    { kind: "moveSubtask", command: { op: "task_stages_set", thread: "thr_1", level: "merge", origin: "user" } },
  ]);
});

test("a card is read within bounds, and what it does not say right is left out", () => {
  const read = (integration: unknown) => readStageFields({ integration }).integration;
  expect(readStageFields({ state: "done" })).toEqual({});
  expect(readStageFields({ held: "yes", reviews: 4 })).toEqual({});
  expect(read({ state: "teleported", level: "each" })).toBeUndefined();
  expect(read({ state: "unavailable", level: "never", head: "main", target: 7, reason: "other", files: "x", added: -1, conflicts: [1, ""], review: { verdict: "pass" } }))
    .toEqual({ state: "unavailable", level: "merge" });
  const many = read({
    ...INTEGRATION, files: Array.from({ length: 50 }, (_, i) => ({ path: `f${i}`, added: "3", removed: 1 })), fileCount: 50,
    review: { task: "tsk_2", verdict: "maybe", summary: "长".repeat(2000), findings: Array.from({ length: 20 }, () => "错".repeat(900)) },
  })!;
  expect([many.files!.length, many.fileCount, many.files![0]!.added]).toEqual([30, 50, 0]);
  expect([many.review!.verdict, many.review!.summary!.length, many.review!.findings!.length, many.review!.findings![0]!.length]).toEqual([undefined, 1000, 10, 400]);
});

test("a decision without a commit, or with too long a reason, is not signed", () => {
  const task = { id: "tsk_1", parentThreadId: "thr_1", attemptId: "tsk_1.a1", integration: SHOWN } as unknown as SubtaskItem;
  expect(() => integrateCommand({ ...task, integration: { state: "confirm", level: "merge" } }, { action: "merge" })).toThrow("提交或分支");
  for (const reason of ["  ", "长".repeat(6000)]) expect(() => integrateCommand(task, { action: "return", reason })).toThrow();
});

test("the demo has a thread with stages, and its answers work", async () => {
  const demo = new DemoDataSource();
  const states = () => Object.fromEntries(demo.subtasks().filter(s => s.parentThreadId === "thr_stages").map(s => [s.id, s.integration?.state]));
  expect(demo.stageLevel("thr_stages")).toBe("each");
  expect(states()).toMatchObject({ tsk_stage_model: "merged", tsk_stage_filter: "confirm", tsk_stage_count: "conflict", tsk_stage_docs: "working" });
  await demo.integrateSubtask("tsk_stage_filter", { action: "merge" });
  await demo.integrateSubtask("tsk_stage_docs", { action: "start" });
  await demo.setStageLevel("thr_stages", "auto");
  expect(states().tsk_stage_filter).toBe("merged");
  expect(demo.subtasks().find(s => s.id === "tsk_stage_docs")).toMatchObject({ state: "running", integration: { level: "auto" } });
  expect(demo.subtasks().find(s => s.id === "tsk_stage_docs")!.held).toBeUndefined();
  expect(demo.stageLevel("thr_stages")).toBe("auto");
});

test("a stage that waits for the person asks for them wherever waiting work is listed", () => {
  const demo = new DemoDataSource();
  const asked = demo.attentionItems().filter(item => item.kind === "stage");
  expect(asked.map(item => item.subtitle).sort()).toEqual(["等你合并", "等你开始"].sort());
  const rows = buildWorkTasks(workTaskInput(demo));
  for (const { itemId, subtitle } of asked) {
    const row = rows.find(task => task.id === itemId);
    expect([row?.status, row?.note]).toEqual(["needs_you", subtitle]);
  }
});
