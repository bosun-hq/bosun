// 重试 (`task_retry`, protocol §8.8 "User retry") as the client sees it: what a task card must carry for the control to exist, when
// the control is shown, what the confirmation says, the signed body, and the words of every answer. Pure TypeScript.
import { describe, expect, test } from "bun:test";
import { commandDigest, retryActionDigest, TASK_RETRY_REASONS, type RecordBody, type RetryAction, type WorkspaceView } from "@bosun/protocol";
import {
  boundedText, canRetryAgain, retryConfirmation, retryContextOf, retryPressKey, RETRY_TEXT_PREVIEW_CHARS, subtaskRetryControl,
  subtaskRetryOf, TASK_RETRY_REJECTIONS, taskRetryBody, taskRetryFailure, taskRetryMessage, type RetryControlInput, type SubtaskRetry,
  type SubtaskRetryView, type TaskRetryFailureKind,
} from "../../apps/client/src/data/subtask-retry";
import { parseTaskCommandReply } from "../../apps/client/src/data/subtask-actions";
import { summarize, taskItem } from "../../apps/client/src/data/record-view";

const PARENT = "thr_abcdefghijklmnopqrstuvwxyz";
const TASK = "tsk_3";
const A1 = "tsk_3.a1";
const TEXT = "Run the unit tests in apps/client and report failures.";

function action(overrides: Partial<RetryAction> = {}): RetryAction {
  return {
    v: 1, orchestrationVersion: 1, thread: PARENT, task: TASK, from: A1, target: "dev_vm", project: "prj_pay", runtime: "codex",
    model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(TEXT),
    attachments: [], refs: [], dependencies: [], peers: [], includeResults: false, ...overrides,
  };
}

function retry(overrides: Record<string, unknown> = {}, act: Partial<RetryAction> = {}) {
  return { used: 0, limit: 3, mode: "auto_edit", action: action(act), ...overrides };
}

function card(offer: unknown, data: Record<string, unknown> = {}, ts = 100): RecordBody {
  return {
    item: TASK, kind: "task", run: "run_1", ts, status: "failed",
    data: {
      task: TASK, attempt: A1, state: "failed", target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, title: TEXT,
      contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false },
      ...(offer !== undefined && { retry: offer }), ...data,
    },
  };
}

describe("the card's offer", () => {
  test("a valid offer keeps its fields, the digest the command signs and the exact text", () => {
    const offer = subtaskRetryOf(card(retry()), PARENT)!;
    expect(offer).toEqual({ used: 0, limit: 3, mode: "auto_edit", action: action(), digest: retryActionDigest(action()), text: TEXT });
    expect(offer.digest).toBe(commandDigest(action()));
  });

  test("an omitted isolation is the shared workspace", () => {
    expect(subtaskRetryOf(card(retry(), { isolation: "shared" }), PARENT)).toBeDefined();
    expect(subtaskRetryOf(card(retry()), PARENT)).toBeDefined();
  });

  test.each([
    ["another parent thread", retry({}, { thread: "thr_other" })],
    ["another task", retry({}, { task: "tsk_4", from: "tsk_4.a1" })],
    ["another attempt", retry({}, { from: "tsk_3.a2" })],
    ["another target machine", retry({}, { target: "dev_other" })],
    ["another runtime", retry({}, { runtime: "claude" })],
    ["another project", retry({}, { project: "prj_other" })],
    ["a workspace the card does not have", retry({}, { workspace: "worktree", base: "0123456789abcdef0123456789abcdef01234567" })],
    ["the digest of another text", retry({}, { text: commandDigest("Something else") })],
    ["a limit that is not the contract's", retry({ limit: 4 })],
    ["no retry left", retry({ used: 3 })],
    ["a negative count", retry({ used: -1 })],
    ["the legacy mode name", retry({ mode: "auto" })],
    ["an extra key", { ...retry(), extra: true }],
    ["an action with an extra key", retry({ action: { ...action(), extra: 1 } })],
    ["an action missing a nullable key", retry({ action: (({ base: _b, ...rest }) => rest)(action()) })],
    ["a string", "retry"],
    ["null", null],
  ])("%s: no offer", (_name, offer) => {
    expect(subtaskRetryOf(card(offer), PARENT)).toBeUndefined();
  });

  test("the offer needs the text beside it, and no references or attachments in it", () => {
    const { contextSent: _context, ...withoutContext } = card(retry()).data;
    expect(subtaskRetryOf({ ...card(retry()), data: withoutContext }, PARENT)).toBeUndefined();
    expect(subtaskRetryOf(card(retry(), { contextSent: { text: TEXT, refs: ["ref_1"], attachments: [], parentHistory: false } }), PARENT)).toBeUndefined();
    expect(subtaskRetryOf(card(retry(), { contextSent: { text: TEXT, refs: [], attachments: ["att_1"], parentHistory: false } }), PARENT)).toBeUndefined();
  });

  test("a malformed offer never drops the card: the same card, without 重试", () => {
    const good = taskItem(card(undefined));
    for (const offer of [retry({ used: 3 }), retry({}, { text: commandDigest("tampered") }), { nonsense: true }]) {
      expect(taskItem(card(offer))).toEqual(good);
      const [row] = summarize(PARENT, "dev_writer", [card(offer)]).subtasks;
      expect(row?.task).toBe(TASK);
      expect(row?.state).toBe("failed");
      expect(row?.retry).toBeUndefined();
    }
  });

  test("the parent's summary row carries a valid offer with what the thread did since", () => {
    const items: RecordBody[] = [
      card(retry()),
      { item: "run_2", kind: "run", status: "completed", ts: 150, data: {} },
      { item: "run_0", kind: "run", status: "completed", ts: 50, data: {} },
    ];
    const [row] = summarize(PARENT, "dev_writer", items).subtasks;
    expect(row?.retry).toMatchObject({ used: 0, limit: 3, digest: retryActionDigest(action()), text: TEXT, turnsSince: 1 });
    expect(row?.retry?.duplicate).toBeUndefined();
  });
});

