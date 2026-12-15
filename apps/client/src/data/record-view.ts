import { projectSecret } from "./secrets";
import { isProjectId } from "@bosun/identity";
import { sha256 } from "@bosun/crypto";
import { b64u, LIMIT_ITEM, normalizePermissionMode, parseTaskRecord, progressTerminal, readMessageVia, reasoningDuration, RUN_PROGRESS_BLOCKERS, type PermissionApprovalScope, type RecordBody, type WorkspaceView } from "@bosun/protocol";
import { projectArtifactRecord } from "./artifacts";
import { type ActionTarget, argvText } from "./approval-confirm";
import { formatApprovalCommandDisplay, visibleApprovalText } from "./approval-display";
import { delegationApprovalLabel } from "./delegation-approval";
import { attemptPause, limitResumedDivider, threadPause, usageLimitNotice } from "./limits";
import { taskAttempt, wireTaskId } from "./incoming-tasks";
import { currentDiffAttempt, reviewableChanges } from "./live-diff-notes";
import { digestText } from "./approval-batch";
import { exactArgs, exactFields, exactToolSections, exactTypedSections, type ExactView } from "./exact-display";
import { isMcpId, isMcpRisk } from "./mcp-inventory";
import { projectNetworkApproval } from "./network-approval";
import { PR_SNAPSHOT_ITEM } from "./pull-requests";
import { toolSearchLine, toolSearchTerms, TOOL_SEARCH_TITLE, TOOL_SEARCH_TOOL } from "./tool-search";
import { clipText, NETWORK_TITLE, plainValue, SANDBOX_NETWORK_TOOL, sandboxNetworkTarget } from "./network-host";
import { toolArgs, toolLabel, localizedReason, BUILTIN_SERVER } from "./tool-labels";
import { commandLine, commandRow, compactionRow, errorRow, fileChangeRow, noticeRow, questionRow, recordAttachments, toolCallRow } from "./record-rows";
import { subagentItem, subagentTag } from "./subagent";
import type { RunLabel } from "./run-labels";
import { namedByPrompt, threadDisplayTitle } from "./threadTitle";
import { queuedText, subtaskReasonText, worktreeReasonText } from "./subtask-copy";
import { taskResultDeliveries } from "./task-result-delivery";
import { subtaskTitle } from "./subtask-title";
import { contextFromTask, neverSent, subtaskPlanReview } from "./subtask-records";
import { retryContextOf, subtaskRetryOf } from "./subtask-retry";
import { pausedFieldsOf } from "./paused-actions";
import { MODE_LABEL } from "./permissions";
import { isKnownRuntime, runtimeLabel } from "./runtime-identity";
import { recordTraits, runtimeById, type ClientRuntime } from "./runtime-registry";
import { approvalProfileOf, AWAITING_APPROVAL_TEXT, awaitingSourceApproval, profileTaskReasonText, taskProfileOf, threadProfileOf } from "./native-profiles";
import { isScratchHeader, scratchLabel } from "../projects/scratch";
import { importProjectChange, nativeImportGroup, projectedContinuation, projectedImport } from "./t3";
import { projectedFork } from "./thread-fork";
import { nativeRelationships, relationshipHeader, taskRelationship } from "./threadRelationships";
import type { AllowScope, ApprovalItem, ApprovalState, PlanItem, PlanReviewItem, QueuedMessage, Runtime, SubtaskBreaker, SubtaskItem, SubtaskQueue, SubtaskState, ThreadSummary, TimelineItem, WaitingKind, WorkLogActivity } from "./types";
import { WORKSPACE_ATTACHMENT_ITEM } from "@bosun/protocol";
import type { ThreadAttachment } from "./types";

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
export const parentThreadId = (data: Record<string, unknown>) => text(object(data.parent).thread) || undefined;
const runtime = (value: unknown): Runtime => runtimeLabel(value);
export function nativeDeclineFeedbackOffered(body: RecordBody): boolean {
  const { data, native } = body;
  const action = object(data.action);
  if (!recordTraits(native?.provider).declineFeedbackNextTurn || action.declineFeedback !== "next_turn"
    || !Array.isArray(data.choices) || !data.choices.includes("decline")
    || !Array.isArray(data.scope) || !data.scope.includes("once")) return false;
  return data.type === "command" || (data.type === "tool"
    && typeof action.server === "string" && typeof action.name === "string"
    && data.tool === `mcp:${action.server}.${action.name}`
    && /^[A-Za-z0-9_-]{43}$/.test(text(action.inputDigest)));
}

export const active = (item: RecordBody) => ["pending", "running", "waiting"].includes(item.status);
const command = (value: unknown) => Array.isArray(value) ? value.filter(s => typeof s === "string").join(" ") : text(object(value).shell);

function refs(data: RecordBody["data"]) {
  if (!Array.isArray(data.refs)) return;
  const links = data.refs.flatMap(value => {
    const { ref } = object(value);
    return typeof ref === "string" && /^ref_[A-Za-z0-9_-]{1,96}$/.test(ref) ? [{ ref, label: "引用" }] : [];
  });
  return links.length ? links : undefined;
}

/** The card state of a task record. A record that predates `state` reads from its generic status; a state this build does not
 * know is `unknown` (状态未知), never `running`: a record from a newer writer must not leave a card spinning. */
function subtaskState(data: Record<string, unknown>, body: RecordBody): SubtaskState {
  switch (data.state) {
    case "requested": return "sending";
    case "accepted": return "accepted";
    case "blocked": case "blocked_failed": case "pending_policy": case "queued": return data.state;
    case "not_delivered": case "not_started": case "running": case "waiting_approval": case "waiting_input":
    case "stalled": case "cancelling": case "done": case "failed": case "cancelled": case "declined": case "paused": return data.state;
    case undefined: return body.status === "completed" ? "done" : body.status === "failed" ? "failed" : "running";
    default: return "unknown";
  }
}

/** The version-1 additions a parent writer publishes (§8.8): validated whole by the protocol parser, so one malformed field
 * drops all of them. Nothing here ever decides a state; it only adds the queue place and the breaker's chain. */
function orchestration(body: RecordBody): { queue?: SubtaskQueue; breaker?: SubtaskBreaker } {
  try { parseTaskRecord(body); } catch { return {}; }
  const { queue, breaker } = body.data as { queue?: SubtaskQueue; breaker?: SubtaskBreaker };
  return {
    ...(body.data.state === "queued" && queue && { queue: { position: queue.position, limit: queue.limit } }),
    ...(breaker && { breaker: { chain: breaker.chain, state: breaker.state } }),
  };
}

