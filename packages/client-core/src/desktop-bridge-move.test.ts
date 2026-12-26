import { afterEach, expect, test } from "bun:test";
import { DesktopBridgeDataSource, ThreadCreatedError } from "./index.ts";

type Row = Record<string, unknown> & { id: string };

const OLD = "thr_old";
let bridge: DesktopBridgeDataSource;
afterEach(() => bridge.close());

/** The desktop app's side: it keeps threads, and answers actions with a new snapshot. */
function open(options: { unsent?: { code: string; error: string }; timeline?: Row[]; running?: boolean; online?: boolean; refuse?: (action: Record<string, any>) => { code: string; to?: string } | undefined; sendTakes?: Promise<unknown> } = {}) {
  const actions: Record<string, any>[] = [];
  const runtimes = [{ id: "claude", displayName: "Claude Code", installed: true, enabled: true, loggedIn: true, healthy: true, models: [] }];
  const machine = (id: string, online: boolean) =>
    ({ id, name: id, platform: "linux", online, isLocal: false, lastSeenMs: 1, runtimes, supportsThreadMove: true });
  const thread = (id: string, machineId: string, more = {}): Row => ({
    id, title: "接口性能", machineId, machineName: machineId, projectName: "bosun", runtime: "claude", permissionMode: "auto_edit",
    workspaceMode: "worktree", branch: "main", badge: "done", unreadCount: 0, pendingAttentionCount: 0, pinned: true, archived: false,
    preview: "", updatedAtMs: 1, ...more,
  });
  const threads = [thread(OLD, "dev_a")];
  const snapshot = (): any => ({
    state: {
      connectionState: "connected",
      authState: { accountId: "acc_desk", deviceId: "dev_desk" },
      machines: [machine("dev_a", options.online ?? true), machine("dev_b", true)],
      projects: [], threads: threads.map(t => ({ ...t })), attention: [], subtasks: [],
      usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
    },
    threadDetails: options.timeline ? { [OLD]: { summary: threads[0], timeline: options.timeline, isRunning: options.running ?? false } } : {},
  });
  let next = "";
  const act = (action: Record<string, any>): Record<string, unknown> => {
    const row = threads.find(t => t.id === action.threadId);
    if (action.kind === "moveThread") {
      next = action.to;
      row!.move = { state: action.phase === "prepare" ? "moving" : action.phase === "commit" ? "moved" : "cancelled", to: next, at: 1 };
      return action.phase === "prepare" ? { move: { to: next, package: { blob: "b" }, skipped: [".env"], schedules: 1, queued: 0 } } : {};
    }
    if (action.kind === "createThread") {
      threads.push(thread(next, action.machineId, { continues: OLD, pinned: false }));
      return { threadId: next, ...(options.unsent ? { unsent: options.unsent } : {}) };
    }
    if (action.kind === "setThreadMovedTo") row!.movedTo = action.to;
    return {};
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
        if (action.kind === "sendMessage") await options.sendTakes;
        const refusal = options.refuse?.(action);
        return Response.json(refusal ? { ok: false, error: refusal.code, ...refusal } : { ok: true, outcome: act(action), snapshot: snapshot() });
      }) as never,
    },
  );
  return { actions, threads };
}
const input = { machineId: "dev_b", runtimeId: "claude" as const, permissionMode: "auto_edit" as const };
const steps = (actions: Record<string, any>[]) => actions.map(a => a.phase ?? a.kind);

test("the desktop app moves a thread with the ID that both machines were told", async () => {
  const { actions } = open();
  const result = await bridge.moveThread!(OLD, input);
  expect(result).toMatchObject({ skipped: [".env"], schedules: 1, offline: false });
  expect(steps(actions).filter(s => ["prepare", "createThread", "setThreadMovedTo", "commit"].includes(s)))
    .toEqual(["prepare", "createThread", "setThreadMovedTo", "commit"]);
  const { successor } = actions.find(a => a.kind === "createThread")!;
  expect(successor).toMatchObject({ continues: { thread: OLD, package: { blob: "b" } } });
  expect(successor.nonce).toHaveLength(22);
  expect(successor.expiresAt).toBeGreaterThan(Date.now());
  expect(bridge.threads().map(t => [t.id, t.earlier?.map(e => e.id)])).toEqual([[result.threadId, [OLD]]]);
});

test("the desktop app does not ask a machine it cannot reach", async () => {
  const { actions } = open({ online: false });
  expect((await bridge.moveThread!(OLD, input)).offline).toBe(true);
  expect(steps(actions)).not.toContain("prepare");
  expect(actions.find(a => a.kind === "createThread")!.successor.continues.package).toBeUndefined();
});

test("the desktop app sends a message again only after a refusal that names the next thread", async () => {
  let refusal: { code: string; to?: string } = { code: "closed", to: "thr_next" };
  const { actions, threads } = open({ refuse: a => (a.kind === "sendMessage" && a.threadId === OLD ? refusal : undefined) });
  threads.push({ ...threads[0]!, id: "thr_next", machineId: "dev_b", continues: OLD }, { ...threads[0]!, id: "thr_other" });
  await bridge.markThreadRead!(OLD); // Any action brings the new snapshot.
  await bridge.sendMessage(OLD, "继续");
  expect(actions.filter(a => a.kind === "sendMessage").map(a => a.threadId)).toEqual([OLD, "thr_next"]);

  refusal = { code: "closed", to: "thr_other" };
  await expect(bridge.sendMessage(OLD, "密码")).rejects.toMatchObject({ code: "closed" });
  expect(actions.filter(a => a.kind === "sendMessage")).toHaveLength(3);

  refusal = { code: "delivery_unknown" };
  await expect(bridge.sendMessage(OLD, "再来")).rejects.toMatchObject({ code: "delivery_unknown" });
  expect(actions.filter(a => a.kind === "sendMessage")).toHaveLength(4);
});

