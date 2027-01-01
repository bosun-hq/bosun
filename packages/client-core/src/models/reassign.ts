import {
  ProtocolError,
  commandDigest,
  parseTaskAbandoned,
  parseTaskClientCommand,
  parseTaskGiveUp,
  parseTaskReassign,
  parseTaskRetirement,
  reassignAction,
  retryActionDigest,
  type HandoffPreview,
  type ReassignDestination,
  type RetryAction,
  type RetryActionV2,
  type TaskAbandoned,
  type TaskClientCommand,
  type TaskGiveUp,
  type TaskReassign,
  type TaskRetirement,
} from "@bosun/protocol";
import type { BosunDataSource, Machine, MachineId, ProjectInfo, RuntimeId, SubtaskItem } from "../types.ts";
import type { MachineNameOf } from "./daemon-text.ts";
import { policyRefusal, SUBTASK_RUNTIMES } from "./dispatch-targets.ts";
import { runtimeBlock } from "./runtime-setup.ts";
import { modeCeiling, PERMISSION_MODE_META, runsUnderProfile, runtimeById, tightestWindow, visibleMachineRuntimes } from "./runtime-visibility.ts";

/** Moving a subtask that is paused or whose machine is gone to another place (`docs/protocol.md` §8.8). */

/** `unsent`: nothing of the attempt ever ran, so there is nothing to stop or to take along. */
export type ReassignOffer = TaskReassign & { unsent?: true };

/** What the parent's machine says about the current attempt of a subtask, beside its state. */
export interface SubtaskMoves {
  reassign?: ReassignOffer;
  retirement?: TaskRetirement;
  giveUp?: TaskGiveUp;
  abandoned?: TaskAbandoned;
  /** The failed starts that stopped it. Naming them lets it start again. */
  reopen?: string;
  /** Nothing is moved until it is settled whether the work went on. */
  dispatchUnknown?: true;
  deliveryUnconfirmed?: true;
  unsent?: true;
  /** The attempt that this one replaced. */
  supersedes?: string;
}

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function read<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parse(value);
  } catch {
    return undefined;
  }
}

/** The offer, when it is about exactly this card and the text that the card says was sent. */
function readReassign(card: Record<string, unknown>, parent: string, unsent: boolean): ReassignOffer | undefined {
  const offer = read(card.reassign, parseTaskReassign);
  const sent = objectOf(card.contextSent);
  if (!offer || typeof sent.text !== "string" || [sent.refs, sent.attachments].some(list => !Array.isArray(list) || list.length > 0)) return undefined;
  const { action } = offer;
  const target = objectOf(card.target);
  const same = action.thread === parent && action.task === card.task && action.from === card.attempt && action.target === target.machine
    && action.runtime === target.runtime && action.project === target.project && action.workspace === (card.isolation ?? "shared")
    && action.text === commandDigest(sent.text);
  return same && (unsent || card.state === "paused" || card.state === "failed") ? { ...offer, ...(unsent && { unsent: true as const }) } : undefined;
}

export function readSubtaskMoves(card: Record<string, unknown>, parent: string): SubtaskMoves | undefined {
  const unsent = objectOf(card.contextSent).unsent === true && (card.state === "cancelled" || card.state === "not_started");
  const reassign = readReassign(card, parent, unsent);
  const retirement = read(card.retirement, parseTaskRetirement);
  const giveUp = read(card.giveUp, parseTaskGiveUp);
  const abandoned = read(card.abandoned, parseTaskAbandoned);
  const breaker = objectOf(card.breaker);
  const moves: SubtaskMoves = {
    ...(reassign && { reassign }),
    ...(retirement && { retirement }),
    ...(giveUp && { giveUp }),
    ...(abandoned && { abandoned }),
    ...(card.state === "failed" && breaker.state === "open" && typeof breaker.chain === "string" && { reopen: breaker.chain }),
    ...(card.state === "paused" && objectOf(card.limit).dispatch !== undefined && { dispatchUnknown: true as const }),
    ...(card.reason === "delivery_unconfirmed" && { deliveryUnconfirmed: true as const }),
    ...(unsent && { unsent: true as const }),
    ...(typeof card.supersedes === "string" && { supersedes: card.supersedes }),
  };
  return Object.keys(moves).length > 0 ? moves : undefined;
}

// ── where to ─────────────────────────────────────────────────────────────────

