// Native-mediated execution profiles as the client sees them (apps/client/src/data/native-profiles.ts and the modules that read
// it): when DSH is offered, what a thread header says, the adoption confirmation, what a spawn approval, an incoming request, a
// task card and a retry offer carry, the policy switch, the delegation picker, and the signed bodies. Pure TypeScript; all data
// is synthetic.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";
import { commandDigest, retryActionDigest, type MachineTaskPolicy, type RecordBody, type RetryAction, type TaskProfilePolicy } from "@bosun/protocol";
import {
  adoptionConfirmation, adoptionOutcomeText, approvalForTask, approvalProfileOf, awaitingSourceApproval, dispatchProfileBlock,
  dispatchProfileNotes, dispatchProfileReasons, dshConsentSheet, dshStatement, incomingProfileView, policyProfileControl,
  POLICY_PROFILE_OUTDATED, profileName, profileOffer, profileRefusalText, profilesPatch, profileTaskReasonText, sourceApprovalView,
  switchProfile, targetProfileExpectation, threadProfileChip, threadProfileExplainer, threadProfileOf,
} from "../../apps/client/src/data/native-profiles";
import { dispatchInstruction, dispatchTargets } from "../../apps/client/src/data/dispatch-targets";
import { incomingReviewKey, incomingTaskRecord } from "../../apps/client/src/data/incoming-tasks";
import { retryConfirmation, subtaskRetryOf } from "../../apps/client/src/data/subtask-retry";
import { summarize, taskItem, timelineItem } from "../../apps/client/src/data/record-view";
import { subtaskStateText } from "../../apps/client/src/data/subtask-copy";
import { batchKey } from "../../apps/client/src/data/approval-batch";
import { reviewEligible } from "../../apps/client/src/data/approval-review";
import { threadCreateBody } from "../../apps/client/src/commands/thread-creation";
import { withProfileOffers, runtimeCatalogs } from "../../apps/client/src/models";
import type { ApprovalItem, Machine } from "../../apps/client/src/data/types";
import { offerBadge, offerMetaLine, offerNotes } from "../../apps/client/src/ui/incomingTasksModel";

const DSH = "dsh_native_default";
const AGY = "agy_native_default";
const runtime = (id: RuntimeSummary["id"], extra: Partial<RuntimeSummary> = {}): RuntimeSummary =>
  ({ id, version: "1.0.0", login: "logged_in", accountCount: 1, healthy: true, limits: [], ...extra });
const machine = (id: string, name: string, extra: Partial<Machine> = {}): Machine =>
  ({ id, name, online: true, lastSeen: "刚刚", runtimes: [runtime("claude"), runtime("dsh")], ...extra });