describe("what the parent thread did since", () => {
  const sibling = (data: Record<string, unknown>, ts: number): RecordBody => ({
    item: "tsk_9", kind: "task", ts, status: "completed",
    data: { task: "tsk_9", attempt: "tsk_9.a1", state: "done", title: "Another title", target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, ...data },
  });
  const title = (body: RecordBody) => `T:${String(body.data.title)}`;

  test("counts the turns that started after the attempt ended", () => {
    const runs = [10, 100, 101, 300].map((ts, n): RecordBody => ({ item: `run_${n}`, kind: "run", status: "completed", ts, data: {} }));
    expect(retryContextOf([card(retry()), ...runs], card(retry()), title).turnsSince).toBe(2);
  });

  test("a sibling with the same title or the same text that completed since is a possible duplicate", () => {
    expect(retryContextOf([sibling({ title: TEXT }, 200)], card(retry()), title).duplicate).toBe(`T:${TEXT}`);
    const sameText = sibling({ contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false } }, 200);
    expect(retryContextOf([sameText], card(retry()), title).duplicate).toBe("T:Another title");
  });

  test.each([
    ["finished before the attempt ended", sibling({ title: TEXT }, 50)],
    ["not done", sibling({ title: TEXT, state: "failed" }, 200)],
    ["another title and text", sibling({}, 200)],
    ["the same task", sibling({ title: TEXT, task: TASK }, 200)],
  ])("no duplicate: %s", (_name, body) => {
    expect(retryContextOf([body], card(retry()), title).duplicate).toBeUndefined();
  });
});

