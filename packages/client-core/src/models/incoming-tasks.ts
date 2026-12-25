import { parseTaskRequest, ProtocolError, type RecordBody, type TaskDecisionBinding } from "@bosun/protocol";
import type { AttentionItem, Machine, MachineId, PermissionMode, RuntimeId, RuntimeLabel, ThreadId, ThreadLocation } from "../types.ts";
import type { MachineNameOf } from "./daemon-text.ts";
import { runtimeMeta } from "./runtime-visibility.ts";

export type IncomingTaskState = "pending" | "accepted" | "declined" | "expired" | "withdrawn";

/** A task another machine asks this account's machine to run. Nothing starts on the target before a client accepts it. */
export interface IncomingTask {
  id: string;
  /** The thread the target machine keeps its requests in. It is no conversation and never shows in a list. */
  threadId: ThreadId;
  requestId: string;
  sourceId: MachineId;
  sourceName: string;
  targetId: MachineId;
  targetName: string;
  targetOnline: boolean;
  /** Where the task would run. */
  location: ThreadLocation;
  /** `auto` covers every mode that does not ask for each action, full access included: the target does not say which. */
  mode: "read_only" | "approval_required" | "auto";
  text: string;
  /** False when the target sent only the beginning. Such a task can only be declined. */
  textComplete: boolean;
  /** Decided once: the target remembers no decision about its own tasks or one with its own permission profile. */
  onceOnly: boolean;
  /** This client cannot sign a decision about it. */
  unsupported: boolean;
  expiresAt: number;
  state: IncomingTaskState;
  ts: number;
}

export type IncomingTaskDecision = "accept" | "decline";

export interface IncomingTaskOutcome {
  /** The rules of the target changed meanwhile, so this decision counts for this task only. */
  rememberSkipped?: true;
}

/** The header of the thread a machine keeps its requests in. */
export function isIncomingTasksHeader(data: Record<string, unknown>): boolean {
  return data.purpose === "incoming_tasks";
}

/**
 * The target cuts the preview at 1024 bytes without saying so, and never inside a character. A shorter text is whole.
 */
const PREVIEW_CUT_FROM_BYTES = 1021;

/** What the daemon names as the project of a task that belongs to none. */
const NO_PROJECT = "prj_default";

interface ParsedRequest {
  record: ReturnType<typeof parseTaskRequest>;
  unsupported: boolean;
}

function parse(body: RecordBody): ParsedRequest | undefined {
  try {
    return { record: parseTaskRequest(body, { profiles: true }), unsupported: false };
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
  }
  try {
    const { profile: _, ...data } = body.data;
    return { record: parseTaskRequest({ ...body, data }, { profiles: true }), unsupported: true };
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return undefined;
  }
}

/** Reads a verified `task_request` record. `target` is the verified writer of the thread. */
export function readIncomingTask(
  body: RecordBody,
  owner: { threadId: ThreadId; target: MachineId },
  context: { machines: readonly Machine[]; nameOf: MachineNameOf; now?: number; locationOf?: (taskId: string) => ThreadLocation | undefined },
): IncomingTask | undefined {
  const parsed = parse(body);
  if (!parsed) return undefined;
  const { record, unsupported } = parsed;
  const { data } = record;
  const target = context.machines.find(m => m.id === owner.target);
  const project = target?.projects.find(p => p.id === data.project);
  const runtimeId: RuntimeId = data.runtime === "codex" || data.runtime === "agy" ? data.runtime : "claude";
  const runtime: RuntimeLabel = runtimeMeta(runtimeId).label;
  const permissionMode: PermissionMode = data.mode === "auto" ? "auto_edit" : data.mode;
  const noProject = !project && data.project === NO_PROJECT;
  // The request names no model. A task of the machine itself already has its thread, which does.
  const own = data.source === owner.target ? context.locationOf?.(data.task) : undefined;
  const whole = new TextEncoder().encode(data.textPreview).length < PREVIEW_CUT_FROM_BYTES;
  const targetName = target?.name ?? context.nameOf(owner.target) ?? "未知的机器";
  const state: IncomingTaskState =
    record.status === "completed"
      ? record.data.decision === "accept" ? "accepted" : "declined"
      : record.status === "cancelled"
        ? record.data.reason
        : data.expiresAt <= (context.now ?? Date.now()) ? "expired" : "pending";
  return {
    id: `${owner.threadId}:${data.request}`,
    threadId: owner.threadId,
    requestId: data.request,
    sourceId: data.source,
    sourceName: context.nameOf(data.source) ?? "未知的机器",
    targetId: owner.target,
    targetName,
    targetOnline: target?.online ?? false,
    location: {
      machineId: owner.target,
      machineName: targetName,
      runtimeId,
      runtime,
      project: noProject ? "" : project?.name ?? data.project,
      ...(noProject ? {} : { projectId: data.project }),
      path: project?.path ?? "",
      branch: "",
      workspaceMode: noProject ? "scratch" : "main",
      model: own?.model ?? "",
      ...(own?.effort ? { effort: own.effort } : {}),
      permissionMode,
    },
    mode: data.mode,
    text: data.text ?? data.textPreview,
    textComplete: whole || data.text !== undefined,
    onceOnly: data.profile !== undefined || unsupported || data.source === owner.target,
    unsupported,
    expiresAt: data.expiresAt,
    state,
    ts: body.ts,
  };
}

