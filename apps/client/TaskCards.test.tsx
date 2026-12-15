import { expect, open, test } from "nsh/test";
import type { IncomingTaskSource, TaskDecisionResult } from "./src/data/incoming-tasks";
import { summarize, timelineItem } from "./src/data/record-view";
import { createIncomingTaskStore } from "./src/incomingTaskStore";
import { incoming, subtaskBoardStates, taskRecord } from "./testing/task-card-fixtures";

// Controls a client has no signed command or local view for: no card draws them in any state. 停止 and 取消 have the signed
// `task_cancel`, but only a source with the port draws them (SubtaskActions.test.tsx); the fake source here has none.
const unavailable = ["改派", "停止", "重试", "查看登录步骤", "继续等待", "改写指令后重试", "查看错误详情", "本会话都允许", "本会话始终允许"];

test("projection separates the timeline item, stable task, and current attempt", () => {
  const row = taskRecord("blocked", { blockedBy: ["tsk_build", "tsk_build", "tsk_dependent", 4] });
  expect(timelineItem(row)).toMatchObject({
    id: "itm_dependent", task: "tsk_dependent", attempt: "tsk_dependent.a1",
    state: "blocked", blockedBy: ["tsk_build"],
  });
  expect(summarize("parent", "writer", [row]).subtasks).toMatchObject([
    { task: "tsk_dependent", attempt: "tsk_dependent.a1", state: "blocked" },
  ]);
  expect(timelineItem(taskRecord("pending_policy", { attempt: "tsk_other.a1" }))).toMatchObject({
    task: "tsk_dependent", state: "pending_policy",
  });
  expect(timelineItem(taskRecord("blocked", { title: undefined }))).toMatchObject({ title: "新线程" });
  const unverified = timelineItem(taskRecord("pending_policy", { attempt: "tsk_other.a1" }));
  expect(unverified && "attempt" in unverified).toBe(false);
});

test("only the current online, permitted target request can reach the adapter", async () => {
  const first = incoming();
  let entries = [first];
  const calls: Parameters<IncomingTaskSource["decide"]>[0][] = [];
  const adapter: IncomingTaskSource = {
    snapshot: () => entries,
    decide: async (input) => { calls.push(input); return "confirmed"; },
  };
  let online = false;
  let readOnly = false;
  let viewing = true;
  const inbox = createIncomingTaskStore(adapter, { online: () => online, readOnly: () => readOnly, viewing: () => viewing });
  await inbox.decide(first.request, "accept", false);
  online = true;
  readOnly = true;
  await inbox.decide(first.request, "accept", false);
  readOnly = false;
  viewing = false;
  await inbox.decide(first.request, "accept", false);
  viewing = true;
  entries = [{ ...first, availability: "offline" }];
  await inbox.decide(first.request, "decline", false);
  entries = [{ ...first, availability: "forbidden" }];
  await inbox.decide(first.request, "decline", false);
  entries = [{ ...first, canRemember: false }];
  await inbox.decide(first.request, "accept", true);

  for (const change of [
    { target: "other" }, { source: "other" }, { thread: "other" }, { attempt: "tsk_incoming.a2" },
    { spawnDigest: "B".repeat(43) }, { request: "req_2" }, { policyRevision: 5 },
    { mode: "auto" as const }, { expiresAt: Date.now() - 1 },
  ]) {
    entries = [{ ...first, request: { ...first.request, ...change } }];
    await inbox.decide(first.request, "accept", true);
  }
  const expired = incoming({ expiresAt: Date.now() - 1 });
  entries = [expired];
  await inbox.decide(expired.request, "decline", true);
  entries = [first, first];
  await inbox.decide(first.request, "decline", false);
  expect(calls).toEqual([]);

  entries = [first];
  await inbox.decide(first.request, "decline", true);
  await inbox.decide(first.request, "accept", false);
  expect(calls).toEqual([{ request: first.request, decision: "decline", remember: true }]);
});