/** The line under a card's title: what the child wrote, else the words of the record's reason, else the queue place. */
function subtaskBody(data: Record<string, unknown>, state: SubtaskState, queue: SubtaskQueue | undefined, breaker: SubtaskBreaker | undefined): string {
  if (state === "queued") return queue ? queuedText(queue) : subtaskReasonText(text(data.reason)) ?? queuedText(undefined);
  const written = text(object(data.result).summary) || text(data.summary);
  if (written) return written;
  // A profile attempt waiting for the person's approval in this thread says so; its reasons have their own words.
  if (awaitingSourceApproval(data)) return AWAITING_APPROVAL_TEXT;
  const reason = text(data.reason);
  const profiled = taskProfileOf(data) !== undefined ? profileTaskReasonText(reason) : undefined;
  const isolated = state === "not_started" && data.isolation === "worktree" ? worktreeReasonText(reason) : undefined;
  const known = profiled ?? isolated ?? subtaskReasonText(reason) ?? (breaker?.state === "open" && state === "failed" ? subtaskReasonText("start_breaker_open") : undefined);
  // Only a reason code with words is printed: a code of any other shape (or free text from another writer) is hidden.
  return known ?? "";
}

export function taskItem(body: RecordBody): SubtaskItem {
  const data = body.data;
  const target = object(data.target);
  const machineId = text(target.machine);
  const task = text(data.task);
  const attempt = text(data.attempt);
  const recorded = subtaskState(data, body);
  const ids = (value: unknown) => Array.isArray(value)
    ? [...new Set(value.filter((dependency): dependency is string => wireTaskId(dependency) && dependency !== task))].slice(0, 32)
    : [];
  const dependsOn = ids(data.dependsOn);
  const parentOnly = recorded === "blocked" || recorded === "blocked_failed";
  const blockedBy = parentOnly ? ids(data.blockedBy) : [];
  const childThreadId = parentOnly ? "" : text(data.childThread);
  const diffAttempt = currentDiffAttempt(body);
  const { queue, breaker } = orchestration(body);
  const supersedes = task && data.supersedes !== attempt && taskAttempt(task, data.supersedes) ? data.supersedes : "";
  // §8.8: a persisted intent (a dependent, a retry or a reopened attempt, which carries `supersedes`) that found the queue full waits
  // in `blocked` with `reason: "queue_full"` and no prerequisite: it waits for a place in the queue, so it reads as queued.
  const state: SubtaskState = recorded === "blocked" && data.reason === "queue_full" && !blockedBy.length ? "queued" : recorded;
  const profile = taskProfileOf(data);
  return {
    kind: "subtask", id: body.item, machineId,
    ...(profile && { profile }),
    ...(state === "blocked" && awaitingSourceApproval(data) && { awaitingApproval: true as const }),
    target: [machineId, runtime(target.runtime), text(target.project)].filter(Boolean).join(" · "),
    ...(wireTaskId(task) && { task }),
    ...(wireTaskId(task) && taskAttempt(task, attempt) && { attempt }),
    ...(dependsOn.length && { dependsOn }),
    ...(blockedBy.length && { blockedBy }),
    ...(supersedes && { supersedes }),
    ...(queue && { queue }),
    ...(breaker && { breaker }),
    ...(childThreadId && { childThreadId }),
    ...(contextFromTask(body) && !neverSent(body) && { contextAvailable: true }),
    ...(diffAttempt && { diffAttempt }),
    title: subtaskTitle({ title: data.title, instruction: object(data.contextSent).text, task, attempt }), state,
    body: subtaskBody(data, state, queue, breaker),
  };
}

/** A scope is usable when the record offers it and a matching signed decision (§5.3). */
function offeredScopes(data: Record<string, unknown>, managed?: { risk: string }): PermissionApprovalScope[] {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const scope = Array.isArray(data.scope) ? data.scope : [];
  return ([
    ["once", ["approve_once"]], ["session", ["approve_session"]], ["project", ["approve_once"]],
    ["machine", ["approve_once", "approve_machine"]], ["server_readonly", ["approve_once", "trust_server_readonly"]],
  ] as const)
    .filter(([name, decisions]) => scope.includes(name) && decisions.some(choice => choices.includes(choice)) &&
      (name !== "server_readonly" || managed?.risk === "read"))
    .map(([name]) => name);
}

/** Bound argv array of a command approval: prefers `action.command` over display `data.command`. */
function commandArgv(data: Record<string, unknown>, action: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(action.command)) return action.command;
  if (action.command === undefined && Array.isArray(data.command)) return data.command;
  return undefined;
}

/** Whether a remembered scope (session, project, machine) may be offered for this request (docs/protocol.md §5.3):
 * provider-wide permission changes, shell text, network grants and policy amendments never qualify, whatever the record lists. */
function rememberable(data: Record<string, unknown>): boolean {
  const action = object(data.action);
  if (data.type === "permissions" || data.type === "network" || action.policyAmendment) return false;
  if (data.type === "tool" && action.server === BUILTIN_SERVER && action.name === "Bash") return false;
  return !(data.type === "command" && !commandArgv(data, action));
}

const FILE_READS = new Set(["Read", "LS", "Glob", "Grep"]);
const FILE_EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** What a tool approval does, as a rule is written: a built-in tool's file, or an MCP `server.tool`. */
function toolTarget(server: string, name: string, input: Record<string, unknown>): ActionTarget | undefined {
  if (server !== BUILTIN_SERVER) return server === "bosun" ? undefined : { kind: "mcp", server, name };
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  if (FILE_READS.has(name)) {
    if (name === "Read" || (name === "LS" && path)) return path ? { kind: "read", path } : undefined;
    if (name === "LS") return { kind: "read", path: "." };
    const pattern = text(input.pattern);
    const target = [path || ".", pattern ? `(${pattern})` : ""].filter(Boolean).join(" ");
    return { kind: "read", path: `${name} ${target}` };
  }
  if (FILE_EDITS.has(name) && path) return { kind: "edit", paths: [path] };
  return undefined;
}

/** The runtimes an approval record names, as its provider and then as its tool server, whose own permission requests Bosun
 * mediates under a signed execution profile (§10.5): each card shows its bound call exactly (data/exact-display.ts) and is
 * decided on its own. */
