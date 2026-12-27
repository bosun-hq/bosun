import { describe, expect, test } from "bun:test";
import { createAccount } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import {
  buildProjectHomes,
  buildWorkTasks,
  daemonText,
  DesktopBridgeDataSource,
  incomingTaskAttention,
  incomingTaskBlock,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  noticeItem,
  projectSource,
  readIncomingTask,
  rejectionText,
  taskDecideCommand,
  WebLiveSession,
  workTaskInput,
  type BosunDataSource,
  type BridgeSnapshotPayload,
  type Machine,
} from "./index.ts";

const HOUR = 3_600_000;
const DIGEST = "A".repeat(43);
const machine = (id: string, name: string, projects: { id: string; name: string; path: string }[] = []) =>
  ({ id, name, os: "Linux", online: true, lastSeen: "", projects, runtimes: [] }) as unknown as Machine;
const MACHINES = [machine("dev_target", "工作站", [{ id: "prj_1", name: "bosun", path: "/srv/bosun" }]), machine("dev_source", "MacBook")];
const nameOf = (id: string) => MACHINES.find(m => m.id === id)?.name;

function request(data: Record<string, unknown> = {}, status = "pending"): RecordBody {
  return {
    item: "req_1",
    kind: "task_request",
    ts: 1_000,
    status,
    data: {
      request: "req_1", source: "dev_source", task: "tsk_1", attempt: "tsk_1.a1", spawnDigest: DIGEST, project: "prj_1",
      runtime: "codex", mode: "auto", textPreview: "修好缓存", expiresAt: Date.now() + HOUR, policyRevision: 3, ...data,
    },
  } as RecordBody;
}
const read = (body: RecordBody) => readIncomingTask(body, { threadId: "thr_in", target: "dev_target" }, { machines: MACHINES, nameOf })!;

const HEADER = {
  item: "itm_thread", kind: "thread", ts: 1, status: "completed",
  data: { machine: "dev_target", runtime: "bosun", mode: "read_only", project: { id: "incoming_tasks", path: "" }, purpose: "incoming_tasks" },
} as RecordBody;

describe("a task from another machine", () => {
  test("says who asks, where it runs and what it may do", () => {
    expect(read(request())).toMatchObject({
      sourceName: "MacBook", targetName: "工作站", targetOnline: true, mode: "auto", text: "修好缓存", textComplete: true, state: "pending",
      location: { project: "bosun", path: "/srv/bosun", runtime: "Codex" },
    });
    expect(read(request({ expiresAt: Date.now() - 1 })).state).toBe("expired");
    expect(read(request({ reason: "withdrawn" }, "cancelled")).state).toBe("withdrawn");
    expect(read(request({ decision: "accept", decidedBy: "dev_x", at: 1 }, "completed")).state).toBe("accepted");
  });

  test("can be accepted only when the whole text is here", () => {
    const whole = "改".repeat(500);
    // The daemon keeps whole characters only, so 341 characters of three bytes are 1023 bytes.
    const preview = "改".repeat(341);
    const cut = read(request({ textPreview: preview }));
    expect(cut.textComplete).toBe(false);
    expect(incomingTaskBlock(cut, true)).toMatchObject({ decline: true, reason: expect.stringContaining("看不到全文") });

    const full = read(request({ textPreview: preview, text: whole }));
    expect(full).toMatchObject({ text: whole, textComplete: true });
    expect(incomingTaskBlock(full, true)).toBeUndefined();
    // A record whose text does not begin like its preview is damaged.
    expect(read(request({ textPreview: preview, text: "别的".repeat(400) }))).toBeUndefined();
  });

  test("is blocked offline, after its end, and for a profile this client does not know", () => {
    expect(incomingTaskBlock(read(request()), false)?.decline).toBe(false);
    expect(incomingTaskBlock({ ...read(request()), targetOnline: false }, true)?.reason).toContain("不在线");
    expect(incomingTaskBlock(read(request({ expiresAt: 1 })), true)?.reason).toContain("过期");
    expect(incomingTaskBlock(read(request({ profile: "future" })), true)?.reason).toContain("更新");
  });

  test("is signed with the request it was shown, and never remembered with a profile", () => {
    expect(taskDecideCommand(request(), "accept", true)).toEqual({
      op: "task_decide", task: "tsk_1", attempt: "tsk_1.a1", request: "req_1", spawnDigest: DIGEST, decision: "accept", remember: true,
    });
    const profiled = request({ profile: "agy_native_default", runtime: "agy", mode: "approval_required" });
    const command = taskDecideCommand(profiled, "decline", true);
    expect(command).toMatchObject({ profile: "agy_native_default", decision: "decline" });
    expect(command).not.toHaveProperty("remember");
  });

  test("is decided once when the machine asks for itself", () => {
    expect(read(request()).onceOnly).toBe(false);
    expect(read(request({ source: "dev_target" })).onceOnly).toBe(true);
  });

  test("says that it belongs to no project instead of the daemon's name for that", () => {
    const task = read(request({ project: "prj_default" }));
    expect(task.location).toMatchObject({ project: "", workspaceMode: "scratch" });
    expect(task.location.projectId).toBeUndefined();
    expect(incomingTaskAttention(task).subtitle).toBe("来自“MacBook”，在“工作站”运行，不属于任何项目");
    expect(incomingTaskAttention(read(request())).subtitle).toBe("来自“MacBook”，在“工作站”的 bosun 运行");
  });

  test("shows the model of its thread, which only the machine's own task has already", () => {
    const locationOf = (id: string) => (id === "tsk_1" ? { ...read(request()).location, model: "gpt-6", effort: "high" } : undefined);
    const at = (source: string) =>
      readIncomingTask(request({ source }), { threadId: "thr_in", target: "dev_target" }, { machines: MACHINES, nameOf, locationOf })!.location;
    expect(at("dev_target")).toMatchObject({ model: "gpt-6", effort: "high" });
    expect(at("dev_source").model).toBe("");
  });
});

