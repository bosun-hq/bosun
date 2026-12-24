import type {
  AttentionItem,
  MachineId,
  PermissionMode,
  SubtaskItem,
  ThreadId,
  ThreadSummary,
} from "./types.ts";

// ---------------------------------------------------------------------------
// P0 (1) & P1 (5): Durable Wake Timers, Cron Schedules & Authenticated Webhooks
// ---------------------------------------------------------------------------

export type WakeKind = "at" | "delay" | "next_check" | "cron" | "ci_wait";

export type WakeAction = "notify_only" | "continue_thread";

export type WakeState =
  | "scheduled"
  | "waiting_online"
  | "running"
  | "paused"
  | "completed"
  | "cancelled"
  | "exhausted";

export type MisfirePolicy = "coalesce_once" | "skip";

export interface WakeRunRecord {
  runId: string;
  jobId: string;
  dedupKey: string;
  scheduledForMs: number;
  firedAtMs: number;
  status: "running" | "succeeded" | "failed" | "blocked" | "unsupported" | "interrupted";
  outcome?: string;
  error?: string;
}

/**
 * Formats a Wake schedule timestamp in the job's configured IANA timezone (24-hour `HH:mm`),
 * falling back safely to the host timezone only when the timezone string is missing or invalid.
 */
export function formatWakeTimeInTimezone(tsMs: number, timezone?: string): string {
  const date = new Date(tsMs);
  if (!Number.isFinite(date.getTime())) return "—";
  const tz = timezone?.trim();
  if (tz) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(date);
    } catch {
      // Invalid IANA timezone string from remote payload: degrade safely without throwing.
    }
  }
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

export interface WakeJobRecord {
  id: string;
  accountId: string;
  threadId: ThreadId;
  machineId: MachineId;
  title: string;
  kind: WakeKind;
  action?: WakeAction;
  ownerDeviceId?: string;
  continuationPrompt?: string;
  state: WakeState;
  timezone: string;
  cronExpr?: string;
  nextRunAtMs?: number;
  intervalMs?: number;
  misfirePolicy: MisfirePolicy;
  retryCount: number;
  maxRetries: number;
  minIntervalMs: number;
  revision: number;
  idempotencyKey: string;
  permissionMode: PermissionMode;
  projectId?: string;
  lastFiredAtMs?: number;
  lastError?: string;
  createdAtMs: number;
  updatedAtMs: number;
  recentRuns?: WakeRunRecord[];
}

export interface ScheduleWakeInput {
  threadId: ThreadId;
  machineId: MachineId;
  title: string;
  kind: WakeKind;
  action?: WakeAction;
  continuationPrompt?: string;
  timezone: string;
  runAtMs?: number;
  delayMs?: number;
  intervalMs?: number;
  cronExpr?: string;
  misfirePolicy?: MisfirePolicy;
  maxRetries?: number;
  minIntervalMs?: number;
  idempotencyKey?: string;
  permissionMode?: PermissionMode;
  projectId?: string;
}

export interface WebhookDeliveryRecord {
  deliveryId: string;
  bindingId: string;
  eventType: string;
  receivedAtMs: number;
  status: "accepted" | "duplicate" | "rejected";
  summary: string;
}

export interface WebhookBindingRecord {
  id: string;
  accountId: string;
  name: string;
  threadId: ThreadId;
  machineId: MachineId;
  projectId?: string;
  permissionMode: PermissionMode;
  allowedEvents: string[];
  paused: boolean;
  rateLimitPerMin: number;
  createdAtMs: number;
  updatedAtMs: number;
  recentDeliveries?: WebhookDeliveryRecord[];
}

export interface CreateWebhookInput {
  name: string;
  threadId: ThreadId;
  machineId: MachineId;
  projectId?: string;
  permissionMode?: PermissionMode;
  allowedEvents: string[];
  secret: string;
  rateLimitPerMin?: number;
}

// ---------------------------------------------------------------------------
// P0 (2): Complete Plan Lifecycle
// ---------------------------------------------------------------------------

