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
  /** False when the target sent only the beginning and this device cannot find the rest. */
  textComplete: boolean;
  /** Decided once: the target never remembers a decision about a task with its own permission profile. */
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
 * The target cuts the text at 1024 bytes without saying so, and never inside a character. A shorter text is whole.
 */
const PREVIEW_CUT_FROM_BYTES = 1021;

/** The texts of the subtasks that a spawn approval on the source machine lists. */
export function spawnTexts(body: RecordBody): { attempt: string; text: string }[] {
  if (body.kind !== "approval_request") return [];
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const input = object(object(body.data.action).input);
  const entries = Array.isArray(input.tasks) ? input.tasks.map(object) : [input];
  return entries.flatMap(e => (typeof e.attempt === "string" && typeof e.text === "string" ? [{ attempt: e.attempt, text: e.text }] : []));
}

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
  context: { machines: readonly Machine[]; nameOf: MachineNameOf; fullText?: string | undefined; now?: number },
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
  const whole = new TextEncoder().encode(data.textPreview).length < PREVIEW_CUT_FROM_BYTES;
  const full = !whole && context.fullText?.startsWith(data.textPreview) ? context.fullText : undefined;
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
      project: project?.name ?? data.project,
      projectId: data.project,
      path: project?.path ?? "",
      branch: "",
      workspaceMode: "main",
      model: "",
      permissionMode,
    },
    mode: data.mode,
    text: full ?? data.textPreview,
    textComplete: whole || full !== undefined,
    onceOnly: data.profile !== undefined || unsupported,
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

export const INCOMING_MODE_TEXT: Readonly<Record<IncomingTask["mode"], string>> = {
  read_only: "只读",
  approval_required: "每次操作都要批准",
  auto: "自动执行，不逐项询问",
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
    subtitle: `来自“${task.sourceName}”，在“${task.targetName}”的 ${task.location.project} 运行`,
    ts: task.ts,
  };
}

/** The first line of the task. */
export function incomingTaskTitle(task: IncomingTask): string {
  return task.text.split("\n").find(line => line.trim())?.trim() ?? "没有内容的任务";
}
