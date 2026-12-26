import { afterEach, expect, test } from "bun:test";
import { commandDigest, frameHandoff, retryActionDigest, type RetryAction } from "@bosun/protocol";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";
import {
  carryBlocked, carryStatements, DesktopBridgeDataSource, giveUpCommand, moveNotes, previewCommand, readSubtaskMoves, reassignCommand, reassignLines, reassignRows,
  removalNote, sharedReassignRows, type Machine, type SubtaskItem,
} from "./index.ts";

afterEach(closeSessions);

const TEXT = "补边界用例";
const base = { v: 1, orchestrationVersion: 1, model: "opus", modelSource: "sent", workspace: "shared", base: null, returns: null, attachments: [], refs: [], dependencies: [], peers: [], includeResults: false } as const;
const actionOf = (thread: string, target: string, extra: Partial<RetryAction> = {}): RetryAction => ({
  ...base, thread, task: "tsk_1", from: "tsk_1.a1", target, project: "prj_web", runtime: "claude", text: commandDigest(TEXT), ...extra,
} as RetryAction);
const cardOf = (thread: string, target: string, extra: Wire = {}): Record<string, unknown> => ({
  task: "tsk_1", attempt: "tsk_1.a1", title: "边界用例", state: "paused", target: { machine: target, runtime: "claude", project: "prj_web" },
  contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false },
  reassign: { used: 0, limit: 3, mode: "auto_edit", action: actionOf(thread, target) }, ...extra,
});
const excerpt = frameHandoff([{ kind: "header", content: "h" }, { kind: "user", content: TEXT }]);
const PREVIEW = {
  fromAttempt: "tsk_1.a1", pauseId: "pause_1", boundary: { epoch: 0, seq: 4, hash: commandDigest("x") }, text: excerpt,
  bytes: new TextEncoder().encode(excerpt).length, entries: 2, excerpt: commandDigest(excerpt),
};

const machine = (id: string, extra: Partial<Machine> = {}) => ({
  id, name: id, online: true, runsSubtasks: true, runsSubtaskProfiles: true, supportsPauseActions: true,
  projects: [{ id: id === "dev_a" ? "prj_web" : `prj_${id}`, name: "web", path: "/w", remote: "github.com/acme/web" }],
  runtimes: ["claude", "codex", "agy"].map(runtime => ({ id: runtime, login: "logged_in", limits: [], models: [{ id: `${runtime}-1`, label: "", default: true }] })),
  ...extra,
}) as unknown as Machine;

test("a subtask moves with the exact action its machine offered, and takes along what was previewed", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({ pauseActions: true, taskOrchestrationV1: true, taskProfileChildren: true });
  h.publish({ item: "itm_tsk_1", kind: "task", ts: 1, status: "waiting", data: cardOf(h.thread, h.machine.device) });
  await until(() => session.subtasks().length === 1 && session.machines().some(m => m.runsSubtasks));
  const task = session.subtasks()[0]!;
  const offer = task.moves!.reassign!;

  const sent: Wire[] = [];
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    sent.push(body);
    if (body.op === "task_handoff_preview") h.reply(envelope, { outcome: "accepted", disposition: "applied", handoff: PREVIEW });
    else if (body.op === "task_cancel") h.reply(envelope, { outcome: "rejected", reason: "target_not_revoked" });
    else h.reply(envelope);
  });
  const preview = await session.moveSubtask(previewCommand(task));
  expect(preview).toEqual(PREVIEW);
  const row = reassignRows(offer, [machine(h.machine.device, { projects: machine("dev_a").projects })]).find(r => r.key.endsWith(":codex"))!;
  expect(await session.moveSubtask(reassignCommand(task, offer, row.move!, preview))).toBeUndefined();
  const about = { thread: h.thread, task: "tsk_1", attempt: "tsk_1.a1", origin: "user" };
  const moved = actionOf(h.thread, h.machine.device, { runtime: "codex", model: "codex-1", modelSource: "default" });
  expect(sent).toEqual([
    { op: "task_handoff_preview", ...about },
    {
      op: "task_retry", ...about, action: retryActionDigest(moved), mode: "auto_edit", to: { target: h.machine.device, project: "prj_web", runtime: "codex" },
      carry: { pauseId: "pause_1", boundary: PREVIEW.boundary, excerpt: PREVIEW.excerpt },
    },
  ]);
  await expect(session.moveSubtask(giveUpCommand(task, "dev_gone"))).rejects.toThrow("机器还不知道那台机器已经移除");
});