test("in-flight and unknown results suppress another decision across reconnect or policy changes", async () => {
  const first = incoming();
  const revised = { ...first, request: { ...first.request, policyRevision: 5 } };
  let entries = [first];
  let finish!: (result: TaskDecisionResult) => void;
  let count = 0;
  const adapter: IncomingTaskSource = {
    snapshot: () => entries,
    decide: async () => { count++; return new Promise(resolve => { finish = resolve; }); },
  };
  const inbox = createIncomingTaskStore(adapter, { online: () => true, readOnly: () => false, viewing: () => true });
  const sending = inbox.decide(first.request, "accept", false);
  expect(inbox.status(first.request)).toBe("sending");
  await inbox.decide(first.request, "decline", true);
  finish("unknown");
  await sending;
  entries = [];
  inbox.refresh();
  entries = [revised];
  inbox.refresh();
  await inbox.decide(revised.request, "decline", true);
  expect(inbox.status(first.request)).toBe("unknown");
  expect(inbox.status(revised.request)).toBeUndefined();
  expect(count).toBe(1);
});

test("parent cards show dependency states and the target inbox owns the decision", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.waitFor("id:incoming-task-view:itm_pending");
  expect(app.shows("id:subtask:itm_waiting >> text:等待 2 个前置任务")).toBe(true);
  expect(app.shows("id:task-dependency:itm_waiting:tsk_missing >> text:状态未知")).toBe(true);
  expect(app.shows("id:task-dependency:itm_waiting:tsk_running >> text:已暂停")).toBe(true);
  expect(app.shows("id:subtask:itm_dependent >> text:前置任务失败")).toBe(true);
  expect(app.shows("id:task-dependency:itm_dependent:tsk_build >> text:Build the project")).toBe(true);
  expect(app.shows("id:task-dependency:itm_dependent:tsk_build >> text:失败")).toBe(true);
  expect(app.shows("id:task-supersedes:itm_retry")).toBe(true);
  expect(app.shows("text:等待上次尝试 tsk_retry.a1 结束后发送。")).toBe(true);
  expect(app.shows("id:open:itm_retry")).toBe(false);
  expect(app.shows("id:approve:itm_pending")).toBe(false);
  expect(app.shows("id:open:itm_pending")).toBe(false);
  // The board's sentence, and no decision button on the parent card: the target's request page signs it.
  expect(app.shows("id:subtask:itm_pending >> text:Remote Dev VM 要求你允许 Mac mini 给它派任务。")).toBe(true);
  expect(app.count("id:subtask:itm_pending >> role:button")).toBe(1);
  await app.press("id:incoming-task-view:itm_pending");
  await app.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1");
  expect(app.shows("text:演示请求，决定仅在本地模拟。")).toBe(false);
  expect(app.shows("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:Mac mini → Remote Dev VM")).toBe(true);
  expect(app.shows("id:incoming-task:mbp:tsk_incoming.a1")).toBe(false);
  await app.press("id:incoming-show-all");
  // The cards have just appeared (and the list moved): their buttons are off until the press delay has passed.
  await expect(app.press("id:incoming-decline:mbp:tsk_incoming.a1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.wait(2000);
  await app.press("id:incoming-decline:mbp:tsk_incoming.a1");
  await app.waitFor("id:incoming-task:mbp:tsk_incoming.a1 >> text:已拒绝");
  expect(app.shows("id:incoming-task:dev-vm:tsk_incoming.a1")).toBe(true);
  await app.wait(5_000);
  await app.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:已过期");
  expect(app.shows("id:incoming-accept:dev-vm:tsk_incoming.a1")).toBe(false);
});

test("every card state draws exactly the buttons that have a handler", async () => {
  const app = await open("./testing/SubtaskStatesApp.tsx", { platform: "macos", width: 900, height: 3600, clock: {} });
  await app.waitFor("id:subtask:s_cancelled");
  const badges: Record<string, boolean> = {};
  const buttons: Record<string, number> = {};
  const hidden: string[] = [];
  const expected: Record<string, number> = { "pay-st1": 2 };
  for (const { id, badge, buttons: count } of subtaskBoardStates) {
    badges[id] = app.shows(`id:subtask-state:s_${id} >> text:${badge}`);
    expected[`s_${id}`] = count;
  }
  for (const card of Object.keys(expected)) {
    buttons[card] = app.count(`id:subtask:${card} >> role:button`);
    for (const label of unavailable) if (app.shows(`id:subtask:${card} >> text:${label}`)) hidden.push(`${card}:${label}`);
  }
  expect(badges).toEqual(Object.fromEntries(subtaskBoardStates.map(({ id }) => [id, true])));
  expect(buttons).toEqual(expected);
  expect(hidden).toEqual([]);
  // A queued subtask has not been sent anywhere, and a state from a newer writer is not known: neither reads as running.
  for (const card of ["s_queued", "s_unknown"]) expect(app.shows(`id:subtask:${card} >> text:运行中`)).toBe(false);
  // The ones that remain are the board's: 批准一次 and 拒绝, 回复 in the reply box, 回复这个子任务.
  expect(app.shows("id:approve:pay-st1")).toBe(true);
  expect(app.shows("id:decline:pay-st1")).toBe(true);
  expect(app.shows("id:reply:s_waiting_input >> text:回复")).toBe(true);
  const completedActions = "id:subtask-actions:s_done";
  expect(app.shows(`${completedActions} >> id:reply:s_done >> text:回复这个子任务`)).toBe(true);
  expect(app.shows(`${completedActions} >> id:task-context:s_done`)).toBe(true);
  expect(app.shows("id:subtask:s_done >> text:/thr_completed_worktree/")).toBe(true);
  expect(app.shows("id:open:s_done >> text:打开子会话")).toBe(true);
  await app.press(`${completedActions} >> id:task-context:s_done`);
  await app.waitFor("id:subtask:s_done >> text:Read the dedicated worktree");
  await app.press(`${completedActions} >> id:task-context:s_done`);
  await app.waitFor("id:subtask:s_done >> text:Read the dedicated worktree", { state: "gone" });
  expect(app.shows("id:subtask:s_waiting_input >> text:由你的设备签名发出，子任务能确认是你本人的回复")).toBe(true);
  // Footers: running states link to the child session; delivery and cancelled states have none.
  expect(app.shows("id:open:s_running >> text:打开子会话")).toBe(true);
  expect(app.shows("id:open:s_sending")).toBe(false);
  expect(app.shows("id:open:s_cancelled")).toBe(false);
});

test("a finished card offers the diff as its primary action and stalled or failed ones offer none", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:review:sync-st1");
  expect(app.shows("id:review:sync-st1 >> text:查看 diff")).toBe(true);
  expect(app.shows("id:reply:sync-st1 >> text:回复这个子任务")).toBe(true);
  expect(app.count("id:subtask:sync-st2 >> role:button")).toBe(0);
  expect(app.count("id:subtask:sync-st3 >> role:button")).toBe(0);
});