/** What both the browser and the desktop client have to show. */
function expectShown(source: BosunDataSource) {
  expect(source.threads().map(t => t.id)).not.toContain("thr_in");
  expect(source.thread("thr_in")).toBeUndefined();
  expect(source.attentionItems()).toMatchObject([{ kind: "task_request", itemId: "req_1", title: "修好缓存" }]);
  const tasks = buildWorkTasks(workTaskInput(source));
  expect(tasks).toMatchObject([{ status: "needs_you", project: { name: "bosun" }, incoming: { requestId: "req_1" } }]);
  const homes = buildProjectHomes(source.machines(), source.threads());
  const own = projectSource(source, homes, homes.list.find(h => h.name === "bosun")!.key);
  expect(own.incomingTasks!()).toHaveLength(1);
  expect(own.attentionItems()).toHaveLength(1);
  expect(projectSource(source, homes, null).attentionItems()).toHaveLength(0);
}

describe("data sources", () => {
  test("the browser hides the request thread, shows the request and signs the decision", async () => {
    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8787/ws",
      accountId: createAccount().keys.account,
      keyStore: new MemoryDeviceKeyStore(),
      localStore: new MemoryLocalStore(),
    });
    const inner = session as unknown as {
      state: string;
      machinesMap: Map<string, Machine>;
      threadsMap: Map<string, unknown>;
      emptySnapshot(id: string, machine: string): unknown;
      projectRecord(snap: unknown, body: RecordBody, pos: object, first: object, writer: string): void;
      signDispatchAndAwaitAck(...args: unknown[]): Promise<unknown>;
    };
    for (const m of MACHINES) inner.machinesMap.set(m.id, m);
    const write = (body: RecordBody, seq: number) => {
      const snap = inner.threadsMap.get("thr_in") ?? inner.emptySnapshot("thr_in", "dev_target");
      inner.threadsMap.set("thr_in", snap);
      inner.projectRecord(snap, body, { epoch: 0, seq }, { epoch: 0, seq }, "dev_target");
    };
    write(HEADER, 1);
    expect(session.threads()).toEqual([]);
    write(request(), 2);
    expectShown(session);

    const sent: unknown[][] = [];
    inner.signDispatchAndAwaitAck = async (...args) => {
      sent.push(args);
      return { result: { rememberSkipped: true } };
    };
    await expect(session.decideIncomingTask("thr_in:req_1", "accept", true)).rejects.toMatchObject({ code: "not_sent" });
    inner.state = "connected";
    expect(await session.decideIncomingTask("thr_in:req_1", "accept", true)).toEqual({ rememberSkipped: true });
    expect(sent).toEqual([["dev_target", expect.objectContaining({ op: "task_decide", remember: true }), undefined, { persistOutbox: false }]]);

    write(request({ source: "dev_target" }), 3);
    await session.decideIncomingTask("thr_in:req_1", "accept", true);
    expect(sent.pop()![1]).not.toHaveProperty("remember");

    write(request({ textPreview: "改".repeat(341) }), 3);
    // What the source machine says its task is does not count: only the target knows what it would run.
    inner.threadsMap.set("thr_src", inner.emptySnapshot("thr_src", "dev_source"));
    inner.projectRecord(inner.threadsMap.get("thr_src"), {
      item: "itm_a", kind: "approval_request", ts: 1, status: "completed",
      data: { action: { input: { tasks: [{ task: "tsk_1", attempt: "tsk_1.a1", text: "改".repeat(500) }] } } },
    } as unknown as RecordBody, { epoch: 0, seq: 1 }, { epoch: 0, seq: 1 }, "dev_source");
    await expect(session.decideIncomingTask("thr_in:req_1", "accept", false)).rejects.toMatchObject({ code: "not_sent" });
    expect(sent).toHaveLength(1);
    inner.threadsMap.delete("thr_src");
    const parent = inner.emptySnapshot("thr_par", "dev_source") as { items: unknown[] };
    inner.projectRecord(parent, {
      item: "itm_t", kind: "task", ts: 1, status: "waiting", data: { task: "tsk_1", attempt: "tsk_1.a1", state: "pending_policy" },
    } as unknown as RecordBody, { epoch: 0, seq: 1 }, { epoch: 0, seq: 1 }, "dev_source");
    expect(parent.items).toMatchObject([{ kind: "subtask", state: "queued", currentAction: "等待在目标机器上接受" }]);
    write(request({ decision: "accept", decidedBy: "dev_x", at: 1 }, "completed"), 4);
    expect(session.incomingTasks()).toEqual([]);
    expect(session.attentionItems()).toEqual([]);
    // A replay does not bring it back.
    write(request(), 2);
    expect(session.incomingTasks()).toEqual([]);
    session.close?.();
  });

  test("the desktop client does the same through the bridge", async () => {
    const actions: Record<string, unknown>[] = [];
    const bridgeMachine = (m: Machine) => ({ id: m.id, name: m.name, platform: "linux", online: true, lastSeenMs: 1, runtimes: [] });
    const snapshot = {
      state: {
        connectionState: "connected",
        authState: "signed_in",
        machines: MACHINES.map(bridgeMachine),
        projects: [{ id: "prj_1", machineId: "dev_target", name: "bosun", path: "/srv/bosun" }],
        threads: [],
        attention: [],
        subtasks: [],
        incomingTasks: [{ threadId: "thr_in", machineId: "dev_target", record: request() }],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [] },
      },
      threadDetails: { thr_in: {} },
    } as unknown as BridgeSnapshotPayload;
    let refuse: string | null = null;
    const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:41999", token: "tok", client: "bosun-desktop" }, snapshot, {
      fetchImpl: async (_url, init) => {
        if (init?.body) actions.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return refuse
          ? new Response(JSON.stringify({ ok: false, error: `Command rejected by daemon: ${refuse}`, code: refuse }), { status: 400 })
          : new Response(JSON.stringify({ ok: true, outcome: { kind: "incomingTaskDecided", rememberSkipped: false } }), { status: 200 });
      },
    });
    expectShown(bridge);
    expect(await bridge.decideIncomingTask("thr_in:req_1", "decline", true)).toEqual({});
    expect(actions).toEqual([{ kind: "decideIncomingTask", threadId: "thr_in", requestId: "req_1", accept: false, remember: true }]);
    snapshot.state.incomingTasks![0]!.record = request({ source: "dev_target" });
    await bridge.decideIncomingTask("thr_in:req_1", "accept", true);
    expect(actions[1]).toMatchObject({ accept: true, remember: false });
    refuse = "stale_task";
    await expect(bridge.decideIncomingTask("thr_in:req_1", "accept", false)).rejects.toMatchObject({
      code: "stale_task", message: rejectionText("stale_task"),
    });
    bridge.close();
  });
});

