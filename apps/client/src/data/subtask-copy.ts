// The words of a subtask card that come from the record's own fields: why a task ended or waits (its `reason` code), and what
// the queue says (§8.8). Pure, no UI imports. A code this build has no words for (of any shape) is hidden, never printed: a machine token is
// not copy, and a record from a newer writer must not put one on a card.
import type { SubtaskQueue, SubtaskState, SubtaskSummary } from "./types";

const REASONS: Readonly<Record<string, string>> = {
  target_revoked: "目标机器已移除",
  start_breaker_open: "连续 3 次启动失败，已停止自动重试",
  queue_full: "排队的子任务太多，腾出位置后会自动继续",
  runtime_missing: "目标机器没有安装这个运行时",
  runtime_logged_out: "目标机器上的运行时未登录",
  runtime_unavailable: "目标机器上的运行时现在不可用",
  worktree_missing: "子任务的工作树已不存在",
  runtime_not_allowed: "目标机器不允许这个运行时",
  native_start_refused: "运行时拒绝启动这个任务",
  project_not_allowed: "目标机器不允许在这个项目里运行",
  policy_rejected: "目标机器的策略拒绝了这个任务",
  policy_changed: "目标机器的策略已变化，任务没有启动",
  invalid_schema: "结果格式要求无效，任务没有启动",
  too_large: "任务内容太大，没有发送",
  expired: "任务已过期，没有启动",
  usage_limit: "运行时用量已达上限",
  superseded: "已被新的尝试取代",
  denied: "被拒绝",
  cancelled: "已取消",
};

/** The sentence for a record's `reason` code, or undefined for a code without words (it is not shown). */
export function subtaskReasonText(reason: unknown): string | undefined {
  return typeof reason === "string" && Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined;
}

/** Why a subtask that runs in its own worktree did not start (§8.8), where the general words would not say. */
const WORKTREE_REASONS: Readonly<Record<string, string>> = {
  conflict: "子任务的工作树和起点不一致，所以没有启动。",
  unavailable: "无法确认子任务工作树的状态（例如索引里有被标记为隐藏的文件，或检查没能完成），所以没有启动。",
  invalid_base: "目标机器的仓库里找不到这个起点，所以没有启动。",
  not_a_repo: "目标机器上这个项目不是 Git 仓库，无法创建工作树，所以没有启动。",
  unsupported_target: "目标机器没有接受这次启动（可能是它的版本不支持）。",
  invalid_schema: "目标机器没有接受这次启动要求（结果格式无效，或它的版本不支持）。",
};

/** The words for a worktree subtask that was not started, or undefined for a code the general words cover. */
export function worktreeReasonText(reason: unknown): string | undefined {
  return typeof reason === "string" && Object.hasOwn(WORKTREE_REASONS, reason) ? WORKTREE_REASONS[reason] : undefined;
}

/** What the queue says about a waiting subtask: its place and the limit that holds it. */
export function queuedText(queue: SubtaskQueue | undefined): string {
  return queue ? `排在第 ${queue.position} 位，同时最多运行 ${queue.limit} 个子任务。` : "在排队，有空位后自动开始。";
}

/** A state's words with what it waits for, when the record says: a blocked attempt waits for its predecessors, or for the attempt
 * it replaces to end. The subtask card's badge and the 任务 view's card both say it this way. */
export function subtaskStateText(item: Pick<SubtaskSummary, "state" | "blockedBy" | "supersedes" | "awaitingApproval">): string {
  if (item.state === "blocked" && item.awaitingApproval) return "等你批准执行配置";
  if (item.state === "blocked" && item.blockedBy?.length) return `等待 ${item.blockedBy.length} 个前置任务`;
  if (item.state === "blocked" && item.supersedes) return "等待上次尝试结束";
  return Object.hasOwn(SUBTASK_STATE_LABEL, item.state) ? SUBTASK_STATE_LABEL[item.state] : SUBTASK_STATE_LABEL.unknown;
}

/** The words for each subtask state, as the task card's badge says them (Desktop-Subtask-States). Every surface that names a
 * subtask's state (the card in the thread, the 任务 view) reads this one table, so the same state never reads two ways. */
export const SUBTASK_STATE_LABEL: Readonly<Record<SubtaskState, string>> = {
  accepted: "已送达",
  sending: "发送中",
  not_delivered: "未送达",
  waiting_permission: "等你允许",
  blocked: "等待前置任务",
  queued: "排队中",
  blocked_failed: "前置任务失败",
  pending_policy: "等你允许",
  not_started: "未启动",
  running: "运行中",
  waiting_approval: "等你批准",
  waiting_input: "等你回复",
  stalled: "失联",
  cancelling: "正在取消",
  done: "完成",
  failed: "失败",
  declined: "已拒绝",
  cancelled: "已取消",
  paused: "已暂停",
  unknown: "状态未知",
};