test("a subtask waiting for input is answered on the parent card with a device-signed answer", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.waitFor("text:Which release should I verify?");
  expect(app.shows("id:details-column")).toBe(false);
  expect(app.shows("id:subtask:pay-st1 >> text:由你的设备签名发出，子任务能确认是你本人的回复")).toBe(true);
  expect(app.shows("id:split-pane")).toBe(false);
  await app.press("id:subtask:pay-st1 >> label:Stable release");
  // The card has only just appeared or moved: its answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:subtask:pay-st1 >> label:确定");
  await app.waitFor("text:Which release should I verify?", { state: "gone" });
  // The user never opened the child session to answer.
  expect(app.shows("id:split-pane")).toBe(false);
});

test("the card's brought-along context opens and closes without exposing the references", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:Which release should I verify?");
  expect(app.shows("id:details-column")).toBe(false);
  await app.press("id:task-context:pay-st1");
  await app.waitFor("text:引用 · ref_1");
  expect(app.shows("id:task-context-ref:pay-st1:ref_1")).toBe(false);
  await app.press("id:task-context:pay-st1");
  await app.waitFor("text:引用 · ref_1", { state: "gone" });
});

test("on the iPhone the verified child opens as a read-only conversation without a composer", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "ios", width: 390, height: 844, clock: {} });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:open:pay-st1");
  await app.press("id:open:pay-st1");
  await app.waitFor("text:只读子会话 · 在原聊天的子任务卡片回复");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("id:readonly-note")).toBe(false);
});

