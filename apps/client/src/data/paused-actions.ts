// The actions on work paused at a usage limit (protocol §8.1b, §8.8): reassigning a paused subtask with or without its
// context, giving up on an attempt whose machine was removed, and what the card says about both. The offers come from the
// parent writer's verified card and are read with the shared closed parsers; the client forms only the destination part of
// an action, signs its digest, and changes nothing on a card by itself. Pure TypeScript with no UI imports.
import {
  commandDigest, parseTaskAbandoned, parseTaskClientCommand, parseTaskGiveUp, parseTaskReassign, parseTaskRetirement,
  reassignAction, retryActionDigest, type HandoffBoundary, type HandoffPreview, type PermissionMode, type ReassignDestination,
  type RecordBody, type RetryAction, type RetryActionV2, type TaskAbandoned, type TaskCarry, type TaskGiveUp,
  type TaskReassign, type TaskRetirement,
} from "@bosun/protocol";
import { MODE_LABEL } from "./permissions";
import type { Project } from "./projects";
import { isSubtaskRuntime, runtimeNames, SUBTASK_PROFILE_RUNTIME } from "./runtime-registry";
import { contextFromTask, neverSent } from "./subtask-records";
import { taskRetryFailure, taskRetryMessage, type TaskRetryFailureKind } from "./subtask-retry";
import type { Machine, SubtaskState } from "./types";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * A card's validated `reassign`, with the text the new attempt is sent. `unsent`: the card is a replacement that ended
 * before it was sent, so nothing of it ran and there is nothing to stop or to carry.
 */
export type SubtaskReassign = TaskReassign & { text: string; unsent?: true };

/** What the parent's verified card says about the actions on its current attempt. */
export type SubtaskPausedFields = {
  reassign?: SubtaskReassign;
  retirement?: TaskRetirement;
  giveUp?: TaskGiveUp;
  abandoned?: TaskAbandoned;
  /** The pause's continue may or may not have been delivered: nothing is moved until that is settled. */
  dispatchUnknown?: true;
  /** The attempt ended without a proven delivery of its carried first turn. */
  deliveryUnconfirmed?: true;
  /** A replacement that ended before it was sent: nothing of it, context included, ever reached a runtime. */
  neverSent?: true;
};

function read<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return;
  try { return parse(value); } catch { return; }
}

/**
 * The card's `reassign`, or undefined when it cannot be trusted: the closed parser must accept it, and its action must
 * describe this card — parent thread, task, attempt, machine, runtime, project and the very text the card says was sent.
 */
function reassignOf(body: RecordBody, parent: string): SubtaskReassign | undefined {
  const offer = read(body.data.reassign, parseTaskReassign);
  const context = offer && contextFromTask(body);
  if (!offer || !context || context.refs.length || context.attachments.length) return;
  const data = body.data;
  const target = object(data.target);
  const { action } = offer;
  const isolation = data.isolation === undefined ? "shared" : data.isolation;
  const unsent = neverSent(body) && (data.state === "cancelled" || data.state === "not_started");
  if (action.thread !== parent || action.task !== data.task || action.from !== data.attempt || action.target !== target.machine ||
      action.runtime !== target.runtime || action.project !== target.project || action.workspace !== isolation ||
      commandDigest(context.text) !== action.text || data.state !== "paused" && data.state !== "failed" && !unsent) return;
  return { ...offer, text: context.text, ...(unsent && { unsent: true as const }) };
}

export function pausedFieldsOf(body: RecordBody, parent: string): SubtaskPausedFields {
  if (body.kind !== "task") return {};
  const reassign = reassignOf(body, parent);
  const retirement = read(body.data.retirement, parseTaskRetirement);
  const giveUp = read(body.data.giveUp, parseTaskGiveUp);
  const abandoned = read(body.data.abandoned, parseTaskAbandoned);
  return {
    ...(reassign && { reassign }), ...(retirement && { retirement }), ...(giveUp && { giveUp }), ...(abandoned && { abandoned }),
    ...(body.data.state === "paused" && object(body.data.limit).dispatch !== undefined && { dispatchUnknown: true as const }),
    ...(body.data.reason === "delivery_unconfirmed" && { deliveryUnconfirmed: true as const }),
    ...(neverSent(body) && (body.data.state === "cancelled" || body.data.state === "not_started") && { neverSent: true as const }),
  };
}

// --- destinations ------------------------------------------------------------------------------------------------

export const ACCOUNT_NOTE = "使用该机器当前登录的账号";
export const NO_PROJECT = "该机器上没有这个项目";
export const NO_REASSIGN = "该机器不支持改派";
export const CURRENT_RUNTIME = "当前运行时";
export const NO_DEFAULT_MODEL = "该机器没有这个运行时的默认模型";