function mediatorsOf(body: RecordBody): ClientRuntime[] {
  return [body.native?.provider, object(body.data.action).server].flatMap(value => {
    const named = runtimeById(value);
    return named?.approvals ? [named] : [];
  });
}

/**
 * An `approval_request` as its card. A mediated runtime's command or file change (Antigravity, DSH) is shown exactly instead of
 * by the usual command and diff views: its directory, the bound action and every change, character for character.
 */
function approvalItem(body: RecordBody): TimelineItem {
  const item = approvalCard(body);
  const type = item.recordType ?? item.type ?? "command";
  if (!item.mediated || item.exact || (type !== "command" && type !== "file_change")) return item;
  const mediators = mediatorsOf(body);
  const named = mediators[0]?.label ?? "";
  const title = `${named} · ${type === "command" ? "命令" : "文件改动"}`;
  const note = item.onceOnly ? `${named} 的请求 · 只能批准这一次` : `${named} 的请求`;
  // Where the runtime binds the directory into the action itself, that is the one shown, never the record's display copy.
  const boundCwd = mediators.some(mediator => mediator.approvals!.boundCwd);
  const notes = editNotes(body.data, mediators.find(mediator => mediator.approvals!.editNotes)?.approvals!.editNotes);
  return { ...item, exact: { title, note, ...(notes.length && { notes }), sections: exactTypedSections(body.data, boundCwd) } };
}

/** What an edit approval covers, one plain sentence per kind of change it makes, where the runtime says (`sentences`). */
function editNotes(data: Record<string, unknown>, sentences: Readonly<Record<string, string>> | undefined): string[] {
  if (!sentences || data.actionKind !== "edit" || !Array.isArray(data.changes)) return [];
  const kinds = new Set(data.changes.map(change => text(object(change).kind)));
  return Object.keys(sentences).filter(kind => kinds.has(kind)).map(kind => sentences[kind]!);
}

/** Older daemon-origin Bosun delegation requests could outlive their HTTP call. */
export function legacyDelegationRun(body: RecordBody): string | undefined {
  if (body.kind !== "approval_request" || body.status !== "waiting" || body.native !== undefined
    || body.data.native !== null || body.data.type !== "tool" || !body.run) return;
  const { server, name } = object(body.data.action);
  if (server === "bosun" && (name === "spawn_task" || name === "spawn_tasks") && body.data.tool === name) {
    return body.run;
  }
}

type DelegationHistoryPoint = { threadId: string; item: RecordBody; epoch: number; seq: number; seedOrder?: number };

/** A view of the old card after its exact, later signed parent run ended. Does not manufacture a decision or receipt. */
export function withdrawnDelegation(approval: DelegationHistoryPoint, parent: DelegationHistoryPoint | undefined): RecordBody | undefined {
  if (!parent || approval.threadId !== parent.threadId || approval.epoch !== parent.epoch
    || approval.seq < 1 || parent.seq <= approval.seq || approval.seedOrder !== undefined || parent.seedOrder !== undefined
    || parent.item.kind !== "run" || parent.item.item !== legacyDelegationRun(approval.item)
    || parent.item.run !== parent.item.item || !progressTerminal(parent.item.status)) return;
  return { ...approval.item, status: "cancelled", data: { ...approval.item.data, reason: "turn_ended" } };
}

