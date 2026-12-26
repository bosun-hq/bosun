import { commandDigest, parseAnyRetryAction, parseTaskRetry, retryActionDigest } from "@bosun/protocol";
import type { BosunDataSource, PermissionMode, SubtaskItem } from "../types.ts";

/** What a `task_retry` signs: the digest of the exact action that the parent's machine put on the card. */
export interface RetryOffer {
  action: string;
  mode: PermissionMode;
  used: number;
  limit: number;
  model: string;
  /** The earlier attempt named no model: this is its machine's own choice now. */
  modelIsDefault: boolean;
  /** The object a new worktree starts from. Without it the attempt works in the project's folder. */
  base: string | null;
  returns: boolean;
  /** It runs under the approval-only profile of its agent. */
  profiled: boolean;
  /** The project on its machine. */
  project: string;
  /** The task's text, when the card holds exactly the text that the retry sends again. */
  text?: string;
  /** Why the earlier attempt ended, as a code. */
  reason?: string;
}

/** The offer of a card to run an ended subtask again. Without a readable one its machine would refuse. */
export function readRetryOffer(card: { retry?: unknown; contextSent?: unknown; reason?: unknown } | undefined | null): RetryOffer | undefined {
  const value = card?.retry;
  if (!value || typeof value !== "object") return undefined;
  const { action, ...rest } = value as Record<string, unknown>;
  try {
    const parsed = parseAnyRetryAction(action);
    // `parseTaskRetry` knows only the first version of the action.
    const { used, limit, mode } = parseTaskRetry({ ...rest, action: parsed.v === 2 ? firstVersion(parsed) : parsed });
    const text = (card?.contextSent as { text?: unknown } | undefined)?.text;
    return {
      action: retryActionDigest(parsed), mode, used, limit,
      model: parsed.model, modelIsDefault: parsed.modelSource === "default", base: parsed.base, returns: parsed.returns !== null, profiled: parsed.v === 2,
      project: parsed.project,
      ...(typeof text === "string" && commandDigest(text) === parsed.text ? { text } : {}),
      ...(typeof card?.reason === "string" ? { reason: card.reason } : {}),
    };
  } catch {
    return undefined;
  }
}

function firstVersion({ profile: _, ...action }: Extract<ReturnType<typeof parseAnyRetryAction>, { v: 2 }>) {
  return { ...action, v: 1, orchestrationVersion: 1 };
}

export interface RetryConfirmation {
  /** One fact per line. */
  lines: string[];
  /** What the approval-only profile means, where it runs under one. */
  statement?: string[];
  /** What the user may want to check first. */
  warnings: string[];
  /** The whole ID of the object that a new worktree starts from. */
  base?: string;
}

/** What a user reads before the agent of an approval-only profile may run. */
const profileStatement = (machine: string): string[] => [
  "DSH 自行决定哪些操作要先问你。它发来的每个请求，Bosun 都显示为一张一次性的审批卡片，只对那一次操作有效；Bosun 从不替你作答。",
  "DSH 不经询问就执行的操作，Bosun 不做核实；DSH 会不经询问执行哪些操作，也还没有测量过。",
  `你批准的命令以 ${machine} 上运行 Bosun 的系统用户的权限执行。`,
  `只要 ${machine} 上有适用的 Bosun 权限规则，DSH 就不会运行：这些规则无法用在 DSH 上。`,
];