export const ACCOUNT_NOTE = "使用该机器当前登录的账号";

export interface ReassignRow {
  key: string;
  machineId: MachineId;
  machine: string;
  runtime: string;
  project: string;
  online: boolean;
  /** Why it cannot be picked. */
  disabled?: string;
  /** Absent on a row that cannot be picked. */
  move?: { to: ReassignDestination; action: RetryAction | RetryActionV2 };
}

/** The same project on the same machine, otherwise the only one there with the same repository. */
function destinationProject(machines: readonly Machine[], from: { target: string; project: string }, to: Machine): ProjectInfo | undefined {
  const origin = machines.find(({ id }) => id === from.target)?.projects.find(({ id }) => id === from.project);
  if (to.id === from.target || !origin?.remote) return to.id === from.target ? origin : undefined;
  const matches = to.projects.filter(({ remote }) => remote === origin.remote);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Every machine and agent the subtask could move to. `writer` is the machine of the parent thread, which hands it over. */
export function reassignRows(offer: ReassignOffer, machines: readonly Machine[], writer?: MachineId): ReassignRow[] {
  const base = offer.action;
  const from = machines.find(({ id }) => id === writer);
  return machines.flatMap(machine => machine.runtimes.filter(({ id }) => SUBTASK_RUNTIMES.includes(id)).map(runtime => {
    const project = destinationProject(machines, base, machine);
    const row = {
      key: `${machine.id}:${runtime.id}`, machineId: machine.id, machine: machine.name, runtime: runtimeById(runtime.id)?.label ?? runtime.id,
      project: project?.name ?? "", online: machine.online && !machine.presenceUnknown,
    };
    const profiled = runsUnderProfile(runtime.id);
    if (machine.id === base.target && runtime.id === base.runtime) return { ...row, disabled: "当前运行时" };
    if (!machine.runsSubtasks || (profiled && !machine.runsSubtaskProfiles)) return { ...row, disabled: "该机器不支持改派" };
    if (!visibleMachineRuntimes(machine).some(({ id }) => id === runtime.id)) {
      return { ...row, disabled: runtimeBlock(runtime, machine.name) ?? "该机器现在不能使用这个运行时" };
    }
    if (profiled && from && !from.runsSubtaskProfiles) return { ...row, disabled: `${from.name} 的 Bosun 版本不支持派发 ${row.runtime} 子任务` };
    if (profiled && offer.mode === "read_only") return { ...row, disabled: `${row.runtime} 不能只读运行，这个子任务只允许读` };
    if (profiled && modeCeiling(machine, runtime.id) === "read_only") return { ...row, disabled: `${row.runtime} 不能只读运行，这台机器只允许它读` };
    // It would only stop there again.
    if (runtime.limits && tightestWindow(runtime)?.limited) return { ...row, disabled: "它的用量也已用完，重置后再改派" };
    if (!project) return { ...row, disabled: "该机器上没有这个项目" };
    const refusal = writer && policyRefusal(machine, writer, runtime.id, project.id);
    if (refusal) return { ...row, disabled: refusal };
    const to = { target: machine.id, project: project.id, runtime: runtime.id };
    const action = reassignAction(base, to, runtime.models?.find(model => model.default)?.id);
    return action ? { ...row, move: { to, action } } : { ...row, disabled: "该机器没有这个运行时的默认模型" };
  }));
}

/** The rows for several subtasks at once: a place is offered only when each of them can go there. */
export function sharedReassignRows(offers: readonly ReassignOffer[], machines: readonly Machine[], writer?: MachineId): ReassignRow[] {
  const [first = [], ...rest] = offers.map(offer => reassignRows(offer, machines, writer));
  return first.map(row => {
    const disabled = [row, ...rest.map(rows => rows.find(({ key }) => key === row.key))].find(other => !other?.move);
    const { move, ...shown } = row;
    return move && !disabled ? row : { ...shown, disabled: row.disabled ?? disabled?.disabled ?? "不能改派到这里" };
  });
}

// ── what goes along ──────────────────────────────────────────────────────────

/** Whether the excerpt leaves the machine that wrote it. It is then read to its end before it is sent. */
export const leavesMachine = (offers: readonly ReassignOffer[], row: ReassignRow): boolean => offers.some(offer => offer.action.target !== row.machineId);

/** Why the context cannot go along, or undefined when it can. */
export function carryBlocked(offers: readonly ReassignOffer[], row: ReassignRow, machines: readonly Machine[]): string | undefined {
  const supports = (id: string) => machines.find(machine => machine.id === id)?.supportsPauseActions === true;
  if (offers.some(offer => offer.noCarry)) return "该子会话处理过密钥，不能带上下文";
  if (offers.some(offer => offer.unsent)) return "这次尝试没有发出，没有可带的上下文";
  if (!supports(row.machineId) || offers.some(offer => !supports(offer.action.target))) return "该机器不支持带上下文";
  return offers.length > 1 && leavesMachine(offers, row) ? "批量改派只能在原机器上带上下文" : undefined;
}

export const carryStatements = (offers: readonly ReassignOffer[], row: ReassignRow): string[] => [
  `摘要会作为历史上下文放进新运行时（${row.runtime}）的提示词。它不授予任何权限，但模型会读到其中的内容。`,
  ...(leavesMachine(offers, row) ? [`摘要会加密发送给 ${row.machine}。`] : []),
];

export const excerptSize = ({ bytes, entries }: Pick<HandoffPreview, "bytes" | "entries">): string =>
  `${bytes < 1024 ? `${bytes} 字节` : `${(bytes / 1024).toFixed(1)} KB`} · ${entries} 段`;

/** What is confirmed. `carryStatements` stands next to the switch that turns the context on, so it is not said again here. */
export function reassignLines(offer: ReassignOffer, row: ReassignRow, carry: boolean, mayHaveRun: boolean): string[] {
  return [
    `新的尝试在 ${row.machine} 上，项目 ${row.project || "未命名项目"}，运行时 ${row.runtime}，模型 ${row.move!.action.model}，权限最多「${PERMISSION_MODE_META[offer.mode].label}」。`,
    `${ACCOUNT_NOTE}。`,
    `将用掉 1 次重试（已用 ${offer.used}/${offer.limit}）。`,
    ...(carry ? ["会带上子会话摘要和已改文件清单。"] : ["不带上下文。"]),
    ...(offer.unsent ? [] : [
      "原尝试会被停止。如果它在停止前已完成，新尝试仍会运行，这次重试不退还。",
      "原机器确认停止之前，新尝试不会开始。如果原机器再也无法回来，需要先把它从账号移除，再放弃原尝试。",
    ]),
    ...(mayHaveRun ? ["上一次尝试可能已经执行过。"] : []),
  ];
}

// ── the signed commands ──────────────────────────────────────────────────────

type Attempt = Pick<SubtaskItem, "id" | "parentThreadId" | "attemptId">;

const command = (task: Attempt, op: string, fields: object = {}): TaskClientCommand =>
  parseTaskClientCommand({ op, thread: task.parentThreadId, task: task.id, attempt: task.attemptId, origin: "user", ...fields });

export const previewCommand = (task: Attempt): TaskClientCommand => command(task, "task_handoff_preview");

export const giveUpCommand = (task: Attempt, target: string): TaskClientCommand => command(task, "task_cancel", { abandon: { target } });

export const reopenCommand = (task: Attempt, chain: string): TaskClientCommand => command(task, "task_reopen", { chain });

export function reassignCommand(task: Attempt, offer: ReassignOffer, { to, action }: NonNullable<ReassignRow["move"]>, preview?: HandoffPreview): TaskClientCommand {
  return command(task, "task_retry", {
    action: retryActionDigest(action), mode: offer.mode, to,
    ...(preview && { carry: { pauseId: preview.pauseId, boundary: preview.boundary, excerpt: preview.excerpt } }),
  });
}

type MovingSource = Pick<BosunDataSource, "moveSubtask">;

/** Whether a subtask that stopped after too many failed starts can start again from here. */
export const canReopenSubtask = (source: MovingSource, { attemptId, moves }: SubtaskItem): boolean =>
  Boolean(source.moveSubtask && attemptId && moves?.reopen);

export async function reopenSubtask(source: MovingSource, task: SubtaskItem): Promise<void> {
  try {
    await source.moveSubtask!(reopenCommand(task, task.moves!.reopen!));
  } catch (error) {
    if (error instanceof ProtocolError && error.code === "busy") throw new ProtocolError("busy", "上一次尝试还没有确认结束，确认后才能重新打开。");
    throw error;
  }
}

// ── what a card says ─────────────────────────────────────────────────────────

export const giveUpLines = (machine: string): string[] => [
  `${machine} 已从账号移除，但无法确认原尝试是否已经停止。`,
  "那台机器可能仍在运行原尝试，Bosun 无法停止它。",
  "它在那里做的任何事（改文件、推送代码、使用该机器登录账号的额度）都不会被收集，也不会被撤销。",
  "它之后产生的结果会被拒收。",
  "新的尝试可能与它重复或冲突。此操作无法撤销。",
];

/** Whether an attempt that was replaced or stopped is known to have ended. `writer` is the machine of the parent thread. */
function retirementText({ retirement, giveUp }: SubtaskMoves, writer: MachineId, nameOf: MachineNameOf): string | undefined {
  const name = (id: string) => nameOf(id) ?? "另一台机器";
  if (giveUp) {
    return retirement ? `${name(giveUp.target)} 已从账号移除，无法确认原尝试是否停止。放弃原尝试后，任务才能继续。`
      : `${name(giveUp.target)} 已从账号移除，无法确认这次尝试是否停止。`;
  }
  if (!retirement) return undefined;
  if (!retirement.target) {
    return "原尝试的记录已删除，无法确认它是否停止，这个任务不能再继续。需要继续这项工作，请让父会话新开一个子任务。删除父会话只有在它能通过正常删除检查时才可行（没有未结束、或在其他机器上的子任务）。";
  }
  if (retirement.proof !== "awaited") return undefined;
  return retirement.target === writer
    ? "原尝试在本机上还没有确认停止，任务可能一直停在这里，在此之前本机也可能无法回退到旧版本。移除本机解决不了：移除后本机的 Bosun 会停止服务。需要继续这项工作，请让父会话新开一个子任务。"
    : `原尝试仍在停止。请让 ${name(retirement.target)} 保持联网。如果这台机器再也无法回来，先把它从账号移除，再在这里放弃原尝试。`;
}

function abandonedText({ abandoned }: SubtaskMoves, task: SubtaskItem, nameOf: MachineNameOf): string | undefined {
  if (!abandoned) return undefined;
  const at = new Date(abandoned.at).toLocaleString("zh-CN", { hour12: false });
  const text = `已放弃原尝试（${nameOf(abandoned.target) ?? "另一台机器"}，${at}）。没有确认它已停止，它之后的结果会被拒收。`;
  return task.state === "done" && task.attemptId === abandoned.attempt ? `${text}它已经交回的结果保留。` : text;
}

/** `notice` is what the new thread itself recorded. Only that says that the context arrived. */
function deliveryText(task: SubtaskItem, carried: boolean, notice: string | undefined): string | undefined {
  if (notice) return notice;
  if (task.moves?.deliveryUnconfirmed) return "上下文是否送达无法确认；这次尝试可能已经执行过一部分。不会自动重发。";
  if (!carried) return undefined;
  return task.state === "not_started" || task.moves?.unsent ? "上下文未送入" : "上下文：待确认";
}

export function moveNotes(task: SubtaskItem, input: { writer: MachineId; nameOf: MachineNameOf; carried: boolean; notice: string | undefined }) {
  const moves = task.moves ?? {};
  return {
    warning: moves.dispatchUnknown ? "续跑是否送达未知，请先继续或停止这个子任务" : undefined,
    lines: [
      retirementText(moves, input.writer, input.nameOf),
      abandonedText(moves, task, input.nameOf),
      deliveryText(task, input.carried, input.notice),
    ].filter(line => line !== undefined),
  };
}

const ENDED: ReadonlySet<SubtaskItem["state"]> = new Set(["done", "failed", "cancelled", "declined", "not_started", "queued"]);

/** What removing this machine leaves to do, when it holds an attempt that has not ended for sure. */
export function removalNote(subtasks: readonly SubtaskItem[], machineId: MachineId): string | undefined {
  const holds = subtasks.filter(task => (task.machineId === machineId && !ENDED.has(task.state)) || task.moves?.retirement?.target === machineId);
  if (!holds.length) return undefined;
  const names = holds.slice(0, 3).map(task => `“${task.title}”`).join("、");
  return `移除后，${names}${holds.length > 3 ? ` 等 ${holds.length} 个任务` : ""}需要在任务卡上放弃原尝试，才能继续。`;
}