/** An `approval_request` as its card. The runtime names no machine; the card takes it from the thread. */
function approvalCard(body: RecordBody): ApprovalItem {
  const { item: id, data, status } = body;
  const decision = object(data.resolution);
  const action = object(data.action);
  const state: ApprovalState = active(body) ? "pending" : status === "completed" ? "approved"
    : status === "cancelled" ? "cancelled" : "declined";
  const expired = state === "cancelled" && (data.expired === true || data.reason === "daemon_restarted" || data.reason === "runtime_lost" || data.reason === "orphaned");
  let cancellation: string | undefined;
  if (state === "cancelled") {
    if (expired) cancellation = "守护进程或运行时已重启，原审批请求已失效（历史记录已保留）";
    else if (data.reason === "turn_ended") cancellation = "发起审批的运行已结束，请求已撤回";
    else if (action.server === "bosun" && data.native === null) {
      if (data.reason === "approval_timeout") cancellation = "等待批准超时，请求已撤回";
      else if (data.reason === "interrupted" || data.reason === "turn_failed") cancellation = "发起委派的运行已停止，审批请求已撤回";
      else if (data.reason === "aborted") cancellation = "委派工具调用已结束，审批请求已撤回";
    }
  }
  const request = text(data.request);
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const rejectDecision: ApprovalItem["rejectDecision"] = choices.includes("decline") ? "decline" : null;
  // `resolution.by` is a device id (or "policy"): the card names it; the record's `who` is for the runtime and machine.
  const by = text(decision.by);
  const rule = text(decision.rule ?? decision.ruleId);
  const managed = isMcpId(action.registration) && isMcpRisk(action.risk)
    ? { registration: action.registration, risk: action.risk } : undefined;
  const browserConsent = data.type === "tool" && action.server === "chrome-devtools"
    && (action.name === "new_page" || action.name === "take_snapshot")
    && data.tool === `mcp:chrome-devtools.${action.name}`
    && /^[A-Za-z0-9_-]{43}$/.test(text(action.inputDigest));
  // Some runtimes' requests are allowed once or not at all (§10.5): nothing wider is offered, whatever the record lists.
  const mediators = mediatorsOf(body);
  const onceOnly = browserConsent || mediators.some(mediator => mediator.approvals!.onceOnly);
  const mediated = mediators.length > 0;
  // A remembered scope is only offered for an action the writer can derive an exact rule from.
  const offered = offeredScopes(data, managed).filter(scope => onceOnly ? scope === "once"
    : scope === "once" || scope === "server_readonly" || rememberable(data));
  const scopes = offered.filter((scope): scope is AllowScope => scope === "session" ||
    (managed !== undefined && (scope === "machine" || scope === "server_readonly")));
  const actionKind = data.actionKind;
  const changes = Array.isArray(data.changes) ? data.changes.map(object) : [];
  const fileChanges = changes.flatMap(({ path, additions, deletions }) => typeof path === "string" && path ? [{
    path,
    ...(typeof additions === "number" && Number.isSafeInteger(additions) && additions >= 0 && { additions }),
    ...(typeof deletions === "number" && Number.isSafeInteger(deletions) && deletions >= 0 && { deletions }),
  }] : []);
  const path = text(data.path) || fileChanges[0]?.path;
  // The record's own type and tool as written, so a type the card does not draw (`permissions`) stays visible.
  const recordType = text(data.type);
  const recordTool = text(data.tool);
  const line = formatApprovalCommandDisplay(data.command, action.command);
  const network = recordType === "network" ? projectNetworkApproval(action) : undefined;
  const approvalBind = text(data.bind);
  const declineFeedbackAsMessage = nativeDeclineFeedbackOffered(body);
  const feedback = state === "declined" && declineFeedbackAsMessage && decision.feedbackDelivery === "queued"
    ? text(decision.feedback) : "";
  const profile = approvalProfileOf(data);
  const base = { kind: "approval" as const, id, state, who: "", ...(request && { request }), ...(profile && { profile }),
    ...(onceOnly && { onceOnly: true as const }), ...(mediated && { mediated: true as const }),
    ...(approvalBind && { approvalBind }),
    ...(declineFeedbackAsMessage && { declineFeedbackAsMessage: true as const }),
    ...(feedback && { feedback }),
    ...(recordType === "tool" && typeof body.native?.item === "string" && body.native.item && { toolUse: body.native.item }),
    ...(cancellation && { cancellation }),
    ...(expired && { expired: true as const }),
    ...(status === "waiting" && (network ? network.endpoint !== undefined : line.trim().length > 0) && { batchDetails: true as const }),
    ...(recordType && { recordType }), ...(recordTool && { recordTool }),
    ...(by && state !== "pending" && { decision: { by, decision: text(decision.decision), ...(typeof decision.at === "number" && { at: decision.at }),
      ...(rule && { remembered: true as const }) } }),
    ...((actionKind === "read" || actionKind === "edit" || actionKind === "create" || actionKind === "command" ||
      actionKind === "mcp") && { actionKind } as const),
    ...(rule && { rule }), ...(path && { path }), ...(fileChanges.length && { fileChanges }),
    scopes, offeredScopes: offered, rejectDecision, ...(choices.includes("cancel") && { canStopTurn: true }) };
  const reason = localizedReason(text(data.reason));
  const caller = runtimeById(action.server);
  if (data.type === "tool" && caller?.approvals?.ownCallCard) {
    // A call of such a runtime: what it is, and the whole bound action (its name, directory and input), never an MCP tool line or a
    // clipped row. The directory is the action's own `cwd`, the one the signature covers.
    const call = object(action.input);
    const title = plainValue(text(call.title) || text(call.name) || text(action.name) || "工具调用");
    const label = `${caller.label} · ${clipText(title, 200)}`;
    const scopeNote = `${caller.label} 的请求 · 只能批准这一次`;
    const notes = editNotes(data, caller.approvals.editNotes);
    const exact: ExactView = { title: label, note: scopeNote, ...(notes.length && { notes }), sections: exactToolSections(action) };
    return {
      ...base, type: "tool", cwd: text(action.cwd), reason, command: label, exact,
      tool: { server: caller.id, name: text(action.name), label, writes: true, scopeNote, args: exactArgs(exact) },
      raw: JSON.stringify(action.input ?? null, null, 2), toolInput: call,
    };
  }
  if (data.type === "tool" && typeof action.server === "string" && typeof action.name === "string") {
    const input = object(action.input);
    const builtin = action.server === BUILTIN_SERVER;
    const bosun = action.server === "bosun";
    const name = action.name;
    const label = delegationApprovalLabel(action.server, name, data.native, body.native);
    const rows = (): [string, string][] => Object.entries(input).map(([key, value]): [string, string] => [plainValue(key), plainValue(typeof value === "string" ? value : JSON.stringify(value) ?? "")]);
    // Claude's network permission: the host is the main line, and the title and the spoken summary say what it is for.
    const sandbox = builtin && name === SANDBOX_NETWORK_TOOL ? sandboxNetworkTarget(input) : undefined;
    const search = builtin && name === TOOL_SEARCH_TOOL ? toolSearchTerms(input) : undefined;
    const { host: _host, port: _port, query: _query, max_results: _max, ...otherInput } = input;
    const generic = {
      ...base, type: "tool" as const, cwd: "", reason: bosun || managed || sandbox || search ? "" : reason,
      command: label ?? (sandbox ? `${NETWORK_TITLE} ${sandbox.text}` : search ? `${TOOL_SEARCH_TITLE} ${toolSearchLine(search)}` : bosun || managed ? name : builtin ? toolLabel(action.server, name, input) : `调用 MCP 工具 ${action.server}.${name}`),
      ...(sandbox && { networkHost: sandbox }), ...(search && { toolSearch: search }),
      tool: {
        server: action.server, name, ...((label ?? sandbox?.text ?? (search && toolSearchLine(search))) && { label: label ?? sandbox?.text ?? toolSearchLine(search!) }), ...managed, writes: bosun ? true : managed ? managed.risk !== "read" : !builtin,
        scopeNote: sandbox ? sandbox.note ?? "" : search ? "" : bosun ? "仅此一次" : managed || builtin ? "" : `MCP 服务器 ${action.server}`,
        args: bosun || managed ? rows() : toolArgs(sandbox || search ? otherInput : input),
      },
      raw: JSON.stringify(input, null, 2), toolInput: input,
      ...(toolTarget(action.server, name, input) && { target: toolTarget(action.server, name, input)! }),
    };
    if (browserConsent) {
      const note = action.name === "take_snapshot" ? "仅此一次 · 读取指定页面当前的可访问内容" : "仅此一次";
      const sections = [{ title: "调用输入", rows: Object.entries(input).flatMap(([name, value]) => exactFields(name, value)) }];
      const exact: ExactView = { title: generic.command, note, sections };
      return { ...generic, reason: "", exact, tool: { ...generic.tool, scopeNote: note, args: exactArgs(exact) } };
    }
    if (!mediated) return generic;
    // A mediated runtime's call with no card of its own is shown whole and exactly too; its title line stays as it was.
    const exact: ExactView = { title: generic.tool.label ?? generic.command, note: generic.tool.scopeNote, sections: exactToolSections(action) };
    return { ...generic, exact, tool: { ...generic.tool, args: exactArgs(exact) } };
  }
  if (data.type === "file_change") {
    // Approval previews are unified patches, including for Codex additions.
    const preview: RecordBody = { item: id, ts: body.ts, kind: "file_change", status: "completed", data };
    const diffs = reviewableChanges(preview).map(change => {
      const source = changes[change.index];
      if (source?.kind !== "add" || typeof source.diff !== "string" ||
          !source.diff.split("\n").includes("\\ No newline at end of file")) return change;
      const header = [change.diff.header, "文件末尾无换行"].filter(Boolean).join(" · ");
      return { ...change, diff: { ...change.diff, header } };
    });
    // The daemon publishes `additions` / `deletions` per change (#388); count the diff only when it does not.
    const counts = { added: 0, removed: 0 };
    for (const { additions, deletions, diff: patch } of changes) {
      if (typeof additions === "number" && typeof deletions === "number") {
        counts.added += additions;
        counts.removed += deletions;
        continue;
      }
      for (const line of text(patch).split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++")) counts.added++;
        else if (line.startsWith("-") && !line.startsWith("---")) counts.removed++;
      }
    }
    // `actionKind` (§5.3) names the action; the change's own kind is the fallback.
    const verb = actionKind === "create" || (!actionKind && changes[0]?.kind === "add") ? "新建"
      : !actionKind && changes[0]?.kind === "delete" ? "删除" : "编辑";
    const changeHash = digestText(JSON.stringify(changes.map((change) =>
      [text(change.path), text(change.kind), change.additions ?? null, change.deletions ?? null, text(change.diff)])));
    // The Codex adapter offers both project and machine only when Bosun handles session as an exact rule
    // and sends approve_once upstream. Otherwise the native grant covers paths or requests directory access.
    const root = text(action.grantRoot);
    const exactPatch = root && offered.includes("project") && offered.includes("machine");
    const codexSessionFiles = recordTraits(body.native?.provider).sessionPatchText && offered.includes("session") && !exactPatch
      ? [...new Set(changes.flatMap(change => [text(change.path), text(change.movePath)]).filter(Boolean).map(visibleApprovalText))]
      : [];
    return { ...base, type: "file_change", cwd: text(data.cwd), reason, counts, changeCount: changes.length, changeHash,
      ...(codexSessionFiles.length && { codexSessionFiles, ...(root && { codexSessionRoot: visibleApprovalText(root) }) }),
      command: changes.length > 1 ? `修改 ${changes.length} 个文件` : path ? `${verb} ${path}` : "修改 1 个文件", ...(diffs.length && { diffs, diff: diffs[0]!.diff }),
      ...(fileChanges.length && { target: { kind: "edit" as const, paths: fileChanges.map(change => change.path) } }) };
  }
  if (network) return {
    ...base, type: "network", network, cwd: text(data.cwd), command: line || "访问网络", reason,
  };
  // A remembered argv keeps its argument boundaries when shown to the user.
  const argv = commandArgv(data, action);
  const exact = argv && argv.every((arg): arg is string => typeof arg === "string") ? argvText(argv) : line;
  const target: ActionTarget | undefined = data.type === "command" && exact ? { kind: "command", command: exact } : undefined;
  return { ...base, cwd: text(data.cwd), command: line || path || text(data.tool) || text(action.name), reason, ...(target && { target }) };
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(entry => typeof entry === "string") : [];
const optionalString = (value: unknown) => typeof value === "string" ? value : undefined;
const optionalNumber = (value: unknown) => typeof value === "number" ? value : undefined;

export function workLogActivity(body: RecordBody): WorkLogActivity | undefined {
  const { kind, run, status, data } = body;
  switch (kind) {
    case "reasoning": return { kind, run, status, summary: stringList(data.summary),
      text: Array.isArray(data.text) ? stringList(data.text) : optionalString(data.text) ?? null };
    case "usage": return { kind, run, status, model: optionalString(data.model), account: optionalString(data.account),
      basis: optionalString(data.basis), input: optionalNumber(data.input), cachedInput: optionalNumber(data.cachedInput),
      output: optionalNumber(data.output), reasoning: optionalNumber(data.reasoning), costUsd: optionalNumber(data.costUsd),
      turns: optionalNumber(data.turns), durationMs: optionalNumber(data.durationMs), last: data.last, total: data.total };
    case "tool_call": return { kind, run, status, server: optionalString(data.server), name: optionalString(data.name),
      durationMs: optionalNumber(data.durationMs), input: data.input, output: data.output, error: data.error };
  }
}

/** A record of a subagent's own transcript: it shows in that subagent's card and right-panel tab, not in the thread. */
export const isSubagentRecord = (body: RecordBody) => subagentTag(body.data) !== undefined;

export type RecordWriterContext = { writer: string; runtime: Runtime; delegated?: boolean };

export function needsRecordWriter(kind: unknown): boolean {
  return kind === "secret_request" || kind === "plan_review";
}

function planReviewItem(body: RecordBody, context?: RecordWriterContext): PlanReviewItem | undefined {
  const plan = subtaskPlanReview(body);
  if (!context || !plan) return;
  const { request, bind, currentMode, resolution, reason } = body.data;
  const state = body.status === "waiting" ? "waiting" : body.status === "completed" ? "approved"
    : body.status === "declined" ? "declined" : body.status === "cancelled" || body.status === "interrupted" ? "cancelled" : undefined;
  const binding = typeof request === "string" && request && typeof bind === "string" && bind ? { request, bind } : undefined;
  if (!state || (state === "waiting" && !binding)) return;
  const mode = normalizePermissionMode(currentMode);
  const effective = normalizePermissionMode(object(resolution).effectiveMode);
  return {
    kind: "plan_review", id: body.item, machine: context.writer, runtime: context.runtime, markdown: plan.markdown,
    modes: [...new Set(plan.modes.flatMap(value => {
      const canonical = normalizePermissionMode(value);
      return canonical ? [MODE_LABEL[canonical]] : [];
    }))],
    currentMode: mode ? MODE_LABEL[mode] : "", state,
    ...(state === "waiting" && binding && { decisionBinding: binding }),
    ...(effective && state === "approved" && { resolution: `以「${MODE_LABEL[effective]}」模式开始` }),
    ...(state === "cancelled" && typeof reason === "string" && { cancelReason: reason }),
  };
}

function nativeShell(value: unknown): string {
  const input = object(value);
  return text(input.command) || text(input.cmd) || text(input.CommandLine);
}

const shellDigest = (shell: string) => b64u(sha256(new TextEncoder().encode(shell)));

export function timelineItem(body: RecordBody, context?: RecordWriterContext): TimelineItem | undefined {
  const item = projectedItem(body, context);
  const subagent = subagentTag(body.data);
  // Pair by the originating operation, never by command text or adjacency.
  if (((body.kind === "command" || body.kind === "tool_call") && item?.kind === "worklog" && item.call && !item.call.generatedImage) ||
      (item?.kind === "approval" && (item.recordType === "command" || item.recordType === "tool"))) {
    const n = body.native;
    // ACP and several native runtimes identify calls within a thread without a turn id.
    if (body.run && n?.provider && n.thread && n.item) {
      item.executionKey = JSON.stringify([body.run, subagent ?? null, n.provider, n.thread, n.turn ?? null, n.item]);
      // An ACP peer can announce a generic tool before supplying the execute shape on
      // its permission request. Keep the tool's own input available for the linked row.
      if (runtimeById(n.provider)?.approvals?.ownCallCard) {
        if (item.kind === "worklog" && item.call?.kind === "mcp" && body.data.server === n.provider) {
          const shell = nativeShell(body.data.input);
          if (shell) item.executionPreview = { code: commandLine(shell, true), digest: shellDigest(shell) };
        } else if (item.kind === "approval" && item.actionKind === "command" && item.tool?.server === n.provider) {
          const shell = text(object(body.data.command).shell);
          if (shell && shell === nativeShell(object(item.toolInput).rawInput)) item.executionDigest = shellDigest(shell);
        }
      }
    }
  }
  return item && subagent ? { ...item, subagent } : item;
}

const TASK_RESULT_ITEM = "itm_task_result_";
const TASK_RESULT_HEADER = /^\[result of (tsk_[^\]\s]+)\][^\n]*(?:\n|$)/;