/** Why this task cannot be accepted here now. Declining stays possible for a text that is cut. */
export function incomingTaskBlock(task: IncomingTask, connected: boolean): { reason: string; decline: boolean } | undefined {
  if (task.state !== "pending") return { reason: INCOMING_STATE_TEXT[task.state], decline: false };
  if (!connected) return { reason: "连接断开了，恢复后可以处理。", decline: false };
  if (!task.targetOnline) return { reason: `“${task.targetName}”不在线，上线后可以处理。`, decline: false };
  if (task.unsupported) return { reason: "这个版本不认识任务要求的权限配置，请更新后再处理。", decline: false };
  if (!task.textComplete) {
    return {
      reason: `这里只收到任务的开头，看不到全文，所以不能接受。请在“${task.sourceName}”上缩短任务后重新派发。`,
      decline: true,
    };
  }
  return undefined;
}

/**
 * `auto` promises no silence: in the usual mode Claude Code asks before it runs a command, and Codex before it leaves
 * its sandbox. Only full access asks nothing, and the target does not say when it is that.
 */
export const INCOMING_MODE_TEXT: Readonly<Record<IncomingTask["mode"], string>> = {
  read_only: "只读",
  approval_required: "修改文件和运行命令前会先询问",
  auto: "自动修改文件，其他操作可能会询问",
};

export const INCOMING_STATE_TEXT: Readonly<Record<Exclude<IncomingTaskState, "pending">, string>> = {
  accepted: "已接受。",
  declined: "已拒绝。",
  expired: "这个请求已经过期，需要重新派发。",
  withdrawn: "对方已经撤回这个请求。",
};

/** Throws instead of signing a decision the user could not have made knowingly. */
export function assertIncomingDecision(task: IncomingTask | undefined, decision: IncomingTaskDecision, connected: boolean): asserts task is IncomingTask {
  if (!task) throw new ProtocolError("stale_task", "这个请求已经不在了。");
  const block = incomingTaskBlock(task, connected);
  if (block && !(decision === "decline" && block.decline)) throw new ProtocolError("not_sent", block.reason);
}

/** The signed command. The target checks every field against the request it wrote. */
export function taskDecideCommand(body: RecordBody, decision: IncomingTaskDecision, remember: boolean) {
  const { data } = parseTaskRequest(body, { profiles: true });
  const binding: Omit<TaskDecisionBinding, "target"> = {
    task: data.task,
    attempt: data.attempt,
    request: data.request,
    spawnDigest: data.spawnDigest,
  };
  return {
    op: "task_decide" as const,
    ...binding,
    decision,
    ...(data.profile !== undefined ? { profile: data.profile } : remember ? { remember: true as const } : {}),
  };
}

export function incomingTaskAttention(task: IncomingTask): AttentionItem {
  const { project } = task.location;
  const where = project ? `在“${task.targetName}”的 ${project} 运行` : `在“${task.targetName}”运行，不属于任何项目`;
  return {
    id: task.id,
    threadId: task.threadId,
    threadTitle: `来自“${task.sourceName}”的任务`,
    machineId: task.targetId,
    machineName: task.targetName,
    runtime: task.location.runtime,
    kind: "task_request",
    itemId: task.requestId,
    title: incomingTaskTitle(task),
    subtitle: `来自“${task.sourceName}”，${where}`,
    ts: task.ts,
  };
}

/** The first line of the task. */
export function incomingTaskTitle(task: IncomingTask): string {
  return task.text.split("\n").find(line => line.trim())?.trim() ?? "没有内容的任务";
}