describe("texts from the machine", () => {
  test("known texts become Chinese and name machines", () => {
    expect(daemonText("Confirmed scope for 2 subtask(s): untrusted_remote_target:dev_target, strict_caller_mode", nameOf)).toBe(
      "要派发 2 个子任务：“工作站”还没有设为自动接受任务；这个线程的权限要求逐项批准",
    );
    expect(daemonText("Confirmed scope for 1 subtask(s): untrusted_remote_target:dev_gone", nameOf)).not.toContain("dev_gone");
    expect(daemonText("Waiting for target approval")).toBe("等待在目标机器上接受");
    expect(daemonText("Target ended task (NotStarted): expired")).toBe("等待太久，任务已经过期，没有运行。");
    expect(daemonText("Blocked: 用哪个端口？")).toBe("等待回答：用哪个端口？");
  });

  test("anything unknown stays as it is", () => {
    for (const text of ["Fix the cache", "Confirmed scope for 1 subtask(s): new_reason:dev_target", ""]) expect(daemonText(text, nameOf)).toBe(text);
    expect(rejectionText("brand_new")).not.toContain("brand_new");
  });

  test("a notice with a code says something, and one that another row shows says nothing", () => {
    const notice = (data: object) => noticeItem("notice", "n", data as Record<string, unknown>, 1);
    const notRun = (data: object) => notice({ code: "task_not_run", text: "The user declined the task.", ...data })!.title;
    expect(notRun({ state: "declined", reason: null })).toBe("这个任务被拒绝了，没有运行。");
    expect(notRun({ state: "not_started", reason: "expired" })).toContain("过期");
    expect(notRun({ state: "cancelled", reason: "withdrawn" })).toContain("取消");
    expect(notice({ code: "interrupt_requested", text: "Interrupt requested" })).toMatchObject({ title: "已停止", quiet: true });
    expect(notice({ code: "settings_changed", model: "opus" })).toBeNull();
    expect(notice({ code: "task_result_delivered" })).toBeNull();
    expect(notice({ code: "agy_action_not_asked", text: "Antigravity edited a file" })!.title).toContain("未经询问");
    expect(notice({ code: "agy_ended_declined", text: "The action was declined" })!.title).toContain("没有执行");
    expect(notice({ code: "agy_silent", text: "Antigravity has reported nothing" })!.body).toContain("停止");
    expect(noticeItem("error", "n", { class: "permission_error", message: "This Antigravity version was stopped on this writer" }, 1)).toBeNull();
    expect(notice({ code: "cursor_quarantined" })!.title).toBe("这个版本的 Cursor CLI 已停用");
    expect(notice({ code: "runtime_auth_retry", text: "Authentication failed. The runtime is retrying." })).toMatchObject({ tone: "warning" });
    expect(notice({ code: "constructor", text: "own\u202e words", level: "warning" })).toMatchObject({ tone: "warning", title: "own words" });
    expect(noticeItem("error", "n", { message: "Reconnecting", willRetry: true }, 1)).toMatchObject({ tone: "neutral", title: "运行时遇到临时错误，已自动重试" });
    // Another program holds the session: that is what the person can change, not an account or a folder.
    const held = { class: "permission_error", code: "thread_writer_conflict", retryable: true, message: "This thread is open in another Codex client. Close it there, then try again." };
    const warning = { tone: "warning", title: "另一个 Codex 客户端正在使用这条会话", body: "请先在那里关闭这条会话，再回到这里重试。", detail: held.message, code: held.code };
    expect(noticeItem("error", "n", held, 1)).toMatchObject(warning);
    expect(noticeItem("error", "n", { code: held.code, message: held.message }, 1)).toMatchObject(warning);
    expect(noticeItem("error", "n", { ...held, willRetry: true }, 1)).toMatchObject({ tone: "neutral", title: "运行时遇到临时错误，已自动重试" });
    expect(noticeItem("error", "n", { class: "permission_error", message: "Access denied" }, 1)).toMatchObject({ tone: "danger", title: "没有权限", detail: "Access denied" });
    expect(noticeItem("error", "n", { class: "permission_error", code: "something_new", message: "Access denied" }, 1)).toMatchObject({ tone: "danger", title: "没有权限" });
    expect(noticeItem("error", "n", { message: "boom" }, 1)).toMatchObject({ tone: "danger", title: "出错了", detail: "boom" });
    expect(noticeItem("error", "n", { class: "runtime_unavailable", message: "Claude Code could not start (bad_config)" }, 1)).toMatchObject({
      title: "运行时不可用", body: expect.stringContaining("没能启动"), detail: "Claude Code could not start (bad_config)",
    });
    expect(noticeItem("error", "n", { class: "provider_error", message: "模型没有回应" }, 1)).toMatchObject({ body: "模型没有回应" });
  });
});