/**
 * A subtask outcome the writer handed to this thread's agent. The writer names the item `itm_task_result_<attempt>` (a
 * redelivery adds `_<n>`), sends it as the child thread (`origin: "agent"`) and starts its text with `[result of <task>]`.
 */
export function taskResultOf(body: RecordBody): { task?: string; attempt?: string; childThreadId?: string; md: string } | undefined {
  const { item, kind, data } = body;
  if (kind !== "user_message" || !item.startsWith(TASK_RESULT_ITEM) || data.origin !== "agent") return;
  const raw = text(data.text);
  const header = TASK_RESULT_HEADER.exec(raw);
  const bound = typeof data.taskResultAttempt === "string" ? data.taskResultAttempt : undefined;
  const attempt = bound ?? item.slice(TASK_RESULT_ITEM.length).replace(/_\d+$/, "");
  return {
    ...(header && { task: header[1] }),
    ...(attempt && { attempt }),
    ...(typeof data.from === "string" && data.from && { childThreadId: data.from }),
    md: header ? raw.slice(header[0].length) : raw,
  };
}

function projectedItem(body: RecordBody, context?: RecordWriterContext): TimelineItem | undefined {
  const { item: id, data, kind, status } = body;
  if (kind === "notice" && id === PR_SNAPSHOT_ITEM) return;
  const links = kind === "user_message" || kind === "assistant_message" ? refs(data) : undefined;
  switch (kind) {
    case "user_message": {
      if (status !== "completed") return;
      const result = taskResultOf(body);
      if (result) {
        return { kind: "task_result", id, ...result, steer: data.delivery === "steer",
          ...(body.run && { run: body.run }),
          ...(typeof body.ts === "number" && Number.isFinite(body.ts) && body.ts > 0 && { ts: body.ts }) };
      }
      const via = readMessageVia(data.via);
      return { kind: "user", id, md: text(data.text), ...(links && { refs: links }), steer: data.delivery === "steer",
        ...(body.run && { run: body.run }),
        ...(via && { via }),
        ...(typeof body.ts === "number" && Number.isFinite(body.ts) && body.ts > 0 && { ts: body.ts }),
        attachments: sentAttachments(data) };
    }
    case "assistant_message": {
      const attached = sentAttachments(data);
      return {
        kind: "assistant", id, md: text(data.text), ...(links && { refs: links }),
        ...(body.run && { run: body.run }),
        ...(typeof body.ts === "number" && Number.isFinite(body.ts) && body.ts > 0 && { ts: body.ts }),
        ...(attached.length && { attachments: attached }),
        streaming: active(body), interrupted: status === "interrupted",
      };
    }
    case "approval_request": return approvalItem(body);
    case "secret_request": return projectSecret(body, context);
    case "plan_review": return planReviewItem(body, context);
    case "artifact": return projectArtifactRecord(body);
    case "task": return taskItem(body);
    case "subagent":
      // Old Codex writers projected receiverless parent waits as cards. Keep this in sync with VISIBLE_RECORDS.
      if (recordTraits(body.native?.provider).namesNativeChildren && data.origin === "native" && data.tool === "wait" &&
          data.nativeChild === null && Array.isArray(data.nativeChildren) && data.nativeChildren.length === 0) return;
      return subagentItem(body);
    case "file_change": return fileChangeRow(body);
    case "command": return commandRow(body, command(data.command));
    case "tool_call": return toolCallRow(body);
    case "notice": return limitResumedDivider(body) ?? noticeRow(body);
    // A usage limit pauses the thread. The failed run is the one-line notice; the thread's `limit` record is
    // its live state (the strip on the composer), so it has no row of its own.
    case "run": return usageLimitNotice(body);
    case "limit": return;
    case "error": return errorRow(body);
    case "compaction": return compactionRow(body);
    case "question": return questionRow(body) ?? generic(body);
    case "plan": {
      // A written proposal already has a text row. Checklist updates carry steps instead.
      if (text(data.text).trim() || !Array.isArray(data.steps)) return generic(body);
      const steps: PlanItem["steps"] = data.steps.flatMap(value => {
        const step = object(value);
        const label = text(step.text);
        if (!label.trim()) return [];
        return [{ text: label, status: step.status === "running" || step.status === "completed" ? step.status : "pending" }];
      });
      return steps.length ? { kind: "plan", id, steps } : generic(body);
    }
    case "reasoning": {
      // The runtime's own words, as a collapsed 思考 row; an item with no words and no known duration has nothing to show.
      const content = Array.isArray(data.text) ? stringList(data.text).join("\n\n") : text(data.text);
      const thought = content.trim() ? content : Array.isArray(data.summary)
        ? stringList(data.summary).join("\n\n") : text(data.summary);
      const ms = reasoningDuration(body);
      if (!thought.trim() && ms === undefined) return;
      return { kind: "worklog", id, summary: "思考过程", steps: [], reasoning: thought, ...(ms !== undefined && { reasoningMs: ms }) };
    }
    // Progress is projected separately for the composer.
    case "run_progress": return;
    // Token counts feed the usage pages (BOS-701); they are not conversation.
    case "usage": case "ref": case "thread": case "snapshot": case "task_request": case "workspace_attachment": return;
    default: return generic(body);
  }
}

