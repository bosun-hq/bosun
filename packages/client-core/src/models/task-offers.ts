import { parseAnyRetryAction, parseTaskRetry, retryActionDigest } from "@bosun/protocol";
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
}

/** The card's offer to run an ended subtask again. Without a readable one its machine would refuse. */
export function readRetryOffer(value: unknown): RetryOffer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { action, ...rest } = value as Record<string, unknown>;
  try {
    const parsed = parseAnyRetryAction(action);
    // `parseTaskRetry` knows only the first version of the action.
    const { used, limit, mode } = parseTaskRetry({ ...rest, action: parsed.v === 2 ? firstVersion(parsed) : parsed });
    return {
      action: retryActionDigest(parsed), mode, used, limit,
      model: parsed.model, modelIsDefault: parsed.modelSource === "default", base: parsed.base, returns: parsed.returns !== null, profiled: parsed.v === 2,
    };
  } catch {
    return undefined;
  }
}

function firstVersion({ profile: _, ...action }: Extract<ReturnType<typeof parseAnyRetryAction>, { v: 2 }>) {
  return { ...action, v: 1, orchestrationVersion: 1 };
}

/** What running an ended subtask again means, read before it is confirmed. `modeLabel` names the most its attempt may do. */
export function retryLines(task: SubtaskItem, modeLabel: string): string[] {
  const offer = task.retryOffer;
  const again = `在 ${task.machine} 上用 ${task.runtime} 重新运行这个任务，作为一次新的尝试。任务内容与上一次完全相同。`;
  const thread = "重试在新的子线程里进行，不会接续上一次尝试的子线程：那里的对话和进度不会带过来，也不带附件、引用或其他任务的结果。";
  if (!offer) return [again, thread];
  return [
    again,
    offer.modelIsDefault
      ? `模型：${offer.model}，是 ${task.machine} 上 ${task.runtime} 当前的默认模型，可能与上一次实际使用的模型不同。`
      : `模型：${offer.model}，与上一次尝试指定的相同。`,
    offer.base === null
      ? "工作区：直接在这个项目的目录里工作。上一次尝试在目录里留下的文件改动不会被撤销。"
      : `工作区：新的工作树，从 ${offer.base.slice(0, 12)} 开始。那台机器上没有这个提交时不会启动，但这次重试仍会计入次数。`,
    offer.profiled
      ? "权限：「需确认」。确认就是同意这一次新尝试，父线程里不会再出现审批卡片。"
      : `权限：最多「${modeLabel}」。这个线程当前的模式或目标机器的设置可能让它更严格，不会更宽。`,
    ...(offer.returns ? ["需要返回与上一次相同格式的结构化结果。"] : []),
    thread,
    `这是第 ${offer.used + 1} 次重试，每个任务最多 ${offer.limit} 次。机器接受重试时就计数，之后失败或被取消也不会退回。`,
  ];
}

export const retryCount = ({ retryOffer }: SubtaskItem) => (retryOffer ? `已重试 ${retryOffer.used}/${retryOffer.limit}` : undefined);

/** Whether an ended subtask can be run again from here. */
export const canRetrySubtask = (source: Pick<BosunDataSource, "retrySubtask">, { state, canRetry }: SubtaskItem): boolean =>
  Boolean(source.retrySubtask) && (state === "failed" || state === "not_started" || state === "cancelled") && canRetry !== false;