/** What running an ended subtask again means, read before it is confirmed. `modeLabel` names the most its attempt may do. */
export function retryConfirmation(
  source: Pick<BosunDataSource, "machines" | "subtasks" | "thread">,
  task: SubtaskItem,
  modeLabel: string,
): RetryConfirmation {
  const offer = task.retryOffer;
  const again = `在 ${task.machine} 上用 ${task.runtime} 重新运行这个任务，作为一次新的尝试。`;
  const thread = "重试在新的子线程里进行，不会接续上一次尝试的子线程：那里的对话和进度不会带过来，也不带附件、引用或其他任务的结果。";
  const twin = source.subtasks().find(
    other => other.id !== task.id && other.parentThreadId === task.parentThreadId && other.state === "done"
      && other.updatedAt > task.updatedAt && other.title.trim() === task.title.trim(),
  );
  const runs = source.thread(task.parentThreadId)?.runUsage;
  const turns = runs?.filter(run => run.ts > task.updatedAt).length;
  const warnings = [
    ...(offer?.reason === "delivery_unconfirmed" ? ["上一次尝试可能已经执行过。"] : []),
    ...(offer?.base && (offer.reason === "invalid_base" || offer.reason === "not_a_repo") ? ["上一次尝试在那台机器上无法使用这个 ID 或项目。"] : []),
    ...(turns === undefined ? [] : [turns > 0 ? `上一次尝试结束后，父线程已经运行了 ${turns} 个回合。` : "上一次尝试结束后，父线程还没有运行新的回合。"]),
    ...(twin ? [`之后有一个标题相同的子任务已经完成（“${twin.title}”），这次重试可能是重复的。`] : []),
  ];
  if (!offer) return { lines: [again, thread], warnings };
  const project = source.machines().find(m => m.id === task.machineId)?.projects.find(p => p.id === offer.project)?.name;
  const lines = [
    again,
    ...(offer.profiled ? ["这次重试使用 DSH 执行配置，权限固定为「需确认」。确认就是你对这一次新尝试的同意，父线程里不会再出现审批卡片。"] : []),
    ...(project ? [`项目：${project}。这次批准的是 ${task.machine} 上以这个项目登记的目录，Bosun 不核对它是否还是上一次的同一个目录或检出。`] : []),
    offer.modelIsDefault && offer.model === "default"
      ? `模型：${task.machine} 上 ${task.runtime} 的默认模型。`
    : offer.modelIsDefault
      ? `模型：${offer.model}，是 ${task.machine} 上 ${task.runtime} 当前的默认模型。上一次尝试没有指定模型，这次会明确指定它，可能与上一次实际使用的模型不同。`
      : `模型：${offer.model}，与上一次尝试指定的相同。`,
    ...(offer.base === null
      ? ["工作区：直接在这个项目的目录里工作（共享工作区）。上一次尝试在目录里留下的文件改动不会被撤销。"]
      : [
          `工作区：新的工作树，从 ID 为 ${offer.base.slice(0, 12)} 的提交开始。启动前会检查它是干净的，并且正好位于这个提交。`,
          "那台机器的仓库里没有这个提交，或检查没有通过时，这次尝试不会启动，但这次重试的次数仍会计入。",
          "上一次尝试的工作树（如果有）保持原样，这次重试不会改动或删除它。",
        ]),
    offer.profiled
      ? "这个线程当前的模式或目标机器的策略更严时，这次重试不会运行。"
      : `权限：最多「${modeLabel}」。这个线程当前的模式或目标机器的策略可能让它更严格，不会更宽。`,
    ...(offer.returns ? ["需要返回与上一次相同格式的结构化结果。"] : []),
    thread,
    `这是第 ${offer.used + 1} 次重试，每个任务最多 ${offer.limit} 次（已用 ${offer.used}/${offer.limit}）。机器接受重试时就计数，之后即使目标机器拒绝、新的尝试失败或被取消，也不会退回。`,
    "结果会在父线程可以接收时交给智能体，最多交一次；智能体也可以自己查询任务状态。",
  ];
  return {
    lines,
    warnings,
    ...(offer.profiled ? { statement: profileStatement(task.machine) } : {}),
    ...(offer.base ? { base: offer.base } : {}),
  };
}

/** The start of a long text, for a window that shows the rest when asked. */
export function textStart(text: string, chars = 600, lines = 12): { start: string; cut: boolean } {
  const kept = text.split("\n").slice(0, lines).join("\n");
  const points = [...kept];
  const start = points.length > chars ? `${points.slice(0, chars).join("")}…` : kept;
  return { start, cut: start !== text };
}

export const retryCount = ({ retryOffer }: SubtaskItem) => (retryOffer ? `已重试 ${retryOffer.used}/${retryOffer.limit}` : undefined);

/** Whether an ended subtask can be run again from here. */
export const canRetrySubtask = (source: Pick<BosunDataSource, "retrySubtask">, { state, canRetry }: SubtaskItem): boolean =>
  Boolean(source.retrySubtask) && (state === "failed" || state === "not_started" || state === "cancelled") && canRetry !== false;