/** A record with no card of its own: one quiet line with whatever text it carries. */
function generic({ item: id, kind, data }: RecordBody): TimelineItem {
  const description = text(data.text) || text(data.summary) || text(data.message) || command(data.command);
  return { kind: "worklog", id, summary: description || kind.replaceAll("_", " "), steps: [] };
}

export function pendingQueue(items: Iterable<RecordBody>): QueuedMessage[] {
  return [...items].filter(row => row.kind === "user_message" && !isSubagentRecord(row) && (row.status === "pending" || row.status === "waiting"))
    .sort((a, b) => Number(object(a.data.queue).position ?? 0) - Number(object(b.data.queue).position ?? 0))
    .map(row => {
      const result = taskResultOf(row);
      if (result) {
        return { id: row.item, text: result.md, taskResult: {
          ...(result.task && { task: result.task }), ...(result.childThreadId && { childThreadId: result.childThreadId }),
          ...(row.status === "waiting" && { unknown: true }) } };
      }
      const files = sentAttachments(row.data);
      const links = refs(row.data);
      return { id: row.item, text: text(row.data.text), ...(files.length && { files }), ...(links && { refs: links }),
        ...(object(row.data.dispatch).state === "refused" && { refused: true as const }) };
    });
}

/** The files and images a sent (or tool/assistant-produced) record carries, as the timeline shows them. */
export const sentAttachments = recordAttachments;

