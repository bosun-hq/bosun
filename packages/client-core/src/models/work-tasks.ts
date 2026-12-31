import {
  formatWakeTimeInTimezone,
  type ChildDecisionRecord,
  type DeliveryWatchRecord,
  type PlanLifecycleRecord,
  type WakeJobRecord,
} from "../automation.ts";
import type {
  AttentionItem,
  BosunDataSource,
  Machine,
  MachineId,
  RuntimeLabel,
  SubtaskItem,
  ThreadId,
  ThreadSummary,
  WaitingKind,
} from "../types.ts";
import { incomingTaskTitle, type IncomingTask } from "./incoming-tasks.ts";
import { currentMachines } from "./machine-roster.ts";
import { buildProjectIndex, type LogicalProject } from "./project-index.ts";
import { pullRequestsByOwner, type WorkTaskPullRequest } from "./pull-requests.ts";
import { STAGE_ASK_LABEL, stageAsks } from "./stages.ts";
import { isNotStarted } from "./task-marks.ts";
import { openTickets, type ProjectTicket } from "./thread-brief.ts";

/**
 * The states a user sees. Everything more specific is a note beside the state. `ended` is a task that is over
 * without a result: declined, cancelled, not started or failed.
 */
export type WorkTaskStatus = "needs_you" | "review" | "running" | "todo" | "ended" | "done";

export const WORK_TASK_STATUS_ORDER: readonly WorkTaskStatus[] = ["needs_you", "review", "running", "todo", "ended", "done"];

export const WORK_TASK_STATUS_LABEL: Readonly<Record<WorkTaskStatus, string>> = {
  /** More than what waits for an answer: a task that failed is here too. */
  needs_you: "需要处理",
  review: "待验收",
  running: "进行中",
  todo: "待做",
  ended: "没有完成",
  done: "已完成",
};

/** Where one tap takes the user to answer a request. */
export type WorkTaskTarget =
  | { type: "thread"; threadId: ThreadId; itemId?: string }
  | { type: "plans" | "schedules"; threadId: ThreadId };

export interface WorkTaskRequest {
  id: string;
  label: string;
  title: string;
  target: WorkTaskTarget;
}

/** One piece of work: a session the user started, or a dispatched subtask with all of its attempts. */
export interface WorkTask {
  id: string;
  /** A short name to refer to the task by. It is the same on every device and never changes. */
  code: string;
  project: LogicalProject;
  title: string;
  status: WorkTaskStatus;
  /** Why the task is in this state, when the state alone does not say it. */
  note?: string;
  /** What only the user can answer. Each request belongs to exactly one task. */
  requests: WorkTaskRequest[];
  pullRequests: WorkTaskPullRequest[];
  /** One line on what is happening now. */
  latest?: string;
  threadId: ThreadId;
  parentTitle?: string;
  machineId?: MachineId;
  machineName: string;
  runtime: RuntimeLabel;
  updatedAt: number;
  /** Set when the task was dispatched by another session. */
  subtask?: SubtaskItem;
  /** The threads of its earlier attempts, oldest first. They ask for nothing any more. */
  earlierAttempts?: { threadId: ThreadId; attempt?: number }[];
  /** Set while a task from another machine waits to be accepted. It has no session yet. */
  incoming?: IncomingTask;
  /** The person's own group for it. */
  group?: string;
  /** Nothing was asked of an agent yet, so the machine and runtime are only where it would run. */
  notStarted?: true;
  /** Set for work that was only written down. `threadId` is the main chat that keeps it. */
  ticket?: ProjectTicket;
}

export interface WorkTaskInput {
  threads: readonly ThreadSummary[];
  subtasks: readonly SubtaskItem[];
  machines: readonly Machine[];
  /** The current machine of each old enrollment, from `currentMachines`. */
  replaced?: ReadonlyMap<MachineId, MachineId>;
  attentionItems: readonly AttentionItem[];
  incomingTasks?: readonly IncomingTask[];
  plans?: readonly PlanLifecycleRecord[];
  childDecisions?: readonly ChildDecisionRecord[];
  deliveryWatches?: readonly DeliveryWatchRecord[];
  wakeJobs?: readonly WakeJobRecord[];
  /** Pull requests each session opened, from `pullRequestsOpenedIn`. */
  openedPullRequests?: ReadonlyMap<ThreadId, readonly WorkTaskPullRequest[]>;
}