test("the desktop app names the thread whose first message failed", async () => {
  const { actions } = open({ unsent: { code: "busy", error: "busy" } });
  const create = { ...input, workspaceMode: "scratch" as const, text: "开始" };
  const failure = await bridge.createThread(create).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(ThreadCreatedError);
  expect(failure).toMatchObject({ code: "busy", mayHaveArrived: false });
  expect(actions.map(a => [a.kind, a.text])).toEqual([["createThread", "开始"]]);
  const file = { id: "a", name: "a", mime: "", kind: "file", bytes: 1, status: "pending" } as const;
  await expect(bridge.createThread({ ...create, attachments: Array(17).fill(file) })).rejects.toMatchObject({ code: "too_many" });
  expect(actions).toHaveLength(1);
});

test("a thread list is read once for each snapshot, however many rows ask", async () => {
  const { threads } = open();
  threads.push(...Array.from({ length: 300 }, (_, i) => ({ ...threads[0]!, id: `thr_${i}` })));
  await bridge.markThreadRead!(OLD);
  const inner = bridge as unknown as { mapThreadSummary(...args: unknown[]): unknown };
  const map = inner.mapThreadSummary.bind(bridge);
  let mapped = 0;
  inner.mapThreadSummary = (...args) => {
    mapped += 1;
    return map(...args);
  };
  const list = bridge.threads();
  expect(list).toHaveLength(301);
  for (const t of list) bridge.threadMove!(t.id);
  await Bun.sleep(1);
  for (const t of bridge.threads()) bridge.threadMove!(t.id);
  expect(mapped).toBe(301);

  threads[0]!.title = "新名称";
  await bridge.markThreadRead!(OLD);
  expect(bridge.threads().find(t => t.id === OLD)!.title).toBe("新名称");
});

test("a message to a machine that is known to be offline shows as waiting without the time limit of an answer", async () => {
  let end = (_: unknown) => {};
  let refusal: { code: string } | undefined = { code: "delivery_unknown" };
  open({ online: false, sendTakes: new Promise(resolve => (end = resolve)), refuse: a => (a.kind === "sendMessage" ? refusal : undefined) });
  await bridge.sendMessage(OLD, "晚点看");
  expect(bridge.waitingMessages(OLD)).toMatchObject([{ text: "晚点看" }]);
  end(null);
  await Bun.sleep(20);
  expect(bridge.waitingMessages(OLD)).toMatchObject([{ text: "晚点看" }]);
  expect(bridge.waitingMessages(OLD)[0]!.failed).toBeUndefined();
  // This device refuses at once, so nothing waits.
  refusal = { code: "device_revoked" };
  await expect(bridge.sendMessage(OLD, "再来")).rejects.toMatchObject({ code: "device_revoked" });
  expect(bridge.waitingMessages(OLD)).toHaveLength(1);
});

test("an answer to a follow-up question waits for an offline machine like any other message", async () => {
  const timeline = [{ kind: "question_card", id: "q", request_id: "q", prompt: "用哪种颜色？", options: [{ label: "蓝" }], answered: false, follow_up: true, ts_ms: 5 }];
  const { actions } = open({ online: false, timeline, refuse: () => ({ code: "delivery_unknown" }) });
  const card = () => bridge.thread(OLD)!.items.find(i => i.kind === "question")!;
  expect(card()).toMatchObject({ state: "waiting", followUp: true });
  await bridge.answerQuestion(OLD, card().id, { q0: { selected: ["蓝"], other: null } });
  expect(actions.at(-1)).toMatchObject({ kind: "sendMessage", text: "蓝" });
  expect(bridge.waitingMessages(OLD)).toMatchObject([{ text: "蓝" }]);
  expect(card()).toMatchObject({ state: "answered" });
  expect(bridge.thread(OLD)!.summary.waiting).toEqual([]);
});

test("an answer to a follow-up question reaches an agent at work at once, and is a new message when it has just finished", async () => {
  const timeline = [{ kind: "question_card", id: "q", request_id: "q", prompt: "用哪种颜色？", options: [{ label: "蓝" }], answered: false, follow_up: true, ts_ms: 5 }];
  let refusal: { code: string } | undefined;
  const { actions } = open({ timeline, running: true, refuse: a => (a.kind === "steer" ? refusal : undefined) });
  const answer = { q0: { selected: ["蓝"], other: null } };
  const sent = () => actions.filter(a => ["steer", "sendMessage"].includes(a.kind)).map(a => [a.kind, a.text]);
  await bridge.answerQuestion(OLD, "q", answer);
  expect(sent()).toEqual([["steer", "蓝"]]);
  refusal = { code: "stale_run" };
  await bridge.answerQuestion(OLD, "q", answer);
  expect(sent().slice(1)).toEqual([["steer", "蓝"], ["sendMessage", "蓝"]]);
  // It may have arrived, so it must not go out twice.
  refusal = { code: "delivery_unknown" };
  await expect(bridge.answerQuestion(OLD, "q", answer)).rejects.toMatchObject({ code: "delivery_unknown" });
  expect(sent().slice(3)).toEqual([["steer", "蓝"]]);
});

test("a run on a machine that cannot be reached counts as running nowhere", () => {
  open({ timeline: [], running: true });
  expect(bridge.threads()[0]).toMatchObject({ running: true, badge: "running" });
  open({ online: false, timeline: [], running: true });
  expect(bridge.threads()[0]).toMatchObject({ running: false, badge: null });
});