test("the remote task shows the machine's display name and progress in the read-only desktop panel", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:subtask:pay-st1 >> text:/Remote Dev VM/");
  expect(app.shows("id:subtask-row:pay-st1 >> text:Remote Dev VM")).toBe(true);
  await app.press("id:open:pay-st1");
  await app.waitFor("id:split-pane >> id:split-subtask-read-only");
  expect(app.shows("id:split-pane >> id:run-progress-clock")).toBe(true);
  expect(app.shows("text:/^等你处理 [0-9]+:[0-9]{2}$/")).toBe(true);
  expect(app.shows("id:split-pane >> text:/Remote Dev VM/")).toBe(true);
  expect(app.shows("id:split-composer")).toBe(false);
});

test("cached cards resolve loaded dependencies and expose no decision or resume controls", async () => {
  const rows = [
    { ...taskRecord("paused", { task: "tsk_build", attempt: "tsk_build.a2", title: "Build the project" }), item: "itm_build" },
    taskRecord("blocked", { blockedBy: ["tsk_build"] }),
    { ...taskRecord("pending_policy", { task: "tsk_incoming", attempt: "tsk_incoming.a1" }), item: "itm_pending" },
  ].map((item, i) => ({ threadId: "parent", epoch: 0, seq: i + 1, itemId: item.item, item })).reverse();
  const app = await open("./CachedApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/local-store": {
        "localStore.listThreads": () => [{ id: "parent", machineId: "mac-mini", header: { title: "Cached parent" } }],
        "localStore.timeline": () => rows,
      },
    },
  });
  await app.waitFor("id:task-dependency:itm_dependent:tsk_build >> text:已暂停");
  expect(app.shows("id:subtask:itm_pending >> text:等你允许")).toBe(true);
  expect(app.shows("id:incoming-task-view:itm_pending")).toBe(false);
  expect(app.shows("id:resume:itm_build")).toBe(false);
});

test("an imported thread shows its pending card without actionable navigation", async () => {
  const app = await open("./probe/TaskCardsProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:incoming-task-view:itm_pending");
  // The imported history sits under the folded older threads of pay-gateway.
  await app.press("id:group-more:pay-gateway@mac-mini");
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:subtask:itm_pending >> text:等你允许");
  expect(app.shows("id:incoming-task-view:itm_pending")).toBe(false);
});

test("the parent renders a child plan, sends feedback, and offers only the revised modes", async () => {
  const app = await open("./probe/ChildPlanProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.waitFor("id:task-plan:pay-st1 >> text:Inspect the callback.");
  // A plan that has just appeared holds its controls for the dwell.
  await app.wait(2000);
  expect(app.shows("id:task-plan-mode:pay-st1:read_only")).toBe(true);
  expect(app.shows("id:task-plan-mode:pay-st1:auto")).toBe(false);
  await app.type("id:task-plan-feedback:pay-st1", "Add a test");
  await app.press("id:task-plan-decline:pay-st1");
  await app.waitFor("text:decline itm_plan_0 Add a test");
  await app.waitFor("id:task-plan:pay-st1 >> text:Inspect the callback and add a test.");
  expect(app.shows("id:task-plan-mode:pay-st1:read_only")).toBe(false);
  await app.wait(2000);
  await app.press("id:task-plan-mode:pay-st1:approval_required");
  await app.waitFor("text:approve_once itm_plan_1 approval_required");
});