const REQUEST_LABEL: Readonly<Record<WaitingKind, string>> = {
  approval: "待审批",
  question: "待回答",
  plan: "待确认计划",
  secret: "待填密钥",
};

const WATCH_LABEL: Readonly<Record<DeliveryWatchRecord["kind"], string>> = {
  ci: "CI",
  pr: "PR",
  deployment: "部署",
};

/** The state of a dispatched subtask on its own, without looking inside its session. */
export function subtaskWorkStatus(state: SubtaskItem["state"]): WorkTaskStatus {
  switch (state) {
    case "waiting_approval":
    case "waiting_input":
    case "failed":
    case "not_started":
      return "needs_you";
    case "queued":
    case "running":
    case "paused":
      return "running";
    // The result goes back to the parent session, which is where the user reviews it.
    case "done":
      return "done";
    case "declined":
    case "cancelled":
      return "ended";
  }
}

const SUBTASK_NOTE: Readonly<Partial<Record<SubtaskItem["state"], string>>> = {
  waiting_approval: "等待批准",
  waiting_input: "等待回复",
  failed: "失败",
  declined: "已拒绝",
  not_started: "没有启动",
  queued: "排队中",
  paused: "已暂停",
  cancelled: "已取消",
};

/** A check for a subtask the client does not know belongs to the parent session. */
function withoutSubtask({ subtaskId: _, ...watch }: DeliveryWatchRecord): DeliveryWatchRecord {
  return watch;
}

/**
 * The first characters of the ID, which are random. A count would need one place that hands out the numbers, and
 * several machines create Threads while the others are offline.
 */
export function taskCode(id: string): string {
  return id.replace(/^[a-z]+_/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 5).toUpperCase();
}