describe("the control", () => {
  const offer = subtaskRetryOf(card(retry()), PARENT)!;
  const input = (overrides: Partial<RetryControlInput> = {}): RetryControlInput => ({
    parent: PARENT, state: "failed", task: TASK, attempt: A1, retry: offer, current: true, port: true, capable: true, writable: true,
    connected: true, resultQueued: false, ...overrides,
  });

  test("shown with its count when every gate holds", () => {
    expect(subtaskRetryControl(input())).toEqual({ label: "重试", count: "0/3" });
    expect(subtaskRetryControl(input({ retry: { ...offer, used: 2 } }))).toEqual({ label: "重试", count: "2/3" });
  });

  test("each ended state the contract covers", () => {
    for (const state of ["failed", "cancelled", "not_started"] as const) expect(subtaskRetryControl(input({ state }))).toBeDefined();
    for (const state of ["done", "declined", "running", "queued", "cancelling", "unknown", "paused"] as const) {
      expect(subtaskRetryControl(input({ state }))).toBeUndefined();
    }
  });

  test.each([
    ["no offer", { retry: undefined }],
    ["no signed port", { port: false }],
    ["a writer without taskUserRetry, or unreachable", { capable: false }],
    ["a thread that is not writable here", { writable: false }],
    ["no connection", { connected: false }],
    ["not the task's current attempt", { current: false }],
    ["another parent thread", { parent: "thr_other" }],
    ["another attempt on the card", { attempt: "tsk_3.a2" }],
    ["an attempt of another task", { attempt: "tsk_4.a1" }],
    ["no task", { task: undefined }],
    ["an open start breaker (重新打开 instead)", { breaker: { chain: "chain_1", state: "open" } }],
    ["no retry left", { retry: { ...offer, used: 3 } }],
    ["a digest that is not the action's", { retry: { ...offer, digest: commandDigest("x") } }],
    ["a text whose digest is not the action's", { retry: { ...offer, text: "tampered" } }],
  ] as const)("hidden: %s", (_name, overrides) => {
    expect(subtaskRetryControl(input(overrides as Partial<RetryControlInput>))).toBeUndefined();
  });

  test("a closed breaker does not hide it", () => {
    expect(subtaskRetryControl(input({ breaker: { chain: "chain_1", state: "closed" } }))).toBeDefined();
  });

  test("a result still queued for the agent holds it, with one line that says why", () => {
    const control = subtaskRetryControl(input({ resultQueued: true }))!;
    expect(control.count).toBe("0/3");
    expect(control.disabled).toMatch(/结果.*队列/);
  });
});

describe("the confirmation", () => {
  const view = (overrides: Partial<SubtaskRetryView> = {}, act: Partial<RetryAction> = {}): SubtaskRetryView => {
    const offer = subtaskRetryOf(card(retry({}, act)), PARENT) as SubtaskRetry;
    return { ...offer, turnsSince: 0, ...overrides };
  };
  const all = (c: ReturnType<typeof retryConfirmation>) => [c.title, ...c.lines, ...c.warnings, c.textLabel].join("\n");
  const names = { machine: "开发机", project: "支付核心", runtime: "Codex" };

  test("says where it runs, what is reused, what the approval covers, the count and how the result travels", () => {
    const c = retryConfirmation({ retry: view(), ...names });
    const text = all(c);
    expect(c.title).toBe("重试这个子任务？");
    for (const needle of ["开发机", "Codex", "支付核心", "登记", "gpt-5.4", "与上一次尝试指定的相同", "共享工作区", "「自动编辑」",
      "新的子线程", "不会接续", "第 1 次重试", "0/3", "不会退回", "父线程可以接收时", "还没有运行新的回合", "完全相同"]) {
      expect(text).toContain(needle);
    }
    // Delivery is conditional: never a promise that the result is added to this thread.
    expect(text).not.toContain("添加到这个线程");
    expect(c.text).toBe(TEXT);
    expect(c.preview).toBe(TEXT);
    expect(c.truncated).toBe(false);
    expect(c.confirm).toBe("重试");
    expect(c.cancel).toBe("取消");
  });

  test("a default model is named as the runtime's current default, which may differ from what the ended attempt used", () => {
    const text = all(retryConfirmation({ retry: view({}, { model: "default", modelSource: "default", runtime: "codex" }), ...names }));
    expect(text).toContain("当前的默认模型");
    expect(text).toContain("可能与上一次实际使用的模型不同");
    expect(text).not.toContain("与上一次尝试指定的相同");
  });

  test("a schema, the turns since and a possible duplicate are said", () => {
    const c = retryConfirmation({ retry: view({ turnsSince: 4, duplicate: "跑单元测试", used: 2 }, { returns: commandDigest({ type: "object" }) }), ...names });
    const text = all(c);
    expect(text).toContain("结构化结果");
    expect(text).toContain("已经运行了 4 个回合");
    expect(text).toContain("“跑单元测试”");
    expect(text).toContain("可能是重复的");
    expect(text).toContain("第 3 次重试");
    expect(text).not.toMatch(/thr_|tsk_|dev_|prj_/);
  });

  test("a long text is bounded, with all of it behind 展开", () => {
    const long = `${"第一行\n".repeat(40)}${"字".repeat(2000)}`;
    const bounded = boundedText(long);
    expect(bounded.truncated).toBe(true);
    expect(bounded.preview.split("\n").length).toBeLessThanOrEqual(12);
    expect([...bounded.preview].length).toBeLessThanOrEqual(RETRY_TEXT_PREVIEW_CHARS + 1);
    expect(boundedText("字".repeat(5000)).preview.endsWith("…")).toBe(true);
    expect(boundedText("short")).toEqual({ preview: "short", truncated: false });
  });
});

