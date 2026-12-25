import { afterEach, expect, test } from "bun:test";
import { retryActionDigest, type RetryAction } from "@bosun/protocol";
import { closeSessions, createAccountHarness, settle, until, type Wire } from "./live-session-account.fixture.ts";
import {
  DesktopBridgeDataSource, limitCommand, limitMark, limitStrip, pausedGroups, pausedWith, pausedWords,
  type Machine, type NoticeItem, type SubtaskItem, type ThreadSummary, type UsagePause,
} from "./index.ts";

afterEach(closeSessions);

const RESET = new Date(2026, 10, 25, 18, 0).getTime();
const NOW = new Date(2026, 10, 25, 16, 40).getTime();
const LIMIT = { pauseId: "pause_1", account: "acct_1", window: { kind: "five_hour" }, resetAt: RESET, resumeAt: null, autoResume: false, postponed: 0 };
const PAUSE: UsagePause = { pauseId: "pause_1", run: "run_1", account: "acct_1", window: "five_hour", resetAt: RESET, resumeAt: null, autoResume: false, postponed: 0, since: NOW };
const ACTION: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_1", from: "tsk_1.a1", target: "dev_machineA",
  project: "prj_web", runtime: "claude", model: "opus", modelSource: "sent", workspace: "shared", base: null, returns: null,
  text: "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E", attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
};

test("a run that stopped at a usage limit pauses its thread, and the answer names exactly that pause", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({ pauseActions: true });
  await until(() => session.machines().some(m => m.id === h.machine.device && m.supportsPauseActions));
  const failure = { class: "usage_limit", retryable: true, account: "acct_1", window: { kind: "five_hour" }, resetAt: RESET, message: "resets 6pm" };
  h.publish({ item: "run_1", kind: "run", run: "run_1", ts: NOW, status: "failed", data: { failure } });
  const limit = (status: string, data: Wire = {}) => h.publish({ item: "itm_limit", kind: "limit", run: "run_1", ts: NOW, status, data: { ...LIMIT, ...data } } as never);
  limit("waiting");
  const thread = () => session.thread(h.thread)!;
  await until(() => thread().summary.usagePause !== undefined);
  expect(thread().summary.usagePause).toEqual(PAUSE);
  const [notice, ...others] = thread().items.filter((i): i is NoticeItem => i.kind === "notice");
  expect(others).toEqual([]);
  expect(notice).toMatchObject({ code: "usage_limited", limit: { run: "run_1", account: "acct_1", resetAt: RESET, message: "resets 6pm" } });

  const sent: Wire[] = [];
  let disposition = "pending";
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    sent.push(body);
    h.reply(envelope, { outcome: "accepted", disposition });
  });
  expect(await session.resumeLimit(limitCommand(h.machine.device, h.thread, PAUSE, "now"))).toBe(false);
  disposition = "dispatched";
  expect(await session.resumeLimit(limitCommand(h.machine.device, h.thread, PAUSE, "now"))).toBe(true);
  expect(sent[0]).toEqual({ op: "limit_resume", thread: h.thread, pauseId: "pause_1", run: "run_1", enabled: true, now: true, origin: "user" });

  limit("completed");
  await until(() => thread().summary.usagePause === undefined);
});

test("trying a subtask again signs the action that its machine offered, and needs such an offer", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({});
  await until(() => session.machines().some(m => m.id === h.machine.device && m.online));
  const card = (task: string, extra: Wire) => h.publish({
    item: `itm_${task}`, kind: "task", ts: NOW, status: "failed",
    data: { task, attempt: `${task}.a1`, title: "压测", state: "failed", target: { machine: h.machine.device, runtime: "claude" }, ...extra },
  });
  card("tsk_1", { retry: { used: 0, limit: 3, mode: "auto_edit", action: ACTION } });
  card("tsk_2", {});
  await until(() => session.subtasks().length === 2);
  const sent: Wire[] = [];
  h.onCommand(envelope => {
    sent.push(h.openBody(envelope));
    h.reply(envelope);
  });
  await session.retrySubtask("tsk_1");
  expect(sent[0]).toMatchObject({ op: "task_retry", task: "tsk_1", attempt: "tsk_1.a1", action: retryActionDigest(ACTION), mode: "auto_edit" });
  expect(session.subtasks().find(s => s.id === "tsk_2")).toMatchObject({ canRetry: false });
  await expect(session.retrySubtask("tsk_2")).rejects.toMatchObject({ code: "already_closed" });
  await settle();
  expect(sent).toHaveLength(1);
});