/** A Thread keeps the code of the ticket it was started from, and of the machine it was first on. */
function threadCode(thread: ThreadSummary): string {
  const chain = [...(thread.earlier ?? []), thread];
  return taskCode(chain.find(t => t.ticketId)?.ticketId ?? chain[0]!.id);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Reads everything `buildWorkTasks` needs from a data source. Sources without automation leave those parts out. */
export function workTaskInput(source: BosunDataSource): WorkTaskInput {
  const incomingTasks = source.incomingTasks?.();
  const plans = source.planLifecycles?.();
  const childDecisions = source.childDecisions?.();
  const deliveryWatches = source.deliveryWatches?.();
  const wakeJobs = source.wakeJobs?.();
  const replaced = currentMachines(source);
  return {
    threads: source.threads(),
    subtasks: source.subtasks(),
    machines: source.machines(),
    ...(replaced.size > 0 ? { replaced } : {}),
    attentionItems: source.attentionItems(),
    ...(incomingTasks?.length ? { incomingTasks } : {}),
    ...(plans ? { plans } : {}),
    ...(childDecisions ? { childDecisions } : {}),
    ...(deliveryWatches ? { deliveryWatches } : {}),
    ...(wakeJobs ? { wakeJobs } : {}),
  };
}

/** Turns sessions and dispatched subtasks into one list of tasks, most recently updated first in each state. */
export function buildWorkTasks(input: WorkTaskInput): WorkTask[] {
  const projects = buildProjectIndex(input.machines, input.replaced);
  // Subtasks of a thread that moved belong to the one that carries on.
  const threadById = new Map(input.threads.flatMap(t => [t, ...(t.earlier ?? [])].map(e => [e.id, t] as const)));
  const subtaskByChild = new Map(input.subtasks.flatMap(s => (s.childThreadId ? [[s.childThreadId, s] as const] : [])));

  // Each attempt of a subtask has a thread of its own, and only the last one is still work.
  const earlierAttempts = new Map<string, ThreadSummary[]>();
  const known = new Map(input.subtasks.map(s => [s.id, s]));
  for (const thread of input.threads) {
    const task = thread.taskId ? known.get(thread.taskId) : undefined;
    if (task && ![...(thread.earlier ?? []), thread].some(({ id }) => id === task.childThreadId)) push(earlierAttempts, task.id, thread);
  }

  const attentionByThread = new Map<ThreadId, WorkTaskRequest[]>();
  const subtaskIds = new Set(input.subtasks.map(s => s.id));
  for (const item of input.attentionItems) {
    // A waiting subtask has its own row, which also holds the way to answer it.
    // So does a task another machine sent.
    if (subtaskIds.has(item.itemId) || item.kind === "task_request" || item.kind === "stage") continue;
    push(attentionByThread, item.threadId, {
      id: item.id,
      label: REQUEST_LABEL[item.kind],
      title: item.title,
      target: { type: "thread", threadId: item.threadId, itemId: item.itemId },
    });
  }

  const decisionsBySubtask = new Map<string, WorkTaskRequest[]>();
  const recordsByThread = new Map<ThreadId, WorkTaskRequest[]>();
  for (const decision of input.childDecisions ?? []) {
    if (decision.state !== "pending_user") continue;
    const request: WorkTaskRequest = { id: decision.id, label: "待决定", title: decision.question, target: { type: "plans", threadId: decision.parentThreadId } };
    if (subtaskIds.has(decision.subtaskId)) push(decisionsBySubtask, decision.subtaskId, request);
    else push(recordsByThread, decision.parentThreadId, request);
  }
  for (const plan of input.plans ?? []) {
    if (plan.status !== "waiting_user" && plan.status !== "revision_requested") continue;
    push(recordsByThread, plan.threadId, { id: plan.id, label: "待确认计划", title: plan.title, target: { type: "plans", threadId: plan.threadId } });
  }

  const waitsByThread = new Map<ThreadId, string[]>();
  const failuresByThread = new Map<ThreadId, { at: number; request: WorkTaskRequest }[]>();
  // Only the newest run of a check counts: an older failure was replaced by it.
  const newestWatch = new Map<string, DeliveryWatchRecord>();
  for (const watch of input.deliveryWatches ?? []) {
    const key = JSON.stringify([
      watch.threadId,
      watch.subtaskId,
      watch.kind,
      watch.repo,
      watch.prNumber,
      watch.workflow,
      watch.environment,
    ]);
    const seen = newestWatch.get(key);
    if (!seen || watch.updatedAtMs > seen.updatedAtMs) newestWatch.set(key, watch);
  }
  const pullRequests = pullRequestsByOwner({
    ...(input.openedPullRequests ? { opened: input.openedPullRequests } : {}),
    plans: input.plans ?? [],
    watches: [...newestWatch.values()].map(w => (w.subtaskId && !subtaskIds.has(w.subtaskId) ? withoutSubtask(w) : w)),
  });
  const chainIds = (thread: ThreadSummary) => [...(thread.earlier ?? []).map(t => t.id), thread.id];
  const pullRequestsOf = (thread: ThreadSummary) => [
    ...new Map(chainIds(thread).flatMap(id => pullRequests.get(id) ?? []).map(pr => [pr.url, pr])).values(),
  ];
  for (const watch of newestWatch.values()) {
    const label = WATCH_LABEL[watch.kind];
    if (watch.state === "watching" || watch.state === "rate_limited") push(waitsByThread, watch.threadId, `等 ${label}`);
    else if (watch.state === "failed" || watch.state === "timed_out") {
      push(failuresByThread, watch.threadId, {
        at: watch.updatedAtMs,
        request: {
          id: watch.id,
          label: watch.state === "failed" ? `${label} 失败` : `${label} 超时`,
          title: watch.failureReason ?? watch.workflow,
          target: { type: "plans", threadId: watch.threadId },
        },
      });
    }
  }
  const timerByThread = new Map<ThreadId, string>();
  for (const job of input.wakeJobs ?? []) {
    if (job.state === "exhausted") {
      push(failuresByThread, job.threadId, {
        at: job.updatedAtMs,
        request: { id: job.id, label: "定时任务失败", title: job.title, target: { type: "schedules", threadId: job.threadId } },
      });
    } else if (job.state === "waiting_online") {
      timerByThread.set(job.threadId, "定时任务等机器上线");
    } else if (job.state === "scheduled" && job.nextRunAtMs !== undefined && !timerByThread.has(job.threadId)) {
      timerByThread.set(job.threadId, `定时 ${formatWakeTimeInTimezone(job.nextRunAtMs, job.timezone)}`);
    }
  }

  const tasks: WorkTask[] = [];

  for (const incoming of input.incomingTasks ?? []) {
    if (incoming.state !== "pending") continue;
    tasks.push({
      id: incoming.id,
      code: taskCode(incoming.id),
      project: projects.resolve(incoming.location),
      title: incomingTaskTitle(incoming),
      status: "needs_you",
      requests: [],
      pullRequests: [],
      threadId: incoming.threadId,
      machineId: incoming.targetId,
      machineName: incoming.targetName,
      runtime: incoming.location.runtime,
      updatedAt: incoming.ts,
      incoming,
    });
  }

  const markOf = (ticketId: string | undefined) =>
    ticketId ? input.threads.find(t => t.ticketMarks?.[ticketId])?.ticketMarks?.[ticketId] : undefined;
  const groupOf = (thread: ThreadSummary) =>
    thread.group ?? markOf([...(thread.earlier ?? []), thread].find(t => t.ticketId)?.ticketId)?.group ?? undefined;
  const openSubtasksByParent = new Map<ThreadId, number>();
  for (const subtask of input.subtasks) {
    const parent = threadById.get(subtask.parentThreadId);
    const child = subtask.childThreadId ? threadById.get(subtask.childThreadId) : undefined;
    const location = child?.location ?? parent?.location;
    // Like any failure, a failed subtask stops asking for the user once its parent session has moved on after it.
    const failed = subtask.state === "failed" || subtask.state === "not_started";
    const settled = failed && parent !== undefined && parent.updatedAt > subtask.updatedAt;
    const said = child?.workStatus;
    const asks = stageAsks(subtask);
    const itself = asks ? "needs_you" : subtaskWorkStatus(subtask.state);
    const over = itself === "done" || itself === "ended";
    const own: WorkTaskStatus = said?.value === "done" && (failed || itself === "ended")
      ? "done"
      : settled ? "ended" : over && said && said.value !== "done" ? "review" : itself;
    const inChild = child ? attentionByThread.get(child.id) ?? [] : [];
    const waiting = subtask.state === "waiting_approval" || subtask.state === "waiting_input";
    // An escalated decision repeats what a waiting subtask already asks.
    const requests = waiting || inChild.length > 0 ? inChild : decisionsBySubtask.get(subtask.id) ?? [];
    const status: WorkTaskStatus = parent?.archived ? (own === "ended" || (failed && own !== "done") ? "ended" : "done") : requests.length > 0 ? "needs_you" : own;
    if (status === "needs_you" || status === "running") {
      const owner = parent?.id ?? subtask.parentThreadId;
      openSubtasksByParent.set(owner, (openSubtasksByParent.get(owner) ?? 0) + 1);
    }
    const note = asks ? STAGE_ASK_LABEL[asks] : SUBTASK_NOTE[subtask.state];
    const group = (child && groupOf(child)) ?? (parent && groupOf(parent));
    const latest = (failed ? subtask.errorDetail : undefined) ?? subtask.currentAction ?? subtask.summary;
    const attempts = (earlierAttempts.get(subtask.id) ?? [])
      .sort((a, b) => (a.taskAttempt ?? 0) - (b.taskAttempt ?? 0) || (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt));
    const ownPullRequests = new Map(
      [...attempts.flatMap(pullRequestsOf), ...(child ? pullRequestsOf(child) : []), ...(pullRequests.get(subtask.id) ?? [])].map(pr => [pr.url, pr]),
    );
    tasks.push({
      id: subtask.id,
      code: child ? threadCode(child) : taskCode(subtask.childThreadId ?? subtask.id),
      project: location
        ? projects.resolve(location)
        : { key: "project:", name: "无项目", scratch: false, members: [] },
      title: subtask.title,
      status,
      ...(note ? { note } : {}),
      ...(group ? { group } : {}),
      requests: status === "done" || status === "ended" ? [] : requests,
      pullRequests: [...ownPullRequests.values()],
      ...(latest ? { latest } : {}),
      threadId: child?.id ?? subtask.childThreadId ?? parent?.id ?? subtask.parentThreadId,
      parentTitle: parent?.title ?? subtask.parentThreadTitle,
      ...(subtask.machineId ? { machineId: subtask.machineId } : {}),
      machineName: subtask.machine,
      runtime: subtask.runtime,
      updatedAt: subtask.updatedAt,
      subtask,
      ...(attempts.length > 0
        ? { earlierAttempts: attempts.map(t => ({ threadId: t.id, ...(t.taskAttempt ? { attempt: t.taskAttempt } : {}) })) } : {}),
    });
  }

  for (const chat of input.threads) {
    if (chat.role !== "project" || chat.archived) continue;
    for (const ticket of openTickets(chat, input.threads)) {
      const mark = markOf(ticket.id);
      tasks.push({
        id: ticket.id,
        code: taskCode(ticket.id),
        project: projects.resolve(chat.location),
        title: ticket.title,
        status: mark?.done ? "done" : "todo",
        ...(mark?.group ? { group: mark.group } : {}),
        notStarted: true,
        requests: [],
        pullRequests: [],
        threadId: chat.id,
        machineName: chat.location.machineName,
        runtime: chat.location.runtime,
        updatedAt: ticket.updatedAt,
        ticket,
      });
    }
  }

  for (const thread of input.threads) {
    if (chainIds(thread).some(id => subtaskByChild.has(id)) || (thread.taskId && known.has(thread.taskId))) continue;
    const running = thread.running || thread.badge === "running";
    const requests = [...(attentionByThread.get(thread.id) ?? []), ...(recordsByThread.get(thread.id) ?? [])];
    // A main chat hands out work and is not work itself, so it only shows up when it asks for something.
    if (thread.role === "project" && requests.length === 0) continue;
    // A failure stops asking for the user once the session has moved on after it.
    if (!running) {
      for (const failure of failuresByThread.get(thread.id) ?? []) {
        if (failure.at >= thread.updatedAt) requests.push(failure.request);
      }
    }
    const openSubtasks = openSubtasksByParent.get(thread.id) ?? 0;
    const waits = [...new Set(waitsByThread.get(thread.id) ?? [])];
    // The badge also lights up for a waiting subtask, which has its own row.
    const waitingItself = thread.waiting.length > 0 || (thread.badge === "waiting_approval" && openSubtasks === 0);

    const notStarted = isNotStarted(thread);
    const said = thread.workStatus;
    // A reply that came after the mark is something new to look at.
    const newer = thread.badge === "new_result" && thread.updatedAt > (said?.at ?? 0);
    const status: WorkTaskStatus = thread.archived
      ? "done"
      : requests.length > 0 || waitingItself
        ? "needs_you"
        : running || openSubtasks > 0 || waits.length > 0
          ? "running"
          : said?.value === "done" && !newer
            ? "done"
            : notStarted
              ? "todo"
              : thread.badge === "new_result" || said && said.value !== "done"
                ? "review"
                : "done";
    const timer = timerByThread.get(thread.id);
    const note = thread.archived
      ? "已归档"
      : [...(openSubtasks > 0 ? [`${openSubtasks} 个子任务未结束`] : []), ...waits, ...(timer ? [timer] : [])].join(" · ");
    const latest = (!running && thread.result?.summary) || thread.lastPreview;
    const group = groupOf(thread);
    const parentTitle = thread.parentThreadId ? threadById.get(thread.parentThreadId)?.title : undefined;
    tasks.push({
      id: thread.id,
      code: threadCode(thread),
      project: projects.resolve(thread.location),
      title: thread.title,
      status,
      ...(note ? { note } : {}),
      ...(group ? { group } : {}),
      ...(notStarted ? { notStarted: true as const } : {}),
      requests: status === "done" ? [] : requests,
      pullRequests: pullRequestsOf(thread),
      ...(latest ? { latest } : {}),
      threadId: thread.id,
      ...(parentTitle ? { parentTitle } : {}),
      machineId: thread.location.machineId,
      machineName: thread.location.machineName,
      runtime: thread.location.runtime,
      updatedAt: thread.updatedAt,
    });
  }

  const rank = (task: WorkTask) => WORK_TASK_STATUS_ORDER.indexOf(task.status);
  return tasks.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}