describe("the command", () => {
  const digest = retryActionDigest(action());

  test("the closed task_retry body", () => {
    expect(taskRetryBody(PARENT, TASK, A1, digest, "approval_required")).toEqual({
      op: "task_retry", thread: PARENT, task: TASK, attempt: A1, action: digest, mode: "approval_required", origin: "user",
    });
  });

  test("never signs a malformed binding", () => {
    expect(() => taskRetryBody(PARENT, TASK, "tsk_4.a1", digest, "auto_edit")).toThrow();
    expect(() => taskRetryBody(PARENT, TASK, A1, "short", "auto_edit")).toThrow();
    expect(() => taskRetryBody(PARENT, TASK, A1, digest, "auto" as never)).toThrow();
    expect(() => taskRetryBody("", TASK, A1, digest, "auto_edit")).toThrow();
  });

  test("the reply keeps the reasons only a retry has; the other task commands still read them as internal_error", () => {
    const rejected = (reason: string) => ({ op: "command_result", replyTo: "cmd_1", outcome: "rejected", reason, at: 5 });
    for (const reason of [...TASK_RETRY_REASONS, "bind_mismatch", "runtime_unavailable", "unsupported_target", "unknown_project", "too_large", "read_only_thread"]) {
      expect(parseTaskCommandReply(rejected(reason), PARENT, TASK_RETRY_REJECTIONS)).toMatchObject({ reason });
      expect(parseTaskCommandReply(rejected(reason), PARENT)).toMatchObject({ reason: "internal_error" });
    }
    expect(parseTaskCommandReply(rejected("shiny_new"), PARENT, TASK_RETRY_REJECTIONS)).toMatchObject({ reason: "internal_error" });
  });
});

describe("answers", () => {
  const refusal = (reason: string) => ({ result: { outcome: "rejected", reason } });

  test.each([
    ["retry_limit", "retry_limit"], ["queue_full", "queue_full"], ["breaker_open", "breaker_open"], ["read_only", "read_only"],
    ["child_spawn_denied", "child_spawn_denied"], ["unknown_target", "unknown_target"], ["policy_rejected", "policy_rejected"],
    ["runtime_unavailable", "runtime_unavailable"], ["unsupported_target", "unsupported_target"], ["unknown_project", "unknown_project"],
    ["too_large", "too_large"], ["read_only_thread", "read_only_thread"], ["internal_error", "internal_error"],
    ["bind_mismatch", "changed"], ["stale_attempt", "stale"], ["closed", "closed"], ["busy", "busy"], ["invalid", "invalid"],
    ["unknown_thread", "unknown_thread"], ["not_target", "not_target"], ["unsupported_op", "unsupported"], ["not_client", "refused"],
    ["fork", "refused"], ["missing_checkpoint", "refused"], ["wrong_account", "refused"], ["unavailable", "failed"],
  ] as const)("a %s rejection is %s", (reason, kind) => {
    expect(taskRetryFailure(refusal(reason))).toEqual({ kind });
  });

  test("an uncertain answer is unknown; before signing nothing left", () => {
    expect(taskRetryFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } })).toEqual({ kind: "unknown" });
    expect(taskRetryFailure(new Error("timeout"))).toEqual({ kind: "unknown" });
    expect(taskRetryFailure({ code: "fork" }, false)).toEqual({ kind: "paused" });
    expect(taskRetryFailure({ code: "list_behind" }, false)).toEqual({ kind: "behind" });
    expect(taskRetryFailure(refusal("retry_limit"), false)).toEqual({ kind: "not_sent" });
  });

  const kinds: TaskRetryFailureKind[] = [
    "changed", "stale", "closed", "busy", "unknown_thread", "not_target", "invalid", "unsupported", "offline", "unknown", "not_sent",
    "paused", "behind", "refused", "failed", "retry_limit", "queue_full", "breaker_open", "read_only", "child_spawn_denied",
    "unknown_target", "policy_rejected", "runtime_unavailable", "unsupported_target", "unknown_project", "too_large", "read_only_thread",
    "internal_error",
  ];

  test("every outcome has its own words, none of them a reason code", () => {
    const messages = kinds.map(taskRetryMessage);
    expect(new Set(messages).size).toBe(kinds.length);
    for (const message of messages) {
      expect(message.length).toBeGreaterThan(4);
      expect(message).not.toMatch(/[a-z]+_[a-z]+/);
      expect(message).not.toContain("停止");
    }
  });

  test("the control comes back only where another press can help", () => {
    const again = kinds.filter(canRetryAgain).sort();
    expect(again).toEqual(["behind", "busy", "failed", "internal_error", "not_sent", "offline", "queue_full", "unknown", "unknown_thread"]);
    // A changed action brings the control back by itself, with the new action: the same one is never sent again.
    expect(canRetryAgain("changed")).toBe(false);
  });

  test("a press is tied to the attempt, state and action it confirmed", () => {
    const one = retryPressKey({ attempt: A1, state: "failed" }, { digest: "a", used: 0 });
    expect(retryPressKey({ attempt: A1, state: "failed" }, { digest: "b", used: 0 })).not.toBe(one);
    expect(retryPressKey({ attempt: "tsk_3.a2", state: "failed" }, { digest: "a", used: 0 })).not.toBe(one);
    expect(retryPressKey({ attempt: A1, state: "running" }, { digest: "a", used: 0 })).not.toBe(one);
    expect(retryPressKey({ attempt: A1, state: "failed" }, { digest: "a", used: 1 })).not.toBe(one);
  });
});