test("the desktop app shows the same pauses and sends the same answers", async () => {
  const actions: Wire[] = [];
  const thread = { id: "thr_1", title: "修复支付签名", machineId: "dev_m1", machineName: "Mac Studio", runtime: "claude", permissionMode: "auto_edit", updatedAtMs: NOW, limit: { run: "run_1", status: "waiting", data: LIMIT, ts: NOW } };
  const task = {
    id: "tsk_1", threadId: "thr_1", threadTitle: "", childThreadId: "thr_child", title: "边界用例", machineId: "dev_m1", machineName: "Mac Studio",
    runtime: "claude", status: "paused", attemptId: "tsk_1.a1", updatedAtMs: NOW, dependsOn: [],
    offers: { ts: NOW, limit: { ...LIMIT, attempt: "tsk_1.a1" }, retry: { used: 0, limit: 3, mode: "auto_edit", action: ACTION } },
  };
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "tok_test", client: "bosun-desktop", accountSettings: true },
    {
      state: {
        connectionState: "connected", authState: { accountId: "acc", deviceId: "dev" },
        machines: [{ id: "dev_m1", name: "Mac Studio", platform: "macos-arm64", online: true, lastSeenMs: 1, runtimes: [], supportsPauseActions: true }],
        projects: [], threads: [thread], attention: [], subtasks: [task], settings: { usageLimit: { onLimit: "auto", subtasks: false } },
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {},
    } as never,
    { fetchImpl: async (_, init) => { actions.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, outcome: { kind: "limitResumed", goesOn: true } }); } },
  );
  expect(bridge.threads()[0]!.usagePause).toEqual(PAUSE);
  const [{ run: _, ...own }, attempt] = [PAUSE, "tsk_1.a1"];
  expect(bridge.subtasks()[0]).toMatchObject({ state: "paused", usagePause: { ...own, attempt }, retryOffer: { action: retryActionDigest(ACTION) } });
  expect(bridge.machines()[0]!.supportsPauseActions).toBe(true);
  expect(bridge.usageLimitChoice()).toEqual({ onLimit: "auto", subtasks: false });

  expect(await bridge.resumeLimit(limitCommand("dev_m1", "thr_child", { ...own, attempt }, "schedule"))).toBe(true);
  await bridge.setUsageLimitChoice({ onLimit: "ask" });
  expect(actions).toMatchObject([
    { kind: "resumeLimit", machineId: "dev_m1", thread: "thr_child", pauseId: "pause_1", attempt, enabled: true },
    { kind: "setUsageLimitChoice", onLimit: "ask" },
  ]);
});

const machine = (limits: object[]) => ({
  id: "m1", name: "Mac mini", online: true,
  runtimes: [{ id: "claude", installed: true, enabled: true, login: "logged_in", limits }],
}) as unknown as Machine;
const window = (extra: object) => ({ window: "weekly", remaining: 0.07, resetAt: RESET, observedAt: NOW, limited: false, ...extra });
const strip = (extra: Partial<Parameters<typeof limitStrip>[0]> = {}) => {
  const found = limitStrip({ pause: undefined, runtime: "Claude Code", machine: machine([]), machineName: "Mac mini", queued: 0, remind: true, dismissed: new Set(), now: NOW, ...extra });
  return found && `${found.kind}: ${found.title} · ${found.detail}`;
};