export type PlanLifecycleStatus =
  | "draft"
  | "waiting_user"
  | "revision_requested"
  | "approved"
  | "running"
  | "waiting_external"
  | "paused"
  | "completed"
  | "cancelled";

export type PlanItemStage =
  | "backlog"
  | "planning"
  | "in_progress"
  | "waiting_ci"
  | "waiting_user"
  | "done"
  | "failed"
  | "cancelled";

export interface ExternalWaitRef {
  kind: "ci" | "pr" | "deploy" | "wake";
  watchId: string;
  label: string;
  commitSha?: string;
  environment?: string;
}

export interface PrLinkRecord {
  repo: string;
  number: number;
  url: string;
  commitSha?: string;
  state: "open" | "merged" | "closed";
}

export interface PlanWorkItemRecord {
  id: string;
  title: string;
  owner: string;
  ownerMachine?: string;
  stage: PlanItemStage;
  progress: string;
  dependsOn: string[];
  externalWait?: ExternalWaitRef;
  pendingDecisionId?: string;
  subtaskId?: string;
  prUrl?: string;
  outcome?: string;
}

export interface PlanLifecycleRecord {
  id: string;
  accountId: string;
  threadId: ThreadId;
  revision: number;
  title: string;
  goal: string;
  status: PlanLifecycleStatus;
  permissionMode: PermissionMode;
  items: PlanWorkItemRecord[];
  prLinks: PrLinkRecord[];
  confirmationDigest?: string;
  confirmedExecutions: number;
  revisionFeedback?: string;
  resultSummary?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PlanConfirmOutcomeRecord {
  plan: PlanLifecycleRecord;
  executed: boolean;
  confirmationDigest: string;
}

// ---------------------------------------------------------------------------
// P0 (3): Parent Agent Child Decision Resolution
// ---------------------------------------------------------------------------

export type ChildDecisionRisk = "unknown" | "routine" | "high";
export type ChildDecisionSource = "parent_agent" | "human_user";
export type ChildDecisionState =
  | "resolved_by_parent"
  | "pending_user"
  | "resolved_by_user"
  | "rejected";

export interface ChildDecisionRecord {
  id: string;
  parentThreadId: ThreadId;
  subtaskId: string;
  requestId?: string;
  childThreadId?: ThreadId;
  childMachineId: MachineId;
  remote: boolean;
  trustedMachine: boolean;
  question: string;
  options: string[];
  risk: ChildDecisionRisk;
  requiresSecret: boolean;
  outOfScope: boolean;
  explicitAsk: boolean;
  needsHumanChoice: boolean;
  parentMode: PermissionMode;
  requestedMode: PermissionMode;
  machineCap: PermissionMode;
  state: ChildDecisionState;
  answer?: string;
  suggestedAnswer?: string;
  delivered?: boolean;
  deliveryPath?: string;
  deliveredAtMs?: number;
  source?: ChildDecisionSource;
  rationale?: string;
  policyBasis?: string;
  idempotencyKey: string;
  createdAtMs: number;
  updatedAtMs: number;
}

// ---------------------------------------------------------------------------
// P0 (4): Automatic CI / PR / Deployment Status Tracking
// ---------------------------------------------------------------------------

export type WatchKind = "ci" | "pr" | "deployment";
export type WatchState = "watching" | "rate_limited" | "passed" | "failed" | "timed_out" | "cancelled";

export interface ObservationAuthority {
  observeStatus: true;
  canMerge: false;
  canRelease: false;
  canWriteProd: false;
}

export interface DeliveryWatchRecord {
  id: string;
  accountId: string;
  threadId: ThreadId;
  planId?: string;
  planItemId?: string;
  subtaskId?: string;
  kind: WatchKind;
  repo: string;
  prNumber?: number;
  prUrl?: string;
  commitSha: string;
  workflow: string;
  environment: string;
  deploymentVersion?: string;
  state: WatchState;
  authority: ObservationAuthority;
  failureReason?: string;
  logUrl?: string;
  nextStep?: string;
  timeoutAtMs: number;
  retryAfterMs?: number;
  rateLimitHits: number;
  continuationCount: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type ExternalEventStatus = "pending" | "passed" | "failed" | "rate_limited";

export interface SubmitDeliveryWatchEventInput {
  eventId: string;
  watchId: string;
  repo: string;
  commitSha: string;
  workflow: string;
  environment: string;
  deploymentVersion?: string;
  status: ExternalEventStatus;
  failureReason?: string;
  logUrl?: string;
  nextStep?: string;
  retryAfterMs?: number;
  observedAtMs?: number;
}

export type WatchEventOutcomeRecord =
  | {
      action: "still_waiting";
      watch: DeliveryWatchRecord;
      retryAfterMs?: number | null;
    }
  | {
      action: "continue_once";
      watch: DeliveryWatchRecord;
      passed: boolean;
      authority: ObservationAuthority;
    }
  | {
      action: "ignored_stale_commit";
      expectedCommit: string;
      receivedCommit: string;
    }
  | {
      action: "ignored_mismatch";
      reason: string;
    }
  | {
      action: "ignored_duplicate";
      watch: DeliveryWatchRecord;
    }
  | {
      action: "ignored_cancelled";
      watch: DeliveryWatchRecord;
    };

export interface IngestWebhookInput {
  bindingId: string;
  deliveryId: string;
  eventType: string;
  timestampMs: number;
  signature: string;
  body: string;
}

export type WebhookIngestResultRecord =
  | {
      status: "accepted";
      wakeJob?: WakeJobRecord;
      delivery: WebhookDeliveryRecord;
    }
  | {
      status: "duplicate";
      delivery: WebhookDeliveryRecord;
    };

export interface WebhookIngestOutcomeRecord {
  result: WebhookIngestResultRecord;
  watchOutcome?: WatchEventOutcomeRecord;
}

export type SubtaskChildResolution =
  | {
      ok: true;
      childThreadId: ThreadId;
      snapshot: import("./types.ts").ThreadSnapshot;
    }
  | {
      ok: false;
      reason: "missing_child" | "unavailable" | "untrusted_parent";
      message: string;
    };

/**
 * Validates that a subtask link points to an authorized, available child conversation belonging to
 * `parentThreadId`. Prevents self-links, cross-parent hijacking, and crashes on unsynced children.
 */
export function resolveAuthorizedSubtaskChild(
  source: Pick<import("./types.ts").BosunDataSource, "thread">,
  parentThreadId: ThreadId,
  subtask: Pick<SubtaskItem, "parentThreadId" | "childThreadId" | "machineOnline" | "machine">,
): SubtaskChildResolution {
  if (subtask.parentThreadId !== parentThreadId) {
    return {
      ok: false,
      reason: "untrusted_parent",
      message: "子任务归属关系与当前父会话不匹配，已阻止打开。",
    };
  }
  const childId = subtask.childThreadId?.trim();
  if (!childId) {
    return {
      ok: false,
      reason: "missing_child",
      message:
        subtask.machineOnline === false
          ? `目标机器 ${subtask.machine} 离线，子会话尚未同步，请恢复在线后重试。`
          : "该子任务尚未创建或同步独立子会话，请稍后重试。",
    };
  }
  if (childId === parentThreadId) {
    return {
      ok: false,
      reason: "untrusted_parent",
      message: "子会话链接指向当前父会话，已忽略无效跳转。",
    };
  }
  const snap = source.thread(childId);
  if (!snap) {
    return {
      ok: false,
      reason: "unavailable",
      message: "子会话暂不可用，请在同步完成后重试。",
    };
  }
  if (snap.summary.parentThreadId && snap.summary.parentThreadId !== parentThreadId) {
    return {
      ok: false,
      reason: "untrusted_parent",
      message: "该子会话属于其他父会话，已拒绝在当前分栏打开。",
    };
  }
  return {
    ok: true,
    childThreadId: childId,
    snapshot: snap,
  };
}

// ---------------------------------------------------------------------------
// P1 (8): Explicit Scoped, Revocable Browser Sharing
// ---------------------------------------------------------------------------

export type BrowserShareScope = "read_only" | "operate";

export type BrowserActionKind =
  | "inspect_dom"
  | "read_text"
  | "screenshot"
  | "read_console"
  | "click"
  | "type_text"
  | "submit_form"
  | "navigate"
  | "read_cookies"
  | "read_storage"
  | "access_profile"
  | "password_input"
  | "payment_submit";

export interface BrowserAuditEntry {
  atMs: number;
  action: BrowserActionKind;
  tabId: string;
  url: string;
  allowed: boolean;
  reason: string;
}

export interface BrowserShareSessionRecord {
  id: string;
  accountId: string;
  threadId: ThreadId;
  ownerDeviceId: string;
  targetMachineId: MachineId;
  label: string;
  scope: BrowserShareScope;
  allowedOrigin: string;
  allowedTabId: string;
  allowedPathPrefix?: string;
  expiresAtMs: number;
  revokedAtMs?: number;
  revokeReason?: string;
  createdAtMs: number;
  auditLog: BrowserAuditEntry[];
}

export interface CreateBrowserShareInput {
  threadId: ThreadId;
  targetMachineId: MachineId;
  label: string;
  scope: BrowserShareScope;
  allowedOrigin: string;
  allowedTabId: string;
  allowedPathPrefix?: string;
  ttlMs: number;
}

// ---------------------------------------------------------------------------
// P1 (6): Global Task Center & Unified Inbox Aggregator
// ---------------------------------------------------------------------------

export type GlobalInboxCategory =
  | "needs_user"
  | "waiting_external"
  | "running"
  | "failed"
  | "done";

export type GlobalInboxSourceKind =
  | "attention"
  | "child_decision"
  | "plan"
  | "delivery_watch"
  | "wake"
  | "subtask";

export interface GlobalInboxItem {
  id: string;
  dedupKey: string;
  category: GlobalInboxCategory;
  sourceKind: GlobalInboxSourceKind;
  threadId: ThreadId;
  itemId?: string;
  machineId?: MachineId;
  machineName: string;
  projectName: string;
  title: string;
  subtitle: string;
  badge: string;
  routine: boolean;
  canRetry?: boolean;
  canCancel?: boolean;
  actionTargetId?: string;
  updatedAt: number;
}

/**
 * Aggregates cross-machine/project/thread activity into one deduplicated Global Inbox:
 * - Strictly separates `needs_user` (human decisions/approvals) from `waiting_external` (CI/PR/deploy/wake).
 * - Deduplicates overlapping alerts for the same underlying thread/item/subtask across views.
 * - Flags routine running/completed subtasks so the UI collapses them by default.
 */
export function buildGlobalInboxItems(input: {
  threads: readonly ThreadSummary[];
  attentionItems: readonly AttentionItem[];
  subtasks: readonly SubtaskItem[];
  plans?: readonly PlanLifecycleRecord[];
  childDecisions?: readonly ChildDecisionRecord[];
  deliveryWatches?: readonly DeliveryWatchRecord[];
  wakeJobs?: readonly WakeJobRecord[];
}): GlobalInboxItem[] {
  const threadById = new Map(input.threads.map(t => [t.id, t]));
  const items: GlobalInboxItem[] = [];
  const seenDedup = new Set<string>();

  const pushUnique = (entry: GlobalInboxItem) => {
    if (seenDedup.has(entry.dedupKey)) return;
    seenDedup.add(entry.dedupKey);
    items.push(entry);
  };

  // 1. Direct human-attention items (approvals, questions, plans, secrets)
  for (const att of input.attentionItems) {
    const thr = threadById.get(att.threadId);
    pushUnique({
      id: `inbox_att_${att.id}`,
      dedupKey: `thread:${att.threadId}:item:${att.itemId}`,
      category: "needs_user",
      sourceKind: "attention",
      threadId: att.threadId,
      itemId: att.itemId,
      machineId: att.machineId,
      machineName: att.machineName,
      projectName: thr?.location.project ?? "默认工作区",
      title: att.title,
      subtitle: att.subtitle,
      badge:
        att.kind === "approval"
          ? "待审批"
          : att.kind === "plan"
            ? "待确认计划"
            : att.kind === "secret"
              ? "待填密钥"
              : "待回答",
      routine: false,
      updatedAt: att.ts,
    });
  }

  // 2. Escalated child decisions waiting on human user (Parent Agent resolved ones stay quiet/done)
  for (const dec of input.childDecisions ?? []) {
    const thr = threadById.get(dec.parentThreadId);
    if (dec.state === "pending_user") {
      pushUnique({
        id: `inbox_dec_${dec.id}`,
        dedupKey: `decision:${dec.id}`,
        category: "needs_user",
        sourceKind: "child_decision",
        threadId: dec.parentThreadId,
        machineId: dec.childMachineId,
        machineName: thr?.location.machineName ?? dec.childMachineId,
        projectName: thr?.location.project ?? "跨机任务",
        title: dec.question,
        subtitle: dec.rationale ?? "子任务升级决策，等待你确认",
        badge: "升级决策",
        routine: false,
        actionTargetId: dec.id,
        updatedAt: dec.updatedAtMs,
      });
    }
  }

  // 3. Delivery watches (CI / PR / Deployment — strictly `waiting_external`, `failed`, or `done`)
  for (const w of input.deliveryWatches ?? []) {
    const thr = threadById.get(w.threadId);
    const shortSha = w.commitSha.slice(0, 7);
    const category: GlobalInboxCategory =
      w.state === "watching" || w.state === "rate_limited"
        ? "waiting_external"
        : w.state === "failed" || w.state === "timed_out"
          ? "failed"
          : "done";
    pushUnique({
      id: `inbox_watch_${w.id}`,
      dedupKey: `watch:${w.id}`,
      category,
      sourceKind: "delivery_watch",
      threadId: w.threadId,
      ...(thr ? { machineId: thr.location.machineId } : {}),
      machineName: thr?.location.machineName ?? "观测状态",
      projectName: w.repo,
      title: `${w.workflow} (${shortSha}) · ${w.environment}`,
      subtitle:
        w.state === "failed" || w.state === "timed_out"
          ? w.failureReason ?? "检查未通过"
          : w.state === "rate_limited"
            ? "触发平台限流，已自动退避重试"
            : w.state === "passed"
              ? w.nextStep ?? "检查已通过（只读观测）"
              : w.state === "cancelled"
                ? "已取消监听"
                : `等待外部 ${w.kind.toUpperCase()} 状态回传`,
      badge:
        w.state === "watching"
          ? "等待外部"
          : w.state === "rate_limited"
            ? "限流退避"
            : w.state === "passed"
              ? "检查通过"
              : w.state === "cancelled"
                ? "已取消"
                : "检查失败",
      routine: w.state === "passed" || w.state === "cancelled",
      canCancel: w.state === "watching" || w.state === "rate_limited",
      actionTargetId: w.id,
      updatedAt: w.updatedAtMs,
    });
  }

  // 4. Wake & Cron timers
  for (const job of input.wakeJobs ?? []) {
    const thr = threadById.get(job.threadId);
    const category: GlobalInboxCategory =
      job.state === "running"
        ? "running"
        : job.state === "scheduled" || job.state === "waiting_online" || job.state === "paused"
          ? "waiting_external"
          : job.state === "exhausted"
            ? "failed"
            : "done";
    pushUnique({
      id: `inbox_wake_${job.id}`,
      dedupKey: `wake:${job.id}`,
      category,
      sourceKind: "wake",
      threadId: job.threadId,
      machineId: job.machineId,
      machineName: thr?.location.machineName ?? job.machineId,
      projectName: thr?.location.project ?? "定时任务",
      title: job.title,
      subtitle:
        job.state === "waiting_online"
          ? "目标机器离线，恢复在线后合并补跑一次"
          : job.state === "paused"
            ? "已暂停"
            : job.cronExpr
              ? `Cron ${job.cronExpr} (${job.timezone})`
              : `唤醒方式：${job.kind} (${job.timezone})`,
      badge:
        job.state === "waiting_online"
          ? "等待在线"
          : job.state === "running"
            ? "执行中"
            : job.state === "paused"
              ? "已暂停"
              : job.state === "exhausted"
                ? "重试耗尽"
                : job.state === "completed"
                  ? "已完成"
                  : job.state === "cancelled"
                    ? "已取消"
                    : "已排程",
      routine: job.state === "completed" || job.state === "cancelled",
      canCancel: job.state === "scheduled" || job.state === "waiting_online" || job.state === "paused",
      actionTargetId: job.id,
      updatedAt: job.updatedAtMs,
    });
  }

  // 5. Plan lifecycle entries
  for (const plan of input.plans ?? []) {
    const thr = threadById.get(plan.threadId);
    const category: GlobalInboxCategory =
      plan.status === "waiting_user" || plan.status === "revision_requested"
        ? "needs_user"
        : plan.status === "waiting_external" || plan.status === "paused"
          ? "waiting_external"
          : plan.status === "running" || plan.status === "approved" || plan.status === "draft"
            ? "running"
            : "done";
    const doneItems = plan.items.filter(i => i.stage === "done").length;
    pushUnique({
      id: `inbox_plan_${plan.id}`,
      dedupKey: `plan:${plan.id}`,
      category,
      sourceKind: "plan",
      threadId: plan.threadId,
      ...(thr ? { machineId: thr.location.machineId } : {}),
      machineName: thr?.location.machineName ?? "主控会话",
      projectName: thr?.location.project ?? "计划执行",
      title: plan.title,
      subtitle:
        plan.status === "waiting_external"
          ? `等待外部状态 · 进度 ${doneItems}/${plan.items.length}`
          : plan.resultSummary ?? `步骤进度 ${doneItems}/${plan.items.length}`,
      badge:
        plan.status === "waiting_user"
          ? "待确认计划"
          : plan.status === "waiting_external"
            ? "等待外部"
            : plan.status === "paused"
              ? "已暂停"
              : plan.status === "running"
                ? "计划执行中"
                : plan.status === "completed"
                  ? "计划完成"
                  : plan.status === "cancelled"
                    ? "已取消"
                    : "待修订",
      routine: plan.status === "completed" || plan.status === "cancelled",
      canCancel: plan.status !== "completed" && plan.status !== "cancelled",
      actionTargetId: plan.id,
      updatedAt: plan.updatedAtMs,
    });
  }

  // 6. Subtasks (routine running/done flagged `routine: true` so Inbox collapses them by default!)
  for (const st of input.subtasks) {
    const thr = threadById.get(st.parentThreadId);
    const category: GlobalInboxCategory =
      st.state === "waiting_approval" || st.state === "waiting_input"
        ? "needs_user"
        : st.state === "failed"
          ? "failed"
          : st.state === "running" || st.state === "queued" || st.state === "paused"
            ? "running"
            : "done";
    pushUnique({
      id: `inbox_sub_${st.id}`,
      dedupKey: `subtask:${st.id}`,
      category,
      sourceKind: "subtask",
      threadId: st.parentThreadId,
      ...(st.machineId ? { machineId: st.machineId } : {}),
      machineName: st.machine,
      projectName: thr?.location.project ?? st.parentThreadTitle,
      title: st.title,
      subtitle: st.currentAction ?? st.blockingReason ?? st.summary,
      badge:
        st.state === "waiting_approval"
          ? "子任务待批"
          : st.state === "waiting_input"
            ? "子任务待答"
            : st.state === "failed"
              ? "执行失败"
              : st.state === "running"
                ? "执行中"
                : st.state === "queued"
                  ? "排队中"
                  : st.state === "done"
                    ? "已完成"
                    : "已停止",
      routine: category === "running" || category === "done",
      canRetry: Boolean(st.canRetry || st.state === "failed" || st.state === "cancelled"),
      canCancel: st.state === "running" || st.state === "queued" || st.state === "waiting_approval",
      actionTargetId: st.id,
      updatedAt: st.updatedAt,
    });
  }

  const order: Record<GlobalInboxCategory, number> = {
    needs_user: 0,
    failed: 1,
    waiting_external: 2,
    running: 3,
    done: 4,
  };
  items.sort((a, b) => order[a.category] - order[b.category] || b.updatedAt - a.updatedAt);
  return items;
}