test("the desktop app reads the same offer and hands over the same commands", async () => {
  const actions: Wire[] = [];
  const offers = { ...cardOf("thr_1", "dev_a"), ts: 1 };
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "tok_test", client: "bosun-desktop", accountSettings: true },
    {
      state: {
        connectionState: "connected", authState: { accountId: "acc", deviceId: "dev" }, projects: [], threads: [], attention: [], settings: {},
        machines: [{ id: "dev_a", name: "A", platform: "linux", online: true, lastSeenMs: 1, runtimes: [], reported: { taskOrchestrationV1: true } }],
        subtasks: [{ id: "tsk_1", threadId: "thr_1", threadTitle: "", title: "", machineId: "dev_a", runtime: "claude", status: "paused", attemptId: "tsk_1.a1", updatedAtMs: 1, offers }],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {},
    } as never,
    { fetchImpl: async (_, init) => { actions.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, outcome: { kind: "subtaskMoved", handoff: PREVIEW } }); } },
  );
  const [task] = bridge.subtasks();
  expect(task!.moves!.reassign!.action).toEqual(actionOf("thr_1", "dev_a"));
  expect(bridge.machines()[0]!.runsSubtasks).toBe(true);
  expect(await bridge.moveSubtask(previewCommand(task!))).toEqual(PREVIEW);
  await bridge.setThreadModel("thr_1", { runtime: "Codex", runtimeId: "codex" }, "pause_1");
  expect(actions).toEqual([
    { kind: "moveSubtask", command: { op: "task_handoff_preview", thread: "thr_1", task: "tsk_1", attempt: "tsk_1.a1", origin: "user" } },
    { kind: "setThreadModel", threadId: "thr_1", runtimeId: "codex", pauseId: "pause_1" },
  ]);
});

test("an offer counts only for the card it stands on", () => {
  const reads = (extra: Wire) => readSubtaskMoves(cardOf("thr_1", "dev_a", extra), "thr_1")?.reassign !== undefined;
  expect(reads({})).toBe(true);
  expect(reads({ state: "running" })).toBe(false);
  expect(reads({ attempt: "tsk_1.a2" })).toBe(false);
  expect(reads({ contextSent: { text: "别的", refs: [], attachments: [] } })).toBe(false);
  expect(readSubtaskMoves(cardOf("thr_1", "dev_a"), "thr_other")).toBeUndefined();
  expect(reads({ state: "cancelled", contextSent: { text: TEXT, refs: [], attachments: [], unsent: true } })).toBe(true);
});

test("only a card that says it stopped after too many failed starts can be reopened", () => {
  const reopens = (extra: Wire) => readSubtaskMoves({ task: "tsk_1", attempt: "tsk_1.a1", ...extra }, "thr_1")?.reopen;
  expect(reopens({ state: "failed", breaker: { chain: "chain_1", failedStarts: 3, state: "open" } })).toBe("chain_1");
  expect(reopens({ state: "failed", breaker: { chain: "chain_1", failedStarts: 1, state: "closed" } })).toBeUndefined();
  expect(reopens({ state: "running", breaker: { chain: "chain_1", failedStarts: 3, state: "open" } })).toBeUndefined();
});