const policy = (extra: Partial<MachineTaskPolicy> = {}): MachineTaskPolicy => ({
  revision: 4, cap: null, localCap: null,
  default: { decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all" }, peers: [], ...extra,
});
const settings = (taskPolicy: MachineTaskPolicy) => ({ daemonVersion: "0.1.0", registeredProjects: 2, labelRevision: 0, taskPolicy });
const profilePolicy = (extra: Partial<TaskProfilePolicy> = {}): TaskProfilePolicy => ({ revision: 4, default: [], peers: [], ...extra });
const ids = /\b(?:dev|thr|prj)_[A-Za-z0-9]+/;

describe("offering DSH for a new thread or a switch", () => {
  test("offered only when the writer's verified DSH row lists the profile; otherwise one line says why", () => {
    expect(profileOffer(machine("dev_a", "Mac mini", { runtimes: [runtime("dsh", { profiles: [DSH] })] }), "dsh"))
      .toEqual({ offered: true, profile: DSH });
    expect(profileOffer(machine("dev_a", "Mac mini"), "dsh"))
      .toEqual({ offered: false, reason: "Mac mini 上的 Bosun 需要更新后才能使用 DSH。" });
    // A writer that knows profiles but does not list DSH's: the machine switched it off.
    expect(profileOffer(machine("dev_a", "Mac mini", { taskProfileChildren: true }), "dsh"))
      .toEqual({ offered: false, reason: "Mac mini 已关闭 DSH 执行配置，现在不能用 DSH。" });
    expect(profileOffer(machine("dev_a", "Mac mini"), "claude")).toBeUndefined();
  });

  test("new model catalogs hide DSH even if the writer advertises its legacy profile", () => {
    const host = machine("dev_a", "Mac mini", { runtimes: [
      runtime("claude"), runtime("codex"), runtime("agy", { profiles: [AGY] }),
      runtime("dsh", { profiles: [DSH] }), runtime("cursor", { profiles: ["cursor_native_default"] }),
    ] });
    expect(profileOffer(host, "dsh")).toEqual({ offered: true, profile: DSH });
    const catalogs = runtimeCatalogs(host, ["Claude Code", "Codex", "Antigravity", "DSH", "Cursor"]);
    expect(catalogs.map(catalog => [catalog.runtime, catalog.disabled])).toEqual([
      ["Claude Code", false], ["Codex", false], ["Antigravity", false],
    ]);
    expect(withProfileOffers([...catalogs, { runtime: "DSH", models: [] }, { runtime: "Cursor", models: [] }], host))
      .toEqual(catalogs);
  });

  test("the consent sheet names where and what, states the profile in full, and says it is shown every time", () => {
    const sheet = dshConsentSheet("Mac mini", { kind: "create", project: "pay-core" });
    expect(sheet.title).toBe("使用 DSH");
    expect(sheet.intro).toBe("在 Mac mini 上用 DSH 新建线程（项目：pay-core），线程会记录 DSH 执行配置。");
    expect(sheet.lines).toEqual(dshStatement("Mac mini"));
    expect(sheet.lines.join("\n")).toContain("从不替你作答");
    expect(sheet.lines.join("\n")).toContain("还没有测量过");
    expect(sheet.lines.join("\n")).toContain("运行 Bosun 的系统用户的权限");
    expect(sheet.lines.join("\n")).toContain("Bosun 权限规则");
    expect(sheet.footer).toContain("每次选择 DSH 时都会显示");
    expect(dshConsentSheet("Mac mini", { kind: "scratch" }).intro).toBe("在 Mac mini 上用 DSH 新建临时线程，线程会记录 DSH 执行配置。");
    expect(dshConsentSheet("Mac mini", { kind: "switch", thread: "修复登录", from: "Codex" }).intro)
      .toBe("把线程“修复登录”从 Codex 换成 DSH（在 Mac mini 上），线程会记录 DSH 执行配置。");
  });

  test("the switch confirmation carries the consent and the profile, or why it cannot be confirmed", () => {
    const offered = machine("dev_a", "Mac mini", { runtimes: [runtime("dsh", { profiles: [DSH] })] });
    expect(switchProfile(offered, "DSH", "修复登录", "Codex")).toMatchObject({ profile: DSH, sheet: { title: "使用 DSH" } });
    expect(switchProfile(machine("dev_a", "Mac mini"), "DSH", "修复登录", "Codex"))
      .toEqual({ blocked: "Mac mini 上的 Bosun 需要更新后才能使用 DSH。" });
    expect(switchProfile(offered, "Codex", "修复登录", "DSH")).toBeUndefined();
  });

  test("a creation names the profile only for its own runtime", () => {
    const body = threadCreateBody({ machineId: "dev_a", runtime: "dsh", projectId: null, profile: DSH }, { thread: "thr_1", nonce: "n" });
    expect(body).toMatchObject({ op: "thread_create", runtime: "dsh", profile: DSH, project: null });
    expect(() => threadCreateBody({ machineId: "dev_a", runtime: "codex", projectId: null, profile: DSH }, { thread: "thr_1", nonce: "n" }))
      .toThrow();
    expect(threadCreateBody({ machineId: "dev_a", runtime: "codex", projectId: null }, { thread: "thr_1", nonce: "n" })).not.toHaveProperty("profile");
  });
});

describe("a thread's header profile", () => {
  test("valid only for its runtime and epoch; absent and stale profiles read as missing; other runtimes need none", () => {
    expect(threadProfileOf({ runtime: "dsh", runtimeEpoch: 2, profile: { id: DSH, runtimeEpoch: 2 } })).toEqual({ kind: "valid", profile: DSH });
    expect(threadProfileOf({ runtime: "dsh", profile: { id: DSH, runtimeEpoch: 0 } })).toEqual({ kind: "valid", profile: DSH });
    expect(threadProfileOf({ runtime: "dsh" })).toEqual({ kind: "missing", runtime: "dsh", recorded: false });
    expect(threadProfileOf({ runtime: "dsh", runtimeEpoch: 3, profile: { id: DSH, runtimeEpoch: 2 } }))
      .toEqual({ kind: "missing", runtime: "dsh", recorded: true });
    expect(threadProfileOf({ runtime: "dsh", profile: { id: "dsh_native_default" } })).toEqual({ kind: "missing", runtime: "dsh", recorded: true });
    expect(threadProfileOf({ runtime: "codex", profile: { id: DSH, runtimeEpoch: 0 } })).toEqual({ kind: "none" });
  });

  test("the chip, the marker and the explainer", () => {
    expect(threadProfileChip({ kind: "valid", profile: DSH })).toEqual({ text: "DSH 执行配置", tone: "neutral" });
    expect(threadProfileChip({ kind: "missing", runtime: "dsh", recorded: false })).toEqual({ text: "DSH · 未记录执行配置", tone: "warning" });
    const missing = { kind: "missing", runtime: "dsh", recorded: false } as const;
    expect(threadProfileExplainer(missing, { machine: "Mac mini", offer: { offered: true, profile: DSH }, writable: true })?.adopt).toBe("记录执行配置…");
    expect(threadProfileExplainer(missing, { machine: "Mac mini", offer: { offered: false, reason: "需要更新" }, writable: true }))
      .toMatchObject({ unavailable: "需要更新" });
    expect(threadProfileExplainer(missing, { machine: "Mac mini", offer: { offered: true, profile: DSH }, writable: false })?.adopt).toBeUndefined();
  });

  test("the summary carries the header's profile state", () => {
    const header = (data: Record<string, unknown>): RecordBody =>
      ({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: { machine: "dev_a", runtime: "dsh", ...data } });
    expect(summarize("thr_1", "dev_a", [header({})]).executionProfile).toEqual({ kind: "missing", runtime: "dsh", recorded: false });
    expect(summarize("thr_1", "dev_a", [header({ profile: { id: DSH, runtimeEpoch: 0 } })]).executionProfile).toEqual({ kind: "valid", profile: DSH });
    expect(summarize("thr_1", "dev_a", [header({ runtime: "codex" })]).executionProfile).toBeUndefined();
  });

  test("the adoption confirmation names the thread, machine and runtime, the recovered state, what it means and that held work may run", () => {
    const view = adoptionConfirmation({ thread: "修复登录", machine: "Mac mini", runtime: "DSH", recorded: false, queued: 2 });
    expect(view.title).toBe("为这个线程记录执行配置？");
    expect(view.lines[0]).toBe("线程：“修复登录”，在 Mac mini 上用 DSH 运行。");
    expect(view.lines[1]).toBe("这个线程是在 Bosun 记录执行配置之前开始的，至今没有记录过执行配置。");
    expect(view.lines.join("\n")).toContain("签名同意");
    expect(view.statement).toEqual(dshStatement("Mac mini"));
    expect(view.warnings).toEqual(["这个线程有 2 条排队的消息。记录之后，它们和其他被暂停的工作可能会接着运行。"]);
    expect(adoptionConfirmation({ thread: "t", machine: "m", runtime: "DSH", recorded: true, queued: 0 }).lines[1]).toContain("已不适用");
    expect(view.confirm).toBe("记录执行配置");
  });

  test("every refusal has its own line", () => {
    for (const code of ["stale_runtime", "unsupported_setting", "runtime_unavailable", "denied"]) {
      expect(adoptionOutcomeText(code)).not.toBe(adoptionOutcomeText("unknown"));
      expect(profileRefusalText(code)).toBeDefined();
    }
    expect(new Set(["stale_runtime", "unsupported_setting", "runtime_unavailable", "denied"].map(adoptionOutcomeText)).size).toBe(4);
    expect(adoptionOutcomeText(undefined)).toContain("等待机器确认");
  });
});

describe("the source approval card", () => {
  const single = (input: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
    request: "apr_1", type: "tool", bind: "b", native: null, choices: ["approve_once", "decline"], scope: ["once"], profile: DSH,
    action: { server: "bosun", name: "spawn_task", input: { task: "tsk_1", attempt: "tsk_1.a1", target: "dev_b", project: "prj_x", runtime: "dsh",
      mode: "approval_required", text: "Run the tests", profile: DSH, ...input } },
    ...data,
  });
  const batch = (tasks: Record<string, unknown>[], top: unknown = DSH) => ({
    request: "apr_2", type: "tool", bind: "b", native: null, choices: ["approve_once", "decline"], scope: ["once"], profile: top,
    action: { server: "bosun", name: "spawn_tasks", input: { profile: top, tasks } },
  });
  const entry = (task: string, extra: Record<string, unknown> = {}) =>
    ({ task, attempt: `${task}.a1`, target: "dev_b", project: "prj_x", runtime: "dsh", text: `Task ${task}`, profile: DSH, dependencies: [], ...extra });

  test("a single spawn binds its profile; the view names machine and project, never ids, and is once only", () => {
    const profile = approvalProfileOf(single());
    expect(profile).toEqual({ state: "bound", profile: DSH, batch: false,
      entries: [{ target: "dev_b", runtime: "dsh", project: "prj_x", title: "Run the tests", covered: true }] });
    const view = sourceApprovalView(profile as Extract<typeof profile, { state: "bound" }>, {
      machine: id => id === "dev_b" ? "Build box" : "其他机器", project: () => "pay-core", source: "dev_a",
      target: () => ({ machineSettings: settings(policy()), taskProfilePolicy: profilePolicy() }),
    });
    expect(view.title).toBe("派发 DSH 子任务 · 执行配置需你批准");
    expect(view.targets).toEqual(["子任务将在 Build box · DSH · pay-core 上运行，使用 DSH 执行配置。"]);
    expect(view.statement).toEqual(dshStatement("Build box"));
    expect(view.once).toContain("每次派发、每次重试都需要重新批准");
    expect(view.expectations).toEqual(["如果任务符合 Build box 的接单条件，它还会请那边的用户单独批准这一次。"]);
    expect(view.approve).toBe("批准这一次");
    for (const line of [...view.targets, ...view.statement, view.once, ...view.expectations]) expect(line).not.toMatch(ids);
  });

  test("a batch shows the one bound profile and which entries this signature covers", () => {
    const profile = approvalProfileOf(batch([entry("tsk_1"), entry("tsk_2", { dependencies: ["tsk_1"] }),
      { task: "tsk_3", attempt: "tsk_3.a1", target: "dev_b", project: "prj_x", runtime: "codex", text: "c", dependencies: [] }]));
    expect(profile).toMatchObject({ state: "bound", batch: true });
    const bound = profile as Extract<typeof profile, { state: "bound" }>;
    expect(bound.entries.map(e => [e.title, e.covered])).toEqual([["Task tsk_1", true], ["Task tsk_2", false]]);
    const view = sourceApprovalView(bound, { machine: () => "Build box", project: () => "pay-core", source: "dev_a", target: () => undefined });
    expect(view.targets[0]).toBe("这批任务中有 2 个使用 DSH 执行配置：");
    expect(view.targets[2]).toContain("派发时会另外请你批准");
    expect(view.expectations).toEqual(["无法根据已公布的接单策略判断 Build box 是否还会单独请求批准。"]);
  });

  test.each([
    ["a profile id this client does not know", single({ profile: "xyz_profile" }, { profile: "xyz_profile" }), "unknown"],
    ["a known profile that cannot run as a child", single({ profile: "cursor_native_default", runtime: "cursor" }, { profile: "cursor_native_default" }), "unknown"],
    ["the two places disagree", single({ profile: DSH }, { profile: "agy_native_default" }), "malformed"],
    ["only the action names it", single({}, { profile: undefined }), "malformed"],
    ["a profile for another runtime", single({ runtime: "codex" }), "malformed"],
    ["a non-string profile", single({ profile: 3 }, { profile: 3 }), "malformed"],
    ["a batch entry with another profile", batch([entry("tsk_1", { profile: "agy_native_default" })]), "malformed"],
    ["a batch DSH entry without a profile", batch([entry("tsk_1"), { ...entry("tsk_2"), profile: undefined }].map(e => JSON.parse(JSON.stringify(e)))), "malformed"],
  ])("%s: no approve control", (_name, data, state) => {
    expect(approvalProfileOf(data as Record<string, unknown>)).toEqual({ state } as never);
  });

  test("a visible Antigravity child still requires one exact profile approval", () => {
    const data = single({ runtime: "agy", profile: AGY }, { profile: AGY });
    const record: RecordBody = { item: "itm_approval", kind: "approval_request", status: "waiting", ts: 1, data };
    const item = timelineItem(record) as ApprovalItem;
    expect(item.profile).toEqual({ state: "bound", profile: AGY, batch: false,
      entries: [{ target: "dev_b", runtime: "agy", project: "prj_x", title: "Run the tests", covered: true }] });
    expect(item.offeredScopes).toEqual(["once"]);
    expect(batchKey(item)).toBeNull();
    expect(reviewEligible(item)).toBe(false);
  });

  test("a card without any profile reads as before", () => {
    expect(approvalProfileOf({ action: { server: "bosun", name: "spawn_task", input: { runtime: "codex" } } })).toBeUndefined();
    expect(approvalProfileOf({ action: { server: "builtin", name: "Bash", input: {} } })).toBeUndefined();
  });

  test("the approval item carries it, and a profile card never joins a batch or the review list", () => {
    const record: RecordBody = { item: "itm_a", kind: "approval_request", status: "waiting", ts: 1, data: single() };
    const item = timelineItem(record) as ApprovalItem;
    expect(item.profile).toMatchObject({ state: "bound", profile: DSH });
    expect(batchKey(item)).toBeNull();
    expect(reviewEligible(item)).toBe(false);
    expect(approvalForTask([item], "tsk_1", "tsk_1.a1")).toBe("itm_a");
    expect(approvalForTask([item], "tsk_1", "tsk_1.a2")).toBeUndefined();
  });

  test("what the target is expected to do, from its published policy", () => {
    const target = (p: MachineTaskPolicy, profiles?: TaskProfilePolicy) =>
      ({ machineSettings: settings(p), ...(profiles && { taskProfilePolicy: profiles }) });
    expect(targetProfileExpectation(target(policy()), "dev_a", DSH)).toBe("unknown");
    expect(targetProfileExpectation(target(policy(), profilePolicy({ revision: 99, default: [DSH] })), "dev_a", DSH)).toBe("unknown");
    expect(targetProfileExpectation(target(policy(), profilePolicy({ default: [DSH], peers: [{ source: "dev_a", profiles: [] }] })),
      "dev_a", DSH)).toBe("unknown");
    expect(targetProfileExpectation(target(policy(), profilePolicy()), "dev_a", DSH)).toBe("ask");
    expect(targetProfileExpectation(target(policy(), profilePolicy({ default: [DSH] })), "dev_a", DSH)).toBe("accept");
    expect(targetProfileExpectation(target(policy({ default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" } }),
      profilePolicy({ default: [DSH] })), "dev_a", DSH)).toBe("ask");
    expect(targetProfileExpectation(target(policy({ default: { decision: "accept", maxMode: "approval_required", projects: "all", runtimes: ["codex"] } }),
      profilePolicy({ default: [DSH] })), "dev_a", DSH)).toBe("not_allowed");
    expect(targetProfileExpectation(target(policy({ peers: [{ source: "dev_a", decision: "reject" }] }), profilePolicy()), "dev_a", DSH)).toBe("reject");
    // A source with its own rule reads its own profile list, not the default's.
    expect(targetProfileExpectation(target(policy({ peers: [{ source: "dev_a", decision: "accept" }] }), profilePolicy({ default: [DSH] })), "dev_a", DSH)).toBe("ask");
    expect(targetProfileExpectation(target(policy({ peers: [{ source: "dev_a", decision: "accept" }] }),
      profilePolicy({ peers: [{ source: "dev_a", profiles: [DSH] }] })), "dev_a", DSH)).toBe("accept");
  });
});

describe("the incoming request (target side)", () => {
  const record = (data: Record<string, unknown> = {}, status = "pending"): RecordBody => ({
    item: "req_1", kind: "task_request", status: status as RecordBody["status"], ts: 1,
    data: { request: "req_1", source: "dev_" + "a".repeat(26), task: "tsk_1", attempt: "tsk_1.a1", spawnDigest: "A".repeat(43),
      project: "prj_x", runtime: "dsh", mode: "approval_required", textPreview: "Run", expiresAt: 10_000, policyRevision: 3, ...data },
  });
  const owner = { target: "dev_" + "b".repeat(26), thread: "thr_in" };

  test("a request that names the profile is read with it, and the review key covers it", () => {
    const read = incomingTaskRecord(owner, record({ profile: DSH }));
    expect(read?.request.profile).toBe(DSH);
    const plain = incomingTaskRecord(owner, record());
    expect(plain?.request.profile).toBeUndefined();
    expect(incomingReviewKey(read!.request)).not.toBe(incomingReviewKey(plain!.request));
  });

  test("a malformed or foreign profile keeps the card without a usable profile; a withdrawn request says so", () => {
    for (const profile of ["future_profile", 7]) {
      const unsupported = incomingTaskRecord(owner, record({ profile }));
      expect(unsupported).toMatchObject({ state: "pending", request: { unsupportedProfile: true } });
      expect(unsupported?.request.profile).toBeUndefined();
      expect(incomingReviewKey(unsupported!.request)).not.toBe(incomingReviewKey(incomingTaskRecord(owner, record())!.request));
    }
    const withdrawn = incomingTaskRecord(owner, record({ profile: DSH, reason: "withdrawn" }, "cancelled"));
    expect(withdrawn).toMatchObject({ state: "expired", withdrawn: true });
    const entry = { ...withdrawn!, availability: "forbidden", canRemember: false } as const;
    expect(offerBadge(entry, false)).toEqual({ text: "已撤回", tone: "muted" });
    expect(offerNotes({ id: "x", entry, pending: false, ready: false, status: undefined, slowSending: false, readOnly: false, online: true,
      focusValid: true, targetName: "Build box", now: 0 })).toEqual([{ testID: "incoming-withdrawn:x", text: "这个请求已被撤回，不再等待决定。", tone: "description" }]);
  });

  test("the card says who asks, what it means here, that it is once only, and names the profile in its meta line", () => {
    const view = incomingProfileView({ source: "Mac mini", target: "Build box", profile: DSH });
    expect(view.title).toBe("Mac mini 请求在 Build box 上用 DSH 执行配置运行任务");
    expect(view.statement).toEqual(dshStatement("Build box"));
    expect(view.footer).toContain("不能记住");
    expect(view.accept).toBe("仅允许这一次");
    const read = incomingTaskRecord(owner, record({ profile: DSH }))!;
    expect(offerMetaLine(read.request, { projectName: "pay-core", target: undefined, resolved: false, pending: true, now: 0 }))
      .toContain("需审批 · DSH 执行配置");
  });
});

describe("the policy editor", () => {
  const host = (extra: Partial<Machine> = {}) => machine("dev_b", "Build box", {
    machineSettings: settings(policy({ peers: [{ source: "dev_a", decision: "accept" }] })), taskProfileChildren: true,
    taskProfilePolicy: profilePolicy({ default: [], peers: [{ source: "dev_a", profiles: [DSH] }] }), ...extra,
  });

  test("a switch per rule, off by default, read from the published profile policy", () => {
    expect(policyProfileControl(host(), "default", true)).toEqual({ on: false, enabled: true });
    expect(policyProfileControl(host(), "dev_a", true)).toEqual({ on: true, enabled: true });
    expect(policyProfileControl(host(), "dev_c", true)).toEqual({ on: false, enabled: true });
    expect(policyProfileControl(host(), "default", false)?.enabled).toBe(false);
  });

  test("a writer without profile subtasks gets no write; a stale profile list cannot be signed against", () => {
    expect(policyProfileControl(host({ taskProfileChildren: undefined } as unknown as Partial<Machine>), "default", true)).toEqual({ on: false, enabled: false, reason: POLICY_PROFILE_OUTDATED });
    expect(policyProfileControl(host({ taskProfilePolicy: undefined } as unknown as Partial<Machine>), "default", true)).toEqual({ on: false, enabled: false, reason: POLICY_PROFILE_OUTDATED });
    expect(policyProfileControl(host({ taskProfilePolicy: profilePolicy({ revision: 3 }) }), "default", true)?.enabled).toBe(false);
  });

  test("the patch adds or removes only the DSH profile of that one rule", () => {
    expect(profilesPatch(host(), "default", true)).toEqual({ profiles: { source: "default", profiles: [DSH] } });
    expect(profilesPatch(host(), "dev_a", false)).toEqual({ profiles: { source: "dev_a", profiles: [] } });
  });
});

describe("task cards", () => {
  const card = (data: Record<string, unknown>): RecordBody => ({
    item: "tsk_1", kind: "task", run: "run_1", ts: 5, status: "waiting",
    data: { task: "tsk_1", attempt: "tsk_1.a1", state: "blocked", target: { machine: "dev_b", runtime: "dsh", project: "prj_x" }, title: "Run", ...data },
  });

  test("awaiting source approval: blocked with a profile, no prerequisite and no reason", () => {
    expect(awaitingSourceApproval(card({ profile: DSH }).data)).toBe(true);
    expect(awaitingSourceApproval(card({ profile: DSH, blockedBy: ["tsk_0"] }).data)).toBe(false);
    expect(awaitingSourceApproval(card({ profile: DSH, reason: "queue_full" }).data)).toBe(false);
    expect(awaitingSourceApproval(card({}).data)).toBe(false);
    const item = taskItem(card({ profile: DSH }));
    expect(item).toMatchObject({ profile: DSH, awaitingApproval: true, body: "这个 DSH 子任务要等你在本线程批准执行配置后才会发出。" });
    expect(subtaskStateText(item)).toBe("等你批准执行配置");
    const row = summarize("thr_p", "dev_a", [card({ profile: DSH })]).subtasks[0];
    expect(row).toMatchObject({ profile: DSH, awaitingApproval: true });
  });

  test("a profile attempt's reasons have their own words; an unknown profile changes nothing", () => {
    for (const reason of ["bind_mismatch", "invalid", "unsupported_target", "runtime_not_allowed", "policy_changed", "policy_rejected", "expired"]) {
      expect(profileTaskReasonText(reason)).toBeDefined();
      expect(taskItem(card({ profile: DSH, state: "not_started", reason })).body).toBe(profileTaskReasonText(reason)!);
    }
    expect(taskItem(card({ profile: "xyz", state: "not_started", reason: "expired" }))).not.toHaveProperty("profile");
    expect(taskItem(card({ state: "not_started", reason: "expired" })).body).toBe("任务已过期，没有启动");
  });

  test("a version-2 retry offer is read, named in the confirmation and signs its own digest; version 1 still works", () => {
    const TEXT = "Run the tests";
    const action = (v: 1 | 2): RetryAction | Record<string, unknown> => ({
      v, orchestrationVersion: v, thread: "thr_p", task: "tsk_1", from: "tsk_1.a1", target: "dev_b", project: "prj_x",
      runtime: v === 2 ? "dsh" : "codex", model: "m", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(TEXT),
      attachments: [], refs: [], dependencies: [], peers: [], includeResults: false, ...(v === 2 && { profile: DSH }),
    });
    const ended = (v: 1 | 2, extra: Record<string, unknown> = {}): RecordBody => ({
      item: "tsk_1", kind: "task", run: "run_1", ts: 5, status: "failed",
      data: { task: "tsk_1", attempt: "tsk_1.a1", state: "failed", target: { machine: "dev_b", runtime: v === 2 ? "dsh" : "codex", project: "prj_x" },
        title: TEXT, contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false },
        retry: { used: 0, limit: 3, mode: "approval_required", action: { ...action(v), ...extra } } },
    });
    const v2 = subtaskRetryOf(ended(2), "thr_p");
    expect(v2?.action).toMatchObject({ v: 2, profile: DSH });
    expect(v2?.digest).toBe(retryActionDigest(v2!.action));
    const confirmation = retryConfirmation({ retry: { ...v2!, turnsSince: 0 }, machine: "Build box", project: "pay-core", runtime: "DSH" });
    expect(confirmation.title).toBe("用 DSH 执行配置重试这个子任务？");
    expect(confirmation.lines.join("\n")).toContain("确认就是你对这一次新尝试使用 DSH 执行配置的同意");
    expect(confirmation.statement).toEqual(dshStatement("Build box"));
    expect(subtaskRetryOf(ended(1), "thr_p")?.action.v).toBe(1);
    expect(retryConfirmation({ retry: { ...subtaskRetryOf(ended(1), "thr_p")!, turnsSince: 0 }, machine: "b", project: "p", runtime: "Codex" }).statement)
      .toBeUndefined();
    // Invalid profiles and mismatched lineage or wire versions keep the card without 重试.
    expect(subtaskRetryOf(ended(2, { profile: "cursor_native_default", runtime: "cursor" }), "thr_p")).toBeUndefined();
    expect(subtaskRetryOf(ended(2, { profile: AGY, runtime: "agy" }), "thr_p")).toBeUndefined();
    expect(subtaskRetryOf(ended(2, { orchestrationVersion: 1 }), "thr_p")).toBeUndefined();
  });
});

describe("the delegation picker", () => {
  const source = machine("dev_a", "Source", { taskProfileChildren: true });
  const target = (extra: Partial<Machine> = {}) => machine("dev_b", "Build box", {
    taskProfileChildren: true, runtimes: [
      runtime("claude"), runtime("codex"), runtime("agy", { profiles: [AGY] }), runtime("dsh", { profiles: [DSH] }),
    ], ...extra,
  });
  const projects = [{ id: "prj_x", machineId: "dev_b", name: "pay-core" }];

  const dispatch = (m: Machine, writer: Pick<Machine, "taskProfileChildren"> = source) =>
    dispatchTargets({ source: "dev_a", writer, machines: [m], projects })[0]!;
  const agy = (m: Machine, writer?: Pick<Machine, "taskProfileChildren">) =>
    dispatch(m, writer).runtimes.find(r => r.id === "agy");
  const eachTime = "派给 Antigravity 的任务每次都需要你在本线程批准执行配置";

  test("the V1 picker hides DSH and offers Antigravity with an each-time profile approval", () => {
    expect(dispatch(target()).runtimes.map(r => r.id)).toEqual(["claude", "codex", "agy"]);
    expect(dispatch(target({ runtimes: [runtime("dsh", { profiles: [DSH] })] }))).toMatchObject({
      runtimes: [], disabledReason: "没有可用的运行器",
    });
    expect(agy(target())).toEqual({ id: "agy", name: "Antigravity", note: eachTime });
    expect(agy(target({ machineSettings: settings(policy()), taskProfilePolicy: profilePolicy() }))?.note)
      .toBe(`${eachTime}；${dispatchProfileNotes.targetAsks}`);
    expect(agy(target({ machineSettings: settings(policy()), taskProfilePolicy: profilePolicy({ default: [AGY] }) }))?.note)
      .toBe(eachTime);
  });

  test("Antigravity dispatch is disabled without both capabilities, its profile, or policy permission", () => {
    expect(agy(target(), {})?.disabledReason).toBe("当前机器的 Bosun 版本不支持派发 Antigravity 子任务");
    const legacyTarget = target();
    delete legacyTarget.taskProfileChildren;
    expect(agy(legacyTarget)?.disabledReason).toBe("目标机器的 Bosun 版本不支持 Antigravity 子任务");
    expect(agy(target({ runtimes: [runtime("agy")] }))?.disabledReason).toBe("目标机器已关闭 Antigravity 执行配置");
    expect(agy(target({ machineSettings: settings(policy({
      default: { ...policy().default, runtimes: ["claude"] },
    })) }))?.disabledReason).toBe("这台机器不接受这个运行器的任务");
    expect(agy(target({ runtimes: [runtime("agy", { profiles: [AGY], healthy: false })] }))?.disabledReason)
      .toBe("健康检查未通过");
    expect(dispatch(target(), {}).disabledReason).toBeUndefined();
  });

  test("legacy DSH profile diagnostics still distinguish missing capabilities and profile", () => {
    expect(dispatchProfileBlock({}, target())).toBe(dispatchProfileReasons.sourceNoProfileChildren);
    expect(dispatchProfileBlock(source, target({ taskProfileChildren: undefined } as unknown as Partial<Machine>))).toBe(dispatchProfileReasons.targetNoProfileChildren);
    expect(dispatchProfileBlock(source, target({ runtimes: [runtime("dsh")] }))).toBe(dispatchProfileReasons.profileDisabled);
  });

  test("the instruction for DSH says the approval is needed in this thread", () => {
    expect(dispatchInstruction({ machine: { id: "dev_b", name: "Build box" }, runtime: { id: "dsh", name: "DSH" }, project: { id: "prj_x", name: "pay-core" } }, "below"))
      .toContain("（DSH 子任务需要我在本线程批准执行配置）");
  });
});

test("names: a profile id is never printed", () => {
  expect(profileName(DSH)).toBe("DSH 执行配置");
  expect(profileName("xyz")).toBeUndefined();
});

// The signed bodies, read by the writer's own parser with profiles enforced: the shapes the client sends are the ones it takes.
describe("signed bodies against the writer's parser", () => {
  let previous = false;
  beforeEach(async () => {
    const { profilesEnforced, setProfileEnforcement } = await import("../../apps/bosund/src/profile-enforcement");
    previous = profilesEnforced();
    setProfileEnforcement(true);
  });
  afterEach(async () => {
    const { setProfileEnforcement } = await import("../../apps/bosund/src/profile-enforcement");
    setProfileEnforcement(previous);
  });

  async function captured(run: (client: InstanceType<typeof import("../../apps/client/src/commands/client").CommandClient>) => Promise<unknown>) {
    const { CommandClient } = await import("../../apps/client/src/commands/client");
    const bodies: Record<string, unknown>[] = [];
    const client = new CommandClient({
      account: "acc", signCommand() { throw new Error("unused"); }, async openCommand() { throw new Error("unused"); },
      recordContext: () => ({ list: undefined as never }),
    } as never, { send: () => false });
    Object.assign(client, { sendTo: async (_target: string, body: Record<string, unknown>) => { bodies.push(body); return { outcome: "accepted" }; } });
    await run(client);
    return bodies;
  }

  test("create, switch, fenced settings, adoption and approve parse with their profile", async () => {
    const { parseCommandBody } = await import("../../apps/bosund/src/commands");
    const bodies = await captured(async client => {
      await client.threadRuntimeSwitch("dev_a", "thr_1", 2, "dsh", {}, DSH);
      await client.threadSettings("dev_a", "thr_1", { model: "m" }, { expectedRuntime: "dsh", expectedRuntimeEpoch: 2, profile: DSH });
      await client.adoptThreadProfile("dev_a", "thr_1", { expectedRuntime: "dsh", expectedRuntimeEpoch: 2, profile: DSH });
      await client.approve("dev_a", "thr_1", { request: "apr_1", bind: "b" }, "approve_once", { scope: "once", profile: DSH });
    });
    expect(parseCommandBody(bodies[0]!)).toMatchObject({ op: "thread_runtime_switch", runtime: "dsh", profile: DSH });
    expect(parseCommandBody(bodies[1]!)).toMatchObject({ op: "thread_settings", expectedRuntime: "dsh", expectedRuntimeEpoch: 2, profile: DSH, model: "m" });
    // Adoption carries exactly the three fields and nothing else.
    expect(Object.keys(bodies[2]!).sort()).toEqual(["expectedRuntime", "expectedRuntimeEpoch", "op", "profile", "thread"]);
    expect(parseCommandBody(bodies[2]!)).toMatchObject({ op: "thread_settings", profile: DSH });
    expect(parseCommandBody(bodies[3]!)).toMatchObject({ op: "approve", profile: DSH, decision: "approve_once" });
    const create = threadCreateBody({ machineId: "dev_a", runtime: "dsh", projectId: null, profile: DSH }, { thread: "thr_1", nonce: "n".repeat(22) });
    expect(parseCommandBody(create)).toMatchObject({ op: "thread_create", profile: DSH });
  });

  test("a profile decision never remembers, and a profile is approved once only", async () => {
    const bodies = await captured(async client => {
      await client.decideTask({ target: "dev_b", task: "tsk_1", attempt: "tsk_1.a1", request: "req_1", spawnDigest: "A".repeat(43), profile: DSH }, "accept");
    });
    expect(bodies[0]).toMatchObject({ op: "task_decide", profile: DSH });
    expect(bodies[0]).not.toHaveProperty("remember");
    await expect(captured(client => client.decideTask({ target: "dev_b", task: "tsk_1", attempt: "tsk_1.a1", request: "req_1",
      spawnDigest: "A".repeat(43), profile: DSH }, "accept", true))).rejects.toThrow();
    await expect(captured(client => client.approve("dev_a", "thr_1", { request: "apr_1", bind: "b" }, "approve_session", { scope: "session", profile: DSH })))
      .rejects.toThrow();
  });

  test("the seven-field policy_set and the profiles patch", async () => {
    const { parseMachineSettingsCommand } = await import("@bosun/protocol");
    const bodies = await captured(async client => {
      await client.setTaskPolicy("dev_b", "dev_a", { decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all" }, 4, [DSH]);
      await client.setTaskPolicy("dev_b", "dev_a", { decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all" }, 4);
    });
    // Seven fields besides `op` with the profiles, six without (the stored list is kept).
    expect(Object.keys(bodies[0]!).filter(key => key !== "op")).toHaveLength(7);
    expect(bodies[0]).toMatchObject({ op: "policy_set", profiles: [DSH] });
    expect(Object.keys(bodies[1]!).filter(key => key !== "op")).toHaveLength(6);
    expect(parseMachineSettingsCommand({ op: "machine_task_policy_set", patch: { profiles: { source: "default", profiles: [DSH] } }, ifRevision: 4,
      expiresAt: Date.now() + 10_000 }, { profiles: true })).toMatchObject({ patch: { profiles: { source: "default", profiles: [DSH] } } });
  });
});