function modelChoice(runtime: Runtime, { model, effort, fast }: RecordBody["data"]) {
  // A disabled speed toggle is implicit, including on models that lack the capability.
  return { runtime, ...(typeof model === "string" && { model }), ...(typeof effort === "string" && { effort }),
    ...(fast === true && { fast }) };
}

export function headerModelSettings(runtime: Runtime, data: RecordBody["data"]): ThreadSummary["writerSettings"] {
  if (!isKnownRuntime(runtime)) return;
  if (data.effort === null || typeof data.effort === "string") {
    return { record: `header:${data.runtimeEpoch ?? 0}`, current: modelChoice(runtime, data) };
  }
}

/** The task list's preview of a summary: its first non-empty line, at most 140 characters. */
export const LATEST_PREVIEW_CHARS = 140;
function latestLine(summary: string): string {
  const line = summary.split(/\r?\n/).map(part => part.trim()).find(Boolean) ?? "";
  const chars = [...line];
  return chars.length > LATEST_PREVIEW_CHARS ? `${chars.slice(0, LATEST_PREVIEW_CHARS - 1).join("")}…` : line;
}

/** `labelOf` says which runtime, model and effort wrote a record (data/run-labels.ts), for the parts of the summary that name one
 * per record (a subagent's runtime, the runtime that dispatched a task). Without it, which is only for callers that have no
 * log positions, the thread's own runtime stands in. */
const blockerLabels = {
  approval_request: "approval", question: "question", plan_review: "plan", secret_request: "secret",
} as const satisfies Record<keyof typeof RUN_PROGRESS_BLOCKERS, WaitingKind>;

export function waitingBlocker({ kind, status }: { kind: unknown; status: unknown }): WaitingKind | undefined {
  if ((status === "pending" || status === "running" || status === "waiting")
    && typeof kind === "string" && Object.hasOwn(blockerLabels, kind)) {
    return blockerLabels[kind as keyof typeof blockerLabels];
  }
}