test("a place that cannot take the subtask says why", () => {
  const offer = readSubtaskMoves(cardOf("thr_1", "dev_a"), "thr_1")!.reassign!;
  const machines = [
    machine("dev_a"), machine("dev_b"), machine("dev_old", { runsSubtasks: false }), machine("dev_empty", { projects: [] }), machine("dev_off", { disabledRuntimes: ["codex"] }),
  ];
  const why = Object.fromEntries(reassignRows(offer, machines).map(row => [row.key, row.disabled ?? row.move!.action.model]));
  expect(why).toMatchObject({
    "dev_a:claude": "当前运行时", "dev_a:codex": "codex-1", "dev_b:claude": "opus", "dev_old:codex": "该机器不支持改派",
    "dev_empty:claude": "该机器上没有这个项目", "dev_off:codex": "该机器现在不能使用这个运行时",
  });

  expect(new Map(reassignRows({ ...offer, mode: "read_only" }, machines).map(row => [row.key, row])).get("dev_b:agy"))
    .toMatchObject({ disabled: "Antigravity 不能只读运行，这个子任务只允许读" });

  const second = { ...offer, action: actionOf("thr_1", "dev_b", { project: "prj_dev_b" }) };
  const shared = new Map(sharedReassignRows([offer, second], machines).map(row => [row.key, row]));
  expect(shared.get("dev_b:codex")!.move).toBeDefined();
  expect(shared.get("dev_b:claude")).toMatchObject({ disabled: "当前运行时" });

  const [here, there] = [shared.get("dev_a:codex")!, shared.get("dev_b:codex")!];
  expect(carryBlocked([offer], there, machines)).toBeUndefined();
  expect(carryBlocked([{ ...offer, noCarry: "secret_request" }], here, machines)).toBe("该子会话处理过密钥，不能带上下文");
  expect(carryBlocked([offer, second], here, machines)).toBe("批量改派只能在原机器上带上下文");
  // The dialog says these next to the switch, so the confirmation doesn't say them a second time.
  expect(carryStatements([offer], there)).toContain("摘要会加密发送给 dev_b。");
  const lines = reassignLines(offer, there, true, false);
  expect(lines).toContain("会带上子会话摘要和已改文件清单。");
  expect(lines.filter(line => carryStatements([offer], there).includes(line))).toEqual([]);
  expect(reassignLines(offer, there, false, false)[0]).toBe("新的尝试在 dev_b 上，项目 web，运行时 Codex，模型 codex-1，权限最多「自动」。");
});

test("an agent that would refuse the subtask or stop again at once is not offered", () => {
  const offer = readSubtaskMoves(cardOf("thr_1", "dev_a"), "thr_1")!.reassign!;
  const why = (target: Parameters<typeof machine>[1], runtime: string, own: Parameters<typeof machine>[1] = {}) => {
    const row = reassignRows(offer, [machine("dev_a", own), machine("dev_b", target)], "dev_a").find(({ key }) => key === `dev_b:${runtime}`)!;
    return row.move ? "offered" : row.disabled;
  };
  expect(why({}, "agy")).toBe("offered");
  expect(why({}, "agy", { runsSubtaskProfiles: false })).toBe("dev_a 的 Bosun 版本不支持派发 Antigravity 子任务");
  expect(why({ permissionCaps: { agy: "read_only" } }, "agy")).toBe("Antigravity 不能只读运行，这台机器只允许它读");
  expect(why({ taskPolicy: { default: { decision: "reject" }, peers: [] } as never }, "codex")).toBe("这台机器拒绝来自当前机器的任务");
  const spent = machine("dev_b").runtimes.map(row => row.id === "agy"
    ? { ...row, limits: [{ kind: "five_hour", remaining: 0, limited: true, resetAt: Date.now() + 3_600_000 }] } : row) as never;
  expect(why({ runtimes: spent }, "agy")).toBe("它的用量也已用完，重置后再改派");
  expect(why({ runtimes: spent }, "codex")).toBe("offered");
});

test("the card says what became of an attempt that may still run", () => {
  const task = (moves: SubtaskItem["moves"], extra: Partial<SubtaskItem> = {}) =>
    ({ kind: "subtask", id: "tsk_1", parentThreadId: "thr_1", machineId: "dev_b", state: "failed", moves, ...extra }) as SubtaskItem;
  const say = (item: SubtaskItem, carried = false, notice?: string) =>
    moveNotes(item, { writer: "dev_a", nameOf: id => ({ dev_a: "A", dev_b: "B" })[id], carried, notice }).lines.join("\n");
  const retirement = { attempt: "tsk_1.a1", target: "dev_b", proof: "awaited" as const };
  expect(say(task({ retirement }))).toStartWith("原尝试仍在停止。请让 B 保持联网。");
  expect(say(task({ retirement: { ...retirement, target: "dev_a" } }))).toStartWith("原尝试在本机上还没有确认停止");
  expect(say(task({ retirement, giveUp: { attempt: "tsk_1.a1", target: "dev_gone" } }))).toStartWith("另一台机器 已从账号移除");
  expect(say(task({}), true)).toBe("上下文：待确认");
  expect(say(task({}), true, "上下文已送入（3 段，略去 0 段）")).toBe("上下文已送入（3 段，略去 0 段）");
  expect(removalNote([task({}, { state: "running", title: "改登录页" })], "dev_b")).toBe("移除后，“改登录页”需要在任务卡上放弃原尝试，才能继续。");
  expect(removalNote([task({})], "dev_b")).toBeUndefined();
});
