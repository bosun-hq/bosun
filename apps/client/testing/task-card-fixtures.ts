import type { RecordBody } from "@bosun/protocol";
import type { IncomingTask, IncomingTaskEntry } from "../src/data/incoming-tasks";

export const taskRecord = (state: string, overrides: Record<string, unknown> = {}): RecordBody => ({
  item: "itm_dependent", kind: "task", run: "run_parent", ts: 1, status: "waiting",
  data: {
    task: "tsk_dependent", attempt: "tsk_dependent.a1",
    target: { machine: "dev-vm", project: "pay-core", runtime: "codex" },
    title: "Verify the callback", state, ...overrides,
  },
});

export const incoming = (overrides: Partial<IncomingTask> = {}): IncomingTaskEntry => ({
  request: {
    target: "dev-vm", source: "mac-mini", thread: "thr_incoming",
    task: "tsk_incoming", attempt: "tsk_incoming.a1", spawnDigest: "A".repeat(43),
    request: "req_1", policyRevision: 4, expiresAt: Date.now() + 60_000,
    project: "pay-core", runtime: "codex", mode: "approval_required",
    textPreview: "Check the callback test", ...overrides,
  },
  state: "pending",
  availability: "ready",
  canRemember: true,
});

/**
 * The card states of Desktop-Subtask-States as parent task records, plus the two a client must not draw as running (`queued`,
 * and a state from a newer writer). `buttons` is how many controls a card carries on the fake source: only a signed or local
 * action gets one. The fake source has no stop, cancel or reopen port, so those pills are never drawn here (SubtaskActions.test.tsx
 * covers them with the ports), never 重试 (it needs the writer's offer and a retry port: SubtaskRetry.test.tsx), and never a
 * reassign or login-steps button (a client has no command for them).
 */
export const subtaskBoardStates = [
  { id: "sending", wire: "requested", badge: "发送中", buttons: 0 },
  { id: "not_delivered", wire: "not_delivered", badge: "未送达", buttons: 0 },
  { id: "not_started", wire: "not_started", badge: "未启动", buttons: 0 },
  { id: "running", wire: "running", badge: "运行中", buttons: 0 },
  { id: "waiting_input", wire: "waiting_input", badge: "等你回复", buttons: 1 },
  { id: "stalled", wire: "stalled", badge: "失联", buttons: 0 },
  { id: "cancelling", wire: "cancelling", badge: "正在取消", buttons: 0 },
  { id: "done", wire: "done", badge: "完成", buttons: 1 },
  { id: "failed", wire: "failed", badge: "失败", buttons: 0 },
  { id: "declined", wire: "declined", badge: "已拒绝", buttons: 0 },
  { id: "cancelled", wire: "cancelled", badge: "已取消", buttons: 0 },
  { id: "queued", wire: "queued", badge: "排队中", buttons: 0 },
  { id: "unknown", wire: "warming_up", badge: "状态未知", buttons: 0 },
] as const;