export function summarize(id: string, writer: string, items: readonly RecordBody[],
  inRuntime = (_item: RecordBody) => true, labelOf?: (body: RecordBody) => RunLabel,
  approvalWithdrawn?: (body: RecordBody) => boolean): ThreadSummary {
  const canonical = items.find(r => r.item === "itm_thread");
  const header = canonical?.kind === "thread" ? canonical : items.find(r => r.kind === "thread");
  const data = header?.data ?? {};
  const workspace = items.findLast(row => row.kind === "workspace" &&
    row.data.owner === writer && row.data.id === id)?.data as WorkspaceView | undefined;
  const attachment = items.findLast(row => row.kind === "workspace_attachment" && row.item === WORKSPACE_ATTACHMENT_ITEM)
    ?.data as ThreadAttachment | undefined;
  const project = object(data.project);
  const provenance = projectedImport(header, false, writer);
  // What a subagent said is not the thread's conversation: no count, no title, no preview.
  const reportedModels = Object.fromEntries(items.flatMap(row =>
    row.kind === "usage" && row.run && !isSubagentRecord(row) && typeof row.data.model === "string" && row.data.model.trim()
      ? [[row.run, row.data.model.trim()]] : []));
  const messages = items.filter(r => !isSubagentRecord(r) &&
    (r.kind === "assistant_message" || r.kind === "user_message" && r.status === "completed"));
  const regrouped = nativeImportGroup(provenance.imported) && items.findLast(importProjectChange)?.data.project;
  const resultDelivery = taskResultDeliveries(items, body => taskResultOf(body)?.attempt);
  const subtasks = items.filter(r => r.kind === "task").map(body => {
    const { id: itemId, title, machineId, state, task, attempt, childThreadId, dependsOn, blockedBy, supersedes, breaker } = taskItem(body);
    const canLinkChild = childThreadId && (body.data.attempt === undefined || attempt !== undefined);
    const usagePause = state === "paused" && attempt ? attemptPause(id, body, attempt) : undefined;
    const latest = latestLine(text(object(body.data.result).summary) || text(body.data.summary));
    const delivery = resultDelivery(attempt, state);
    // §8.8: the writer's retry offer, only when it validates against this card and this parent thread.
    const offer = subtaskRetryOf(body, id);
    const retry = offer && { ...offer, ...retryContextOf(items, body, other => taskItem(other).title) };
    const paused = pausedFieldsOf(body, id);
    return {
      id: itemId, title, machine: machineId, runtime: runtime(object(body.data.target).runtime), state, updatedAt: body.ts,
      ...(task && { task }), ...(attempt && { attempt }), ...(canLinkChild && { childThreadId }),
      ...(usagePause && { usagePause }),
      ...(labelOf?.(body).runtime && { dispatchedBy: labelOf(body).runtime }),
      ...(dependsOn && { dependsOn }), ...(blockedBy && { blockedBy }), ...(supersedes && { supersedes }),
      ...(breaker && { breaker }), ...(latest && { latest }), ...(delivery && { resultDelivery: delivery }),
      ...(retry && { retry }),
      ...(Object.keys(paused).length && { paused }),
      ...(taskProfileOf(body.data) && { profile: taskProfileOf(body.data)! }),
      ...(state === "blocked" && awaitingSourceApproval(body.data) && { awaitingApproval: true as const }),
    };
  });
  // Subagent requests count toward the parent thread's pending decisions.
  const waiting = [...new Set(items.flatMap(record => {
    const blocker = waitingBlocker(record);
    return blocker && (blocker !== "approval" || !approvalWithdrawn?.(record)) ? [blocker] : [];
  }))];
  const running = items.findLast(r => r.kind === "run" && active(r))?.item;
  const latestRun = items.findLast(r => r.kind === "run");
  const lastRunFailed = !running && latestRun?.status === "failed";
  const parentId = parentThreadId(data);
  const locationRuntime = runtime(data.runtime);
  const settingsChanges = items.filter(row => row.kind === "notice" && row.status === "completed" &&
    row.data.code === "settings_changed" && inRuntime(row));
  const latestSettings = settingsChanges.at(-1);
  const nextTurn = running && latestSettings?.data.after === running ? latestSettings : undefined;
  const currentSettings = nextTurn
    ? settingsChanges.findLast(row => row.data.after !== running)
    : latestSettings;
  const writerSettings = latestSettings && isKnownRuntime(locationRuntime) ? {
    record: latestSettings.item,
    current: modelChoice(locationRuntime, currentSettings?.data ?? data),
    ...(nextTurn && { nextTurn: modelChoice(locationRuntime, nextTurn.data) }),
  } : headerModelSettings(locationRuntime, data);
  const permissionMode = provenance.imported ? "read_only" : normalizePermissionMode(data.mode);
  const executionProfile = provenance.imported ? undefined : threadProfileOf(data);
  const modeName = permissionMode && {
    read_only: "只读", approval_required: "需审批", auto_edit: "自动编辑", full_access: "完全放行",
  }[permissionMode];
  const limit = items.find(row => row.item === LIMIT_ITEM);
  const usagePause = limit && threadPause(limit);
  const lineage = relationshipHeader(canonical);
  const delegatedRun = latestRun && lineage?.parent?.task && lineage.parent.attempt &&
    (latestRun.status === "running" || latestRun.status === "waiting" || progressTerminal(latestRun.status))
    ? { status: latestRun.status, at: latestRun.ts } : undefined;
  const childRelationships = [
    ...items.flatMap(body => body.kind === "task" ? [taskRelationship(body, taskItem(body).state)] : []),
    ...nativeRelationships(items, writer, labelOf ? body => labelOf(body).runtime ?? "" : locationRuntime),
  ];
  const firstPrompt = text(messages.find(r => r.kind === "user_message" && !taskResultOf(r))?.data.text);
  const prompted = namedByPrompt({ title: text(data.title), firstPrompt, id });
  return {
    ...(Object.keys(reportedModels).length && { reportedModels }), ...provenance, ...projectedContinuation(canonical, id, writer), ...projectedFork(canonical, id, writer),
    ...(workspace && { workspace }), ...(attachment && { attachment }), ...(usagePause && { usagePause }),
    ...(writerSettings && { writerSettings }),
    ...(executionProfile && executionProfile.kind !== "none" && { executionProfile }),
    ...(typeof data.runtimeEpoch === "number" && Number.isSafeInteger(data.runtimeEpoch) && data.runtimeEpoch >= 0 &&
      { runtimeEpoch: data.runtimeEpoch }),
    id, ...(parentId && { parentThreadId: parentId }), title: threadDisplayTitle({ title: text(data.title), firstPrompt, id }), ...(prompted && { promptTitled: true as const }),
    location: { machineId: writer, runtime: locationRuntime, project: text(regrouped) || text(project.name) || text(provenance.imported?.data.project?.title) || text(project.id) ||
      (nativeImportGroup(provenance.imported)?.kind === "candidate" ? "发现的项目" : scratchLabel(data)),
      ...(isScratchHeader(data) && { scratch: true as const }),
      ...(isProjectId(regrouped) ? { projectId: regrouped } : isProjectId(project.id) ? { projectId: project.id } : {}),
      path: text(project.path), model: text(data.model),
      branch: workspace?.branch ?? attachment?.branch?.replace("refs/heads/", "") ?? text(project.branch),
      mode: modeName ?? "只读", ...(permissionMode && { permissionMode }) },
    updatedAt: items.reduce((time, r) => r.kind === "workspace" || r.kind === "workspace_attachment" ? time : Math.max(time, r.ts),
      provenance.imported?.data.importedFrom.updatedAt ?? 0),
    badge: waiting.length ? "waiting_approval" : running ? "running" : null,
    messageCount: messages.length, waiting, ...(lastRunFailed && { lastRunFailed: true as const }), subtasks,
    ...(lineage && { relationshipHeader: lineage }), ...(delegatedRun && { delegatedRun }), childRelationships,
  };
}

export function searchable(body: RecordBody): string {
  if (isSubagentRecord(body)) return "";
  const item = timelineItem(body);
  switch (item?.kind) {
    case "user": return [item.md, ...item.attachments?.map(a => a.name) ?? []].join("\n");
    case "assistant": return item.md;
    case "approval": return [item.command, item.reason].join("\n");
    case "subtask": return [item.title, item.body].join("\n");
    case "subagent": return [item.title, item.body].filter(Boolean).join("\n");
    case "question": return item.questions.map(q => q.prompt).join("\n");
    case "notice": return [item.title, item.body].filter(Boolean).join("\n");
    case "artifact": return item.state === "active" ? item.title : "";
    case "worklog": return item.summary;
    default: return body.kind === "thread" ? text(body.data.title) : "";
  }
}