describe("a retry in a new worktree", () => {
  // Vector W1 of the contract: a version-1 action for a worktree at a SHA-1 base.
  const BASE = "89abcdef0123456789abcdef0123456789abcdef";
  const names = { machine: "开发机", project: "支付核心", runtime: "Codex" };
  const worktreeCard = (data: Record<string, unknown> = {}) =>
    card(retry({}, { workspace: "worktree", base: BASE }), { isolation: "worktree", ...data });
  const confirm = (extra: { earlier?: WorkspaceView; reason?: string } = {}) => {
    const offer = subtaskRetryOf(worktreeCard(), PARENT) as SubtaskRetry;
    return retryConfirmation({ retry: { ...offer, turnsSince: 0 }, ...names, ...extra });
  };
  const view = (state: WorkspaceView["state"], cleanupBlockers?: WorkspaceView["cleanupBlockers"]): WorkspaceView => ({
    id: "thr_child", owner: "dev_vm", branch: "bosun/thr_child", baseCommit: BASE, pinned: false, state, cleanAt: null,
    ...(cleanupBlockers && { cleanupBlockers }),
  });

  test("an offer validates on its card and signs vector W1's digest, base included", () => {
    const published: RetryAction = {
      v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_0005", from: "tsk_0005.a1", target: "dev_machineA",
      project: "prj_web", runtime: "claude", model: "default", modelSource: "default", workspace: "worktree", base: BASE,
      returns: null, text: commandDigest(TEXT), attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
    };
    const offered = subtaskRetryOf(card({ used: 0, limit: 3, mode: "auto_edit", action: published }, { isolation: "worktree",
      task: "tsk_0005", attempt: "tsk_0005.a1", target: { machine: "dev_machineA", runtime: "claude", project: "prj_web" } }),
    "thr_parent01")!;
    expect(offered.digest).toBe("Kbe8Hzvw_hav1cmhTDS28MkxI_uGT5EALT1Ji75pZ9c");
    expect(taskRetryBody("thr_parent01", "tsk_0005", "tsk_0005.a1", offered.digest, offered.mode).action).toBe(offered.digest);
  });

  test("says where it starts, what keeps it from starting and what the checks cannot see, naming an object, not a commit", () => {
    const confirmation = confirm();
    const lines = confirmation.lines.join("\n");
    expect(lines).toContain("工作区：新的工作树。启动前会检查它位于 ID 为 89abcdef0123 的对象所指的提交（这个对象是提交本身，或指向提交的附注标签），检查通过后才启动。");
    for (const needle of ["这次尝试不会启动，但这次重试的次数仍会计入", "没有 ID 恰好是它的对象", "未提交或未跟踪的改动", "索引里有被标记为隐藏的文件",
      "稀疏检出排除了部分文件", "这些检查是依次进行的", "切换到另一个干净的提交", "检查可能发现不了"]) {
      expect(lines).toContain(needle);
    }
    expect(lines).not.toContain("基于提交");
    expect(lines).not.toContain(BASE);
    expect(confirmation.base).toBe(BASE);
    // A shared retry says none of it.
    const offer = subtaskRetryOf(card(retry()), PARENT) as SubtaskRetry;
    const shared = retryConfirmation({ retry: { ...offer, turnsSince: 0 }, ...names, reason: "invalid_base" });
    expect(shared.base).toBeUndefined();
    expect([...shared.lines, ...shared.warnings].join("\n")).not.toMatch(/工作树|这个 ID/);
  });

  test.each([
    ["kept with changes", view("kept", ["changes"]), "上一次尝试的工作树里还有改动，它们留在原处，不会带到新的工作树。"],
    ["kept with a stash", view("kept", ["stash", "unverified"]), "上一次尝试的工作树里还有改动，它们留在原处，不会带到新的工作树。"],
    ["kept with detached commits", view("kept", ["detached_commits"]), "上一次尝试的工作树里还有改动，它们留在原处，不会带到新的工作树。"],
    ["kept unverified", view("kept", ["unverified"]), "上一次尝试的工作树保持原样，按它自己的清理计划处理。"],
    ["kept", view("kept"), "上一次尝试的工作树保持原样，按它自己的清理计划处理。"],
    ["active", view("active"), "上一次尝试的工作树保持原样，按它自己的清理计划处理。"],
    ["eligible", view("eligible"), "上一次尝试的工作树保持原样，按它自己的清理计划处理。"],
    ["cleaned", view("cleaned"), "上一次尝试的工作树已经清理。"],
    ["unknown", undefined, "上一次尝试的工作树（如果有）保持原样，这次重试不会改动或删除它。"],
  ])("says what happens to the earlier worktree: %s", (_name, earlier, line) => {
    expect(confirm(earlier ? { earlier } : {}).lines).toContain(line);
  });

  test("warns when the last attempt could not use the ID or the project", () => {
    const warning = "上一次尝试在那台机器上无法使用这个 ID 或项目。";
    for (const reason of ["invalid_base", "not_a_repo"]) {
      expect(confirm({ reason }).warnings).toContain(warning);
      const offer = subtaskRetryOf(worktreeCard({ reason }), PARENT) as SubtaskRetry;
      expect(retryConfirmation({ retry: { ...offer, turnsSince: 0, reason }, ...names }).warnings).toContain(warning);
    }
    expect(confirm({ reason: "conflict" }).warnings).not.toContain(warning);
    expect(confirm().warnings).not.toContain(warning);
    // The reason comes from the ended attempt's card.
    expect(retryContextOf([], worktreeCard({ reason: "invalid_base" }), () => "").reason).toBe("invalid_base");
    expect(retryContextOf([], worktreeCard(), () => "")).not.toHaveProperty("reason");
  });

  test("a worktree subtask that was not started says why in the worktree's words; other cards keep theirs", () => {
    const body = (data: Record<string, unknown>) => taskItem(card(undefined, data)).body;
    const ended = (reason: string, extra: Record<string, unknown> = { isolation: "worktree" }) =>
      body({ state: "not_started", reason, ...extra });
    expect(ended("conflict")).toBe("子任务的工作树和起点不一致，所以没有启动。");
    expect(ended("unavailable")).toBe("无法确认子任务工作树的状态（例如索引里有被标记为隐藏的文件，或检查没能完成），所以没有启动。");
    expect(ended("invalid_base")).toBe("目标机器的仓库里找不到这个起点，所以没有启动。");
    expect(ended("not_a_repo")).toBe("目标机器上这个项目不是 Git 仓库，无法创建工作树，所以没有启动。");
    expect(ended("unsupported_target")).toBe("目标机器没有接受这次启动（可能是它的版本不支持）。");
    expect(ended("invalid_schema")).toBe("目标机器没有接受这次启动要求（结果格式无效，或它的版本不支持）。");
    expect(ended("worktree_missing")).toBe("子任务的工作树已不存在");
    expect(ended("runtime_unavailable")).toBe("目标机器上的运行时现在不可用");
    expect(ended("invalid_schema", {})).toBe("结果格式要求无效，任务没有启动");
    expect(ended("conflict", { isolation: "shared" })).toBe("");
    expect(body({ state: "failed", reason: "invalid_schema", isolation: "worktree" })).toBe("结果格式要求无效，任务没有启动");
    expect(ended("invalid_schema", { isolation: "worktree", profile: "dsh_native_default" }))
      .toBe("目标机器的 Bosun 版本不支持 DSH 子任务");
  });
});