export type ReassignRow = {
  key: string;
  to: ReassignDestination;
  machine: string;
  runtime: string;
  project: string;
  online: boolean;
  /** Why the row cannot be picked. */
  disabled?: string;
  /** The action this row would sign; absent for a disabled row. */
  action?: RetryAction | RetryActionV2;
};

const runtimeLabel = (id: string) => Object.hasOwn(runtimeNames, id) ? runtimeNames[id as keyof typeof runtimeNames] : id;

/**
 * The destination project for the paused one (§8.8): the same id on the same machine, otherwise exactly one project there
 * with the same repository. A suggestion, shown in the confirmation; the writer infers nothing.
 */
export function destinationProject(
  projects: readonly Project[], from: { machineId: string; project: string }, machineId: string,
): Project | undefined {
  if (machineId === from.machineId) return projects.find(row => row.machineId === machineId && row.id === from.project);
  const remote = projects.find(row => row.machineId === from.machineId && row.id === from.project)?.remote;
  if (!remote) return;
  const matches = projects.filter(row => row.machineId === machineId && row.remote === remote);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Every `machine + runtime` the paused attempt could move to; a row that cannot be picked says why. */
export function reassignRows(offer: SubtaskReassign, machines: readonly Machine[], projects: readonly Project[]): ReassignRow[] {
  const base = offer.action;
  const profiled = (runtime: string) => runtime === SUBTASK_PROFILE_RUNTIME.id ? SUBTASK_PROFILE_RUNTIME.profile.id : undefined;
  return machines.flatMap(machine => (machine.runtimes ?? []).filter(runtime => isSubtaskRuntime(runtime.id)).map(runtime => {
    const project = destinationProject(projects, { machineId: base.target, project: base.project }, machine.id);
    const to = { target: machine.id, project: project?.id ?? base.project, runtime: runtime.id };
    const row = {
      key: `${machine.id}:${runtime.id}`, to, machine: machine.name, runtime: runtimeLabel(runtime.id),
      project: project?.name.trim() || "", online: machine.online,
    };
    const profile = profiled(runtime.id);
    const supported = machine.taskOrchestrationV1 === true &&
      (profile === undefined || machine.taskProfileChildren === true && runtime.profiles?.includes(profile) === true);
    if (machine.id === base.target && runtime.id === base.runtime) return { ...row, disabled: CURRENT_RUNTIME };
    if (!supported) return { ...row, disabled: NO_REASSIGN };
    if (!project) return { ...row, disabled: NO_PROJECT };
    const action = reassignAction(base, to, runtime.models?.find(model => model.default)?.id);
    return action ? { ...row, action } : { ...row, disabled: NO_DEFAULT_MODEL };
  }));
}

// --- carried context ---------------------------------------------------------------------------------------------

export const CARRY_LABEL = "带上子会话摘要和已改文件清单";
export const CARRY_NOTE = "文件内容不会复制。";
export const CARRY_SECRET = "该子会话处理过密钥，不能带上下文";
export const CARRY_UNSUPPORTED = "该机器不支持带上下文";
export const CARRY_NOT_SENT = "这次尝试没有发出，没有可带的上下文";
export const VIEW_EXCERPT = "查看摘要";
export const PREVIEW_RETRY_LABEL = "重试";
export const SCROLL_TO_END = "看到摘要末尾后才能确认。";

/** Why the carry toggle is disabled for a destination, or undefined when it can be turned on. */
export function carryBlocked(offer: SubtaskReassign, machines: readonly Machine[], row: ReassignRow): string | undefined {
  if (offer.noCarry) return CARRY_SECRET;
  if (offer.unsent) return CARRY_NOT_SENT;
  const supports = (id: string) => machines.find(machine => machine.id === id)?.pauseActions === true;
  return supports(offer.action.target) && supports(row.to.target) ? undefined : CARRY_UNSUPPORTED;
}

/** Whether the excerpt has to be read in full before confirming: it leaves the machine that wrote it. */
export const mustReadExcerpt = (offer: SubtaskReassign, row: ReassignRow) => row.to.target !== offer.action.target;

export function carryStatements(offer: SubtaskReassign, row: ReassignRow): string[] {
  return [
    `摘要会作为历史上下文放进新运行时（${row.runtime}）的提示词。它不授予任何权限，但模型会读到其中的内容。`,
    ...(mustReadExcerpt(offer, row) ? [`摘要会加密发送给 ${row.machine}。`] : []),
  ];
}

export const excerptSize = (preview: Pick<HandoffPreview, "bytes" | "entries">) =>
  `${preview.bytes < 1024 ? `${preview.bytes} 字节` : `${(preview.bytes / 1024).toFixed(1)} KB`} · ${preview.entries} 段`;

/** What a signed reassign carries for a preview: the boundary, and the reviewed bytes' digest. */
export function carryOf(pauseId: string, preview: { boundary: HandoffBoundary; excerpt: string }): TaskCarry {
  return { pauseId, boundary: preview.boundary, excerpt: preview.excerpt };
}

// --- the confirmation and the command ----------------------------------------------------------------------------

export const REASSIGN_LABEL = "改派";
export const REASSIGN_TO_LABEL = "改派到…";
export const REASSIGN_TITLE = "改派这个子任务？";
export const MAY_HAVE_RUN = "上一次尝试可能已经执行过。";

export type ReassignConfirmation = { title: string; lines: string[]; confirm: string; cancel: string };

export function reassignConfirmation(input: {
  offer: SubtaskReassign; row: ReassignRow; mode: PermissionMode; carry: boolean; queuedFollowUps?: number;
  deliveryUnconfirmed?: boolean;
}): ReassignConfirmation {
  const { offer, row, carry, queuedFollowUps } = input;
  const action = row.action!;
  return {
    title: REASSIGN_TITLE,
    lines: [
      `新的尝试在 ${row.machine} 上，项目 ${row.project || "未命名项目"}，运行时 ${row.runtime}，模型 ${action.model}，权限最多「${MODE_LABEL[input.mode]}」。`,
      ACCOUNT_NOTE + "。",
      `将用掉 1 次重试（已用 ${offer.used}/${offer.limit}）。`,
      ...(carry ? ["会带上子会话摘要和已改文件清单。", ...carryStatements(offer, row)] : ["不带上下文。"]),
      // An attempt that never left has nothing to stop.
      ...(offer.unsent ? [] : [
        "原尝试会被停止。如果它在停止前已完成，新尝试仍会运行，这次重试不退还。",
        "原机器确认停止之前，新尝试不会开始。如果原机器再也无法回来，需要先把它从账号移除，再放弃原尝试。",
      ]),
      ...(queuedFollowUps ? [`排队给原尝试的 ${queuedFollowUps} 条跟进不会带过去。`] : []),
      ...(input.deliveryUnconfirmed ? [MAY_HAVE_RUN] : []),
    ],
    confirm: REASSIGN_LABEL, cancel: "取消",
  };
}

/** The closed `task_retry` body of a reassign (the signer adds `ckpt`). The protocol parser is the judge of its shape. */
export function reassignBody(thread: string, action: RetryAction | RetryActionV2, mode: PermissionMode,
  to: ReassignDestination, carry?: TaskCarry) {
  const body = parseTaskClientCommand({
    op: "task_retry", thread, task: action.task, attempt: action.from, action: retryActionDigest(action), mode, origin: "user",
    to, ...(carry && { carry }),
  });
  if (body.op !== "task_retry") throw new Error("Invalid reassign");
  return body;
}

export function previewBody(thread: string, task: string, attempt: string) {
  const body = parseTaskClientCommand({ op: "task_handoff_preview", thread, task, attempt, origin: "user" });
  if (body.op !== "task_handoff_preview") throw new Error("Invalid preview");
  return body;
}

export function abandonBody(thread: string, task: string, attempt: string, target: string) {
  const body = parseTaskClientCommand({ op: "task_cancel", thread, task, attempt, origin: "user", abandon: { target } });
  if (body.op !== "task_cancel") throw new Error("Invalid give-up");
  return body;
}

export type PausedFailureKind = TaskRetryFailureKind | "dispatch_unknown" | "carry_secret" | "same_runtime" | "unavailable" |
  "target_not_revoked" | "invalid_request";
export type PausedOutcome = { kind: "applied" } | { kind: PausedFailureKind };

export const DISPATCH_UNKNOWN = "续跑是否送达未知，请先继续或停止这个子任务";

const pausedMessages: Partial<Record<PausedFailureKind, string>> = {
  dispatch_unknown: DISPATCH_UNKNOWN,
  carry_secret: CARRY_SECRET,
  same_runtime: "和当前尝试的机器和运行时相同，这次没有改派。",
  unavailable: "暂时读不到子会话的记录，这次没有发出改派。稍后再试。",
  target_not_revoked: "机器还不知道那台机器已经移除，这次没有放弃。稍后再试。",
  // An older writer's closed parser: not taken as "unsupported" until discovery says so.
  invalid_request: "请求无效，什么都没有改动。",
};

export const pausedMessage = (kind: PausedFailureKind): string =>
  pausedMessages[kind] ?? taskRetryMessage(kind as TaskRetryFailureKind);

/** What a signed reassign, preview or give-up threw. */
export function pausedFailure(error: unknown, sealed = true): PausedOutcome {
  const result = sealed ? object(object(error).result) : {};
  if (result.outcome === "rejected") {
    const reason = result.reason;
    if (reason === "invalid") return { kind: "invalid_request" };
    if (reason === "dispatch_unknown" || reason === "carry_secret" || reason === "same_runtime" || reason === "unavailable" ||
        reason === "target_not_revoked") return { kind: reason };
  }
  return taskRetryFailure(error, sealed);
}

// --- retirement and give-up --------------------------------------------------------------------------------------

export const GIVE_UP_LABEL = "放弃原尝试";

export const giveUpConfirmation = (machine: string) => ({
  title: "放弃原尝试？",
  lines: [
    `${machine} 已从账号移除，但无法确认原尝试是否已经停止。`,
    "那台机器可能仍在运行原尝试，Bosun 无法停止它。",
    "它在那里做的任何事（改文件、推送代码、使用该机器登录账号的额度）都不会被收集，也不会被撤销。",
    "它之后产生的结果会被拒收。",
    "新的尝试可能与它重复或冲突。此操作无法撤销。",
  ],
  confirm: GIVE_UP_LABEL, cancel: "取消",
});

/**
 * What a card says about an attempt that has not retired (§8.8). `writer` is the parent thread's own machine, whose stuck
 * attempt has no recovery by removing a machine.
 */
export function retirementText(fields: SubtaskPausedFields, writer: string, machineName: (id: string) => string): string[] {
  const { retirement, giveUp } = fields;
  if (giveUp) {
    return [retirement ? `${machineName(giveUp.target)} 已从账号移除，无法确认原尝试是否停止。放弃原尝试后，任务才能继续。`
      : `${machineName(giveUp.target)} 已从账号移除，无法确认这次尝试是否停止。`];
  }
  if (!retirement) return [];
  if (!retirement.target) {
    return ["原尝试的记录已删除，无法确认它是否停止，这个任务不能再继续。需要继续这项工作，请让父会话新开一个子任务。删除父会话只有在它能通过正常删除检查时才可行（没有未结束、或在其他机器上的子任务）。"];
  }
  if (retirement.proof !== "awaited") return [];
  return [retirement.target === writer
    ? "原尝试在本机上还没有确认停止，任务可能一直停在这里，在此之前本机也可能无法回退到旧版本。移除本机解决不了：移除后本机的 Bosun 会停止服务。需要继续这项工作，请让父会话新开一个子任务。"
    : `原尝试仍在停止。请让 ${machineName(retirement.target)} 保持联网。如果这台机器再也无法回来，先把它从账号移除，再在这里放弃原尝试。`];
}

export function abandonedText(abandoned: TaskAbandoned, state: SubtaskState, current: string | undefined,
  machineName: (id: string) => string, time: string): string {
  const text = `已放弃原尝试（${machineName(abandoned.target)}，${time}）。没有确认它已停止，它之后的结果会被拒收。`;
  return state === "done" && current === abandoned.attempt ? `${text}它已经交回的结果保留。` : text;
}

/** Said by a machine-removal confirmation when that machine holds an attempt that has not retired. */
export const REMOVAL_NOTE = "移除后，这些任务需要在任务卡上放弃原尝试，才能继续。";

// --- context delivery --------------------------------------------------------------------------------------------

/**
 * What a card says about carried context (§8.8): delivery is stated only from the destination's own `task_handoff` notice.
 * `carried` is whether this client knows the attempt was sent context.
 */
export function deliveryText(input: {
  notice?: { entries: number; dropped: number; delivered: string } | undefined;
  carried: boolean;
  state: SubtaskState;
  deliveryUnconfirmed?: boolean | undefined;
  /** The attempt ended before it was sent, whatever its state says. */
  neverSent?: boolean | undefined;
}): string | undefined {
  const { notice, carried, state, deliveryUnconfirmed, neverSent } = input;
  if (notice) {
    return notice.delivered ? `上下文已送入（${notice.entries - notice.dropped} 段，略去 ${notice.dropped} 段）`
      : "上下文未送入：超出该运行时的预算";
  }
  if (deliveryUnconfirmed) return "上下文是否送达无法确认；这次尝试可能已经执行过一部分。不会自动重发。";
  if (!carried) return;
  return state === "not_started" || neverSent ? "上下文未送入" : "上下文：待确认";
}

// --- a paused top-level thread -----------------------------------------------------------------------------------

export const SWITCH_LABEL = "换个运行时";
export const END_LABEL = "不再续跑";
export const CARRY_ON_LABEL = "接着做";
/** The message the 接着做 chip sends: an ordinary user send. */
export const CARRY_ON_TEXT = "接着做";
export const switchElsewhere = (machine: string) => `线程在 ${machine} 上，只能换这台的运行时`;