test("the line above the composer says what the thread waits for", () => {
  expect(strip()).toBeNull();
  expect(strip({ pause: PAUSE })).toBe("limited: 已达到 Claude 用量上限 · 18:00 重置（1 小时 20 分钟后）");
  expect(strip({ pause: { ...PAUSE, resetAt: null } })).toBe("limited: 已达到 Claude 用量上限 · 重置时间未知，不会自动继续");
  expect(strip({ pause: { ...PAUSE, autoResume: true, resumeAt: RESET }, queued: 2 })).toBe("scheduled: 18:00 自动继续 · 先发「继续」，再发排队的 2 条 · 由 Mac mini 执行");
  expect(strip({ pause: { ...PAUSE, autoResume: true, resumeAt: RESET, postponed: 1 } })).toBe("postponed: 5 小时窗口上限仍未重置 · 18:00 · 自动继续已顺延");
  expect(strip({ pause: PAUSE, now: RESET })).toBe("ready: 已到预计重置时间 · 继续时由机器确认额度");
  expect(strip({ pause: { ...PAUSE, deliveryUnknown: true } })).toStartWith("limited: 自动继续已停止");

  const near = machine([window({})]);
  expect(strip({ machine: near })).toBe("near: Claude 本周已用 93% · 18:00 重置");
  expect(strip({ machine: near, remind: false })).toBeNull();
  const { key } = limitStrip({ pause: undefined, runtime: "Claude Code", machine: near, machineName: "", queued: 0, remind: true, dismissed: new Set(), now: NOW })!;
  expect(strip({ machine: near, dismissed: new Set([key!]) })).toBeNull();
  // A pause that is over does not hide that another run would stop too.
  expect(strip({ machine: machine([window({ limited: true, remaining: 0 })]), remind: false })).toStartWith("limited: 当前 Claude 账号已达用量上限");
});

const task = (id: string, extra: Partial<SubtaskItem> = {}): SubtaskItem => ({
  kind: "subtask", id, parentThreadId: "thr_1", parentThreadTitle: "", title: id, machineId: "m1", machine: "Mac mini", runtime: "Claude Code",
  state: "paused", summary: "", updatedAt: 0, ts: 0, usagePause: PAUSE, ...extra,
});

test("paused subtasks are put together by what frees them, and say when they go on", () => {
  const weekly = task("w", { usagePause: { ...PAUSE, window: "weekly", resetAt: RESET + 2 * 86_400_000 } });
  const items = [task("a"), weekly, task("running", { state: "running" }), task("b")];
  expect(pausedGroups(items).map(group => group.map(t => t.id))).toEqual([["a", "b"]]);

  const badge = (t: SubtaskItem, now = NOW) => { const { look, badge } = pausedWords(t, false, now); return [look, badge]; };
  expect(badge(task("a"))).toEqual(["paused", "已暂停"]);
  expect(badge(task("a", { usagePause: { ...PAUSE, autoResume: true } }))).toEqual(["scheduled", "18:00 继续"]);
  expect(badge(task("a"), RESET)).toEqual(["ready", "可以继续"]);
  expect(pausedWords(weekly, false, NOW).body).toBe("Mac mini 上的 Claude 达到每周上限，周五 18:00 重置。");

  const thread = (id: string, usagePause?: UsagePause) => ({ id, ...(usagePause ? { usagePause } : {}) }) as ThreadSummary;
  expect(limitMark(thread("thr_1", PAUSE), items, NOW)).toMatchObject({ text: "18:00", label: "因用量暂停，18:00重置" });
  expect(limitMark(thread("thr_1"), items, NOW)).toMatchObject({ text: "3 暂停" });
  expect(limitMark(thread("thr_2"), items, NOW)).toBeNull();
  expect(pausedWith([thread("thr_1", PAUSE), thread("thr_2", PAUSE)], items, "thr_1", "acct_1")).toBe("本线程 3 个子任务 · 其他线程 1 个");
  expect(pausedWith([thread("thr_1", PAUSE)], [], "thr_1", "acct_1")).toBe("只有这个线程");
});
