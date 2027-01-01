import { createDemoTerminals } from "./demo-terminal.ts";
import { DEMO_PULL_REQUEST_SHA, demoGitHubPreview } from "./demo-github.ts";
import type { RuntimeSignIn, RuntimeSignInCode } from "./machine-settings.ts";
import { canMerge } from "./github/commands.ts";
import { LiveGitHubPreviews } from "./github/previews.ts";
import type { PrCheckoutResult, PrDiffTarget } from "@bosun/protocol";
import { DemoMachineTools } from "./demo-machine-tools.ts";
import type { MachineTools } from "./machine-tools.ts";
import { ed25519Sign, sha256 } from "@bosun/crypto";
import { createDevice } from "@bosun/identity";
import { b64u, ProtocolError, type FolderNavigation, type MachineTaskPolicy, type PermissionMode, type ProjectFolders, type TicketMark, type WorkspaceCleanupAfter, type WorkStatus } from "@bosun/protocol";
import { stampReplacements, type MachineReplacementMap, type ReplacementChanges } from "./models/machine-roster.ts";
import { formatClock } from "./models/format.ts";
import type { UploadOptions } from "./models/attachment-uploads.ts";
import { followUpReply, questionRecord, sendFollowUpReply, settleFollowUps } from "./models/thread-messages.ts";
import {
  assertIncomingDecision,
  incomingTaskAttention,
  type IncomingTask,
  type IncomingTaskDecision,
  type IncomingTaskOutcome,
} from "./models/incoming-tasks.ts";
import { PERMISSION_MODE_META, runtimeMeta, startingMode } from "./models/runtime-visibility.ts";
import { bucketTitle, usageConsentRequests, withUsageAllowed } from "./models/usage-history.ts";
import type {
  BrowserShareSessionRecord,
  BrowserTab,
  ChildDecisionRecord,
  CreateBrowserShareInput,
  CreateWebhookInput,
  DeliveryWatchRecord,
  IngestWebhookInput,
  PlanConfirmOutcomeRecord,
  PlanLifecycleRecord,
  PlanWorkItemRecord,
  ScheduleWakeInput,
  SubmitDeliveryWatchEventInput,
  WakeJobRecord,
  WatchEventOutcomeRecord,
  WebhookBindingRecord,
  WebhookIngestOutcomeRecord,
} from "./automation.ts";
import type { ArtifactReply, ArtifactReplyReceipt } from "./models/artifact-actions.ts";
import type {
  ApprovalDecision,
  ApprovalItem,
  ApprovalReceipt,
  ArtifactItem,
  AttentionItem,
  BosunDataSource,
  CloneProjectInput,
  ConnectionState,
  CreateThreadInput,
  DataEvent,
  DevelopmentServer,
  DevelopmentServerPage,
  DeviceRosterItem,
  Machine,
  MachineId,
  ModelChoice,
  PendingAttachment,
  ProjectInfo,
  QuestionAnswer,
  QuestionReply,
  QuotaLimitItem,
  RuntimeId,
  RuntimeLabel,
  SecretDelivery,
  StageLevel,
  SubtaskIntegrationDecision,
  SubtaskItem,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  UsageBucket,
  UsageModelRow,
  UsageRange,
  UsageCalendarDay,
  UsageFilter,
  UsageSnapshot,
  WaitingMessage,
  ForkThreadInput,
  WebPushRegistrationPayload,
  WorkspaceChange,
  WorkspaceFileDiff,
} from "./types.ts";
import { demoLoginMethods, profileOf, type AccountProfile, type LoginMethodsPort } from "./login-methods.ts";
import { applyContextEdits, diffContext } from "./models/context-edits.ts";
import { EMPTY_PROJECT_CONTEXT, type ProjectContext } from "./models/project-context.ts";
import type { FileNode, ProjectFile } from "./models/project-files.ts";
import { withTicket, type ProjectTicket, type ProjectTicketEdit, type ThreadBriefEdit } from "./models/thread-brief.ts";
import { parseCloneAddress } from "./models/repositories.ts";
import { applyTaskPolicyEdit, type TaskPolicyEdit } from "./models/task-policy.ts";
import { isThreadHandedOver } from "./models/thread-chain.ts";
import { readWorkspaceDiff } from "./models/workspace-changes.ts";
import { integrateCommand, stageAttention, stageLevelOf } from "./models/stages.ts";
import { linkHalves, mergeThreadLinks } from "./models/thread-links.ts";
import { forkPoints } from "./models/thread-fork.ts";
import { noticeItem } from "./models/notices.ts";
import {
  ThreadMover,
  type MoveJob,
  type MoveThreadInput,
  type MoveThreadResult,
  type ThreadMoveCommand,
  type ThreadMoveStatus,
} from "./thread-mover.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const demoTaskPolicy = (peers: MachineTaskPolicy["peers"]): MachineTaskPolicy => ({
  revision: 1,
  cap: "auto_edit",
  localCap: null,
  default: { decision: "ask", maxMode: "auto_edit", runtimes: "all", projects: "all" },
  peers,
});

/** The folders of every demo machine, by path from the home folder. */
const DEMO_FOLDERS: Readonly<Record<string, readonly string[]>> = {
  "": ["Desktop", "Documents", "work"],
  Desktop: ["project"],
  "Desktop/project": ["prototype"],
  Documents: ["notes"],
  work: ["bosun-site", "design-tokens", "playground"],
};

/** Every message of the person that is not a steer begins a turn. */
function markTurns(items: TimelineItem[]): void {
  let run: string | undefined;
  for (const item of items) {
    if (item.kind === "user" && !item.steer) {
      run = `run_${item.id}`;
      if (!item.subtaskResult) item.opensTurn = true;
    }
    if (run && (item.kind === "user" || item.kind === "assistant")) item.run = run;
  }
}

function makeDemoBuckets(range: UsageRange, now: number, machineFilter: MachineId | null, runtimeFilter: RuntimeLabel | null): UsageBucket[] {
  const machineScale = machineFilter === "dev_macbook_pro" ? 0.64 : machineFilter === "dev_gpu_box_01" ? 0.36 : 1;
  const count = range === "24h" ? 24 : range === "7d" ? 7 : range === "90d" ? 90 : 30;
  const buckets: UsageBucket[] = [];

  for (let i = 0; i < count; i++) {
    const idxFromEnd = count - 1 - i;
    const ts = range === "24h" ? now - idxFromEnd * HOUR : now - idxFromEnd * DAY;
    const d = new Date(ts);
    const label = range === "24h"
      ? `${String(d.getHours()).padStart(2, "0")}:00`
      : `${d.getMonth() + 1}/${d.getDate()}`;
    const wave = (Math.sin((i + 1.4) * 0.72) + 1.15) * 0.5;
    const pulse = (i % 5 === 0 ? 1.45 : i % 3 === 0 ? 0.55 : 1.0);
    const quietNight = range === "24h" && (d.getHours() >= 1 && d.getHours() <= 6) ? 0.08 : 1;
    const base = (range === "24h" ? 1.4 : range === "7d" ? 22 : 26.5) * wave * pulse * quietNight * machineScale;

    const claudeCost = Number((base * 0.54).toFixed(2));
    const codexCost = Number((base * 0.31).toFixed(2));
    const agyCost = Number((base * 0.15).toFixed(2));

    const byRuntimeCost: Partial<Record<RuntimeLabel, number>> = {};
    const byRuntimeTokens: Partial<Record<RuntimeLabel, number>> = {};
    const byRuntimeRequests: Partial<Record<RuntimeLabel, number>> = {};

    const add = (rt: RuntimeLabel, cost: number, tokPerUsd: number) => {
      if (runtimeFilter && runtimeFilter !== rt) return;
      byRuntimeCost[rt] = cost;
      byRuntimeTokens[rt] = Math.round(cost * tokPerUsd);
      byRuntimeRequests[rt] = Math.round(cost * 9);
    };

    add("Claude Code", claudeCost, 3_150_000);
    add("Codex", codexCost, 2_780_000);
    add("Antigravity", agyCost, 3_420_000);

    buckets.push({
      key: `${range}:${i}`,
      label,
      title: range === "24h" ? bucketTitle(new Date(Math.floor(ts / HOUR) * HOUR).toISOString(), true) : `${d.getMonth() + 1} 月 ${d.getDate()} 日`,
      byRuntimeCost,
      byRuntimeTokens,
      byRuntimeRequests,
      byRuntimeUnpriced: {},
    });
  }
  return buckets;
}

function nextWeekdayTimeAtFixedOffset(
  nowMs: number,
  utcOffsetMinutes: number,
  hour: number,
  minute: number,
): number {
  const offsetMs = utcOffsetMinutes * MINUTE;
  const localNowMs = nowMs + offsetMs;
  const localDate = new Date(localNowMs);
  let candidateLocalMs = Date.UTC(
    localDate.getUTCFullYear(),
    localDate.getUTCMonth(),
    localDate.getUTCDate(),
    hour,
    minute,
    0,
    0,
  );
  if (candidateLocalMs <= localNowMs) {
    candidateLocalMs += DAY;
  }
  while (true) {
    const dow = new Date(candidateLocalMs).getUTCDay();
    if (dow !== 0 && dow !== 6) break;
    candidateLocalMs += DAY;
  }
  return candidateLocalMs - offsetMs;
}

/**
 * Computes the next weekday 09:00 Asia/Shanghai (UTC+8) strictly after `nowMs`.
 * Exported for deterministic regression testing of demo Wake fixtures.
 */
export function nextShanghaiWeekdayNineAmMs(nowMs: number): number {
  return nextWeekdayTimeAtFixedOffset(nowMs, 8 * 60, 9, 0);
}

const file = (path: string, name: string): FileNode => ({ name, path: path + name, kind: "file" });
const directory = (path: string, name: string, children: FileNode[]): FileNode & { kind: "directory" } => ({ name, path: path + name, kind: "directory", children });
const DEMO_FILES: FileNode[] = [
  directory("", "apps", [
    directory("apps/", "web", [
      directory("apps/web/", "src", [
        directory("apps/web/src/", "push", [file("apps/web/src/push/", "register.ts"), file("apps/web/src/push/", "service-worker.ts")]),
        file("apps/web/src/", "App.tsx"),
        file("apps/web/src/", "main.tsx"),
      ]),
      file("apps/web/", "index.html"),
      file("apps/web/", "package.json"),
    ]),
  ]),
  directory("", "docs", [file("docs/", "protocol.md"), file("docs/", "push.md")]),
  file("", "package.json"),
  file("", "README.md"),
];
const DEMO_FILE_TEXT: Record<string, string> = {
  "README.md": "# Bosun\n\n在自己的机器上运行编程智能体，并在任何设备上继续工作。\n",
  "apps/web/src/push/register.ts": `export async function registerPush(registration: ServiceWorkerRegistration, key: string) {
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return subscription.toJSON();
}
`,
};

const DEMO_TERMINAL_INSTANCE = "ZGVtby10ZXJtaW5hbHMtMQ";

const TAG_FILTER_DIFF = `@@ -0,0 +1,9 @@
+import type { ThreadSummary } from "../types.ts";
+
+/** Threads that have every chosen tag. No choice keeps them all. */
+export function withTags(threads: readonly ThreadSummary[], tags: ReadonlySet<string>): ThreadSummary[] {
+  if (tags.size === 0) return [...threads];
+  return threads.filter(thread => [...tags].every(tag => thread.tags?.includes(tag)));
+}
+
+export const tagsOf = (threads: readonly ThreadSummary[]): string[] =>
`;

export class DemoDataSource implements BosunDataSource {
  readonly mode = "demo" as const;
  readonly accountId = "acc_demo_bosun_01j9x7m4p2";
  readonly relayUrl = "wss://relay.bosun.sh";
  readonly deviceId: string;

  private readonly signingDevice = createDevice("client");
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private readonly now: () => number;
  private machinesList: Machine[];
  private readonly folderPages = new Map<string, { machineId: MachineId; path: string[] }>();
  private readonly waiting = new Map<ThreadId, WaitingMessage[]>();
  private threadsMap = new Map<ThreadId, ThreadSnapshot>();
  private extraSubtasks: SubtaskItem[] = [];
  // The servers of the thread that runs on Linux can be stopped.
  private readonly serversByThread: Record<ThreadId, DevelopmentServer[]> = {
    thr_web_push: [{ port: 5173, process: { name: "node", pid: 41207 } }, { port: 8787, process: { name: "bun", pid: 41230 } }],
    thr_kv_cache: [{ port: 6006, process: { name: "tensorboard", pid: 2210 } }, { port: 8000, process: { name: "python3.12", pid: 2284 } }],
  };
  private incomingTasksList: IncomingTask[] = [];
  private devicesList: DeviceRosterItem[];
  readonly machineTools: MachineTools;
  private lastWebPushPayload: WebPushRegistrationPayload | null = null;
  private wakeJobsList: WakeJobRecord[] = [];
  private webhookBindingsList: WebhookBindingRecord[] = [];
  private planLifecyclesList: PlanLifecycleRecord[] = [];
  private childDecisionsList: ChildDecisionRecord[] = [];
  private deliveryWatchesList: DeliveryWatchRecord[] = [];
  private browserSharesList: BrowserShareSessionRecord[] = [];
  private planConfirmationsMap = new Map<string, PlanConfirmOutcomeRecord>();
  private watchOutcomesMap = new Map<string, WatchEventOutcomeRecord>();
  private streamTimers: ReturnType<typeof setTimeout>[] = [];
  /** Audit log of individual Ed25519 approval signatures issued during this session. */
  readonly signedApprovalLog: { threadId: ThreadId; itemId: string; decision: ApprovalDecision; sig: string }[] = [];

  private moveJobs: readonly MoveJob[] = [];
  private readonly mover = new ThreadMover({
    accountId: () => this.accountId,
    connected: () => true,
    allThreads: () => [...this.threadsMap.values()].map(s => s.summary),
    snapshot: id => this.threadsMap.get(id),
    machine: id => this.machinesList.find(m => m.id === id),
    isDeleted: () => false,
    moveCommand: (_machineId, body) => this.answerMove(body),
    createSuccessor: async input => {
      await this.pretendToWork();
      await this.createThread(input);
    },
    setMeta: async (id, { field, value }) => {
      Object.assign(this.getThreadOrThrow(id).summary, { [field]: value });
    },
    loadJobs: async () => this.moveJobs,
    saveJobs: async jobs => void (this.moveJobs = jobs),
    changed: threadId => {
      this.emit({ type: "thread", threadId });
      this.emit({ type: "threads" });
    },
  });

  private pretendToWork(): Promise<void> {
    return new Promise(resolve => this.streamTimers.push(setTimeout(resolve, 500)));
  }

  /** Answers as the machine of the thread would. */
  private async answerMove({ thread, to, phase }: ThreadMoveCommand): Promise<unknown> {
    const snap = this.getThreadOrThrow(thread);
    const jobs = this.wakeJobsList.filter(j => j.threadId === thread && j.state === "scheduled");
    const queued = snap.queued.length;
    if (!this.machinesList.find(m => m.id === snap.summary.location.machineId)?.online) {
      throw new ProtocolError("delivery_unknown", "机器尚未确认");
    }
    const open = this.subtasks().some(s =>
      s.parentThreadId === thread && !["done", "failed", "cancelled"].includes(s.state));
    if (phase === "prepare" && open) throw new ProtocolError("open_subtasks", "命令被拒绝：open_subtasks");
    snap.summary.move = {
      state: phase === "prepare" ? "moving" : phase === "commit" ? "moved" : "cancelled",
      to,
      at: this.now(),
    };
    if (phase === "commit") {
      snap.queued = [];
      this.wakeJobsList = this.wakeJobsList.filter(j => !jobs.includes(j));
    }
    if (phase !== "prepare") return undefined;
    snap.summary.running = false;
    for (const item of snap.items) {
      if (item.kind === "approval" && item.state === "pending") item.state = "cancelled";
      if (item.kind === "assistant") item.streaming = false;
    }
    this.recomputeSummary(snap);
    this.emit({ type: "threads" });
    await this.pretendToWork();
    return { to, skipped: [".env.local", "apps/push/apns.p8"], schedules: jobs.length, queued };
  }

  moveThread(threadId: ThreadId, input: MoveThreadInput): Promise<MoveThreadResult> {
    return this.mover.move(threadId, input);
  }

  threadMove(threadId: ThreadId): ThreadMoveStatus | undefined {
    return this.mover.status(threadId);
  }

  finishMove(threadId: ThreadId): Promise<MoveThreadResult> {
    return this.mover.finish(threadId);
  }

  cancelMove(threadId: ThreadId): Promise<void> {
    return this.mover.cancel(threadId);
  }

  constructor(now = () => Date.now()) {
    this.now = now;
    this.deviceId = this.signingDevice.device;
    const t = this.now();

    this.machinesList = [
      {
        id: "dev_macbook_pro",
        name: "MacBook Pro",
        os: "macOS",
        online: true,
        lastSeen: "刚刚",
        lastSeenAt: t - 12_000,
        workspaceCleanup: "24h",
        permissionCaps: { agy: "auto_edit" },
        supportsWorktree: true,
        supportsScratch: true,
        supportsProjectChat: true,
        supportsProjectContext: true,
        supportsContextEdits: true,
        supportsThreadBrief: true,
        supportsFork: true,
        supportsRuntimeSignIn: true,
        supportsGatewayModels: true,
        supportsProjectTickets: true,
        supportsThreadLinks: true,
        supportsProjectFolders: true,
        supportsProjectClone: true,
        supportsThreadMove: true,
        supportsTaskPolicyReset: true,
        taskPolicy: demoTaskPolicy([{ source: "dev_gpu_box_01", decision: "accept" }]),
        developmentPorts: { enabled: false },
        terminalInstance: DEMO_TERMINAL_INSTANCE,
        terminalPolicy: { mode: "account", revision: 0, localOverride: null },
        disabledRuntimes: ["grok"],
        projects: [
          { id: "prj_bosun", name: "bosun", path: "/Users/demo/Desktop/project/bosun", remote: "github.com/bosun-hq/bosun", branch: "feat/web-push", dirty: true },
          { id: "prj_tokens", name: "design-tokens", path: "/Users/demo/work/design-tokens", branch: "main", dirty: false },
        ],
        discovered: [
          { candidate: "cand_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "bosun-site", path: "~/work/bosun-site", remote: "github.com/bosun-hq/bosun-site", branch: "main", lastUsedAt: t - 3 * HOUR, runtimes: ["claude"] },
          { candidate: "cand_bbbbbbbbbbbbbbbbbbbbbbbbbb", name: "notes", path: "~/Documents/notes", lastUsedAt: t - 2 * DAY, runtimes: ["codex"] },
        ],
        runtimes: [
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.68, resetAt: t + 2 * HOUR + 35 * MINUTE, observedAt: t - MINUTE, limited: false },
              { window: "weekly", remaining: 0.74, resetAt: t + 4 * DAY, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "均衡代码修改与工具编排", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true },
              { id: "claude-opus-4-6", label: "Claude Opus 4.6", description: "复杂架构设计与深度推理", efforts: ["medium", "high", "max"], defaultEffort: "high" },
              { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", description: "快速巡检与轻量重构", efforts: ["low", "medium"], defaultEffort: "low", fast: true },
            ],
          },
          {
            id: "codex",
            version: "0.178.0",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.12, resetAt: t + HOUR + 42 * MINUTE, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gpt-5.4", label: "GPT-5.4", description: "代码生成与长上下文排障", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
              { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", description: "高吞吐自动化与单测修复", efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true },
            ],
          },
          {
            id: "agy",
            version: "1.6.4",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "weekly", remaining: 0.41, resetAt: t + 3 * DAY + 14 * HOUR, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "多文件上下文分析与前端验证", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
              { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", description: "低延迟交互与脚本排查", efforts: ["low", "medium"], defaultEffort: "low", fast: true },
            ],
          },
          // Deliberately logged out & disabled runtimes to validate IRON RULE filtering:
          {
            id: "cursor",
            version: "0.49.2",
            login: "logged_out",
            healthy: true,
            accountCount: 0,
            limits: [],
            models: [{ id: "cursor-auto", label: "Cursor Auto", default: true }],
          },
          {
            id: "grok",
            version: "0.9.1",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            models: [{ id: "grok-code", label: "Grok Code", default: true }],
          },
        ],
      },
      {
        id: "dev_gpu_box_01",
        name: "gpu-box-01",
        os: "Linux",
        supportsTaskPolicyReset: true,
        taskPolicy: demoTaskPolicy([{ source: "dev_macbook_pro", decision: "accept" }]),
        developmentPorts: { enabled: true },
        terminalInstance: DEMO_TERMINAL_INSTANCE,
        terminalPolicy: { mode: "account", revision: 0, localOverride: null },
        online: true,
        lastSeen: "刚刚",
        lastSeenAt: t - 18_000,
        workspaceCleanup: "24h",
        supportsWorktree: true,
        supportsScratch: true,
        supportsProjectChat: true,
        supportsProjectContext: true,
        supportsContextEdits: true,
        supportsThreadBrief: true,
        supportsFork: true,
        supportsRuntimeSignIn: true,
        supportsGatewayModels: true,
        supportsProjectTickets: true,
        supportsThreadLinks: true,
        supportsProjectFolders: true,
        supportsProjectClone: true,
        supportsThreadMove: true,
        projects: [
          { id: "prj_inference", name: "inference-engine", path: "/srv/ml/inference-engine", branch: "fix/kv-cache", dirty: true },
        ],
        runtimes: [
          {
            id: "codex",
            version: "0.178.0",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.56, resetAt: t + 3 * HOUR + 10 * MINUTE, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gpt-5.4", label: "GPT-5.4", description: "CUDA / Triton 内核调试", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
            ],
          },
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.81, resetAt: t + 4 * HOUR, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "常规开发与验证", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
            ],
          },
          {
            id: "opencode",
            version: "0.3.14",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            nativeUsage: [{ label: "今日输入", value: 72513, unit: "tokens", at: t - MINUTE }],
          },
        ],
      },
      {
        id: "dev_build_arm_02",
        name: "build-arm-02",
        os: "Linux",
        supportsTaskPolicyReset: true,
        taskPolicy: demoTaskPolicy([]),
        developmentPorts: { enabled: false },
        terminalInstance: DEMO_TERMINAL_INSTANCE,
        terminalPolicy: { mode: "account", revision: 0, localOverride: null },
        online: false,
        lastSeen: "18 分钟前",
        lastSeenAt: t - 18 * MINUTE,
        workspaceCleanup: "24h",
        supportsWorktree: true,
        supportsScratch: true,
        supportsProjectChat: true,
        supportsProjectContext: true,
        supportsContextEdits: true,
        supportsThreadBrief: true,
        supportsFork: true,
        supportsRuntimeSignIn: true,
        supportsGatewayModels: true,
        supportsProjectTickets: true,
        supportsThreadLinks: true,
        supportsProjectFolders: true,
        supportsProjectClone: true,
        supportsThreadMove: true,
        projects: [
          { id: "prj_bosun", name: "bosun", path: "/srv/ci/bosun", remote: "github.com/bosun-hq/bosun", branch: "main", dirty: false },
        ],
        runtimes: [
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", default: true },
            ],
          },
        ],
      },
    ];

    this.devicesList = [
      {
        device: this.deviceId,
        name: "当前 Web PWA",
        role: "client",
        platform: "Web / Safari PWA",
        addedAt: t - 2 * HOUR,
        current: true,
        online: true,
        securityCode: ["4A8C", "91F2", "D07E", "33B9", "88C1", "5E04", "A21D", "7F60"],
      },
      {
        device: "dev_macbook_pro",
        name: "MacBook Pro",
        role: "machine",
        platform: "macOS · bosund",
        addedAt: t - 14 * DAY,
        current: false,
        online: true,
        securityCode: ["9F10", "C4E2", "77B8", "12A4", "6D5C", "E891", "3B20", "0AF4"],
      },
      {
        device: "dev_gpu_box_01",
        name: "gpu-box-01",
        role: "machine",
        platform: "Linux · bosund",
        addedAt: t - 9 * DAY,
        current: false,
        online: true,
        securityCode: ["1C73", "E5A9", "04D2", "8B61", "F310", "29C7", "64EA", "B508"],
      },
      {
        device: "dev_desktop_mac",
        name: "MacBook Pro 桌面端",
        role: "client",
        platform: "macOS · Bosun GPUI",
        addedAt: t - 14 * DAY,
        current: false,
        online: true,
        securityCode: ["7B02", "54D1", "AC89", "30E6", "91F4", "28B3", "D640", "C71E"],
      },
    ];

    this.seedThreads(t);
    this.seedAutomation(t);
    this.seedProjectChat(t);
    this.seedStages(t);
    for (const { items } of this.threadsMap.values()) markTurns(items);
    this.machineTools = new DemoMachineTools({
      machines: () => this.machinesList,
      threads: () => [...this.threadsMap.values()].map(snap => snap.summary),
      now: this.now,
      changed: () => { this.emit({ type: "machines" }); this.emit({ type: "threads" }); },
    });
  }

  private seedAutomation(t: number): void {
    this.wakeJobsList = [
      {
        id: "wake_ci_check",
        accountId: this.accountId,
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        title: "复检 Web Push E2E 构建与测试结果",
        kind: "next_check",
        state: "scheduled",
        timezone: "Asia/Shanghai",
        nextRunAtMs: t + 12 * MINUTE,
        intervalMs: 15 * MINUTE,
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "wake_ci_check_v1",
        permissionMode: "auto_edit",
        projectId: "prj_bosun",
        createdAtMs: t - 40 * MINUTE,
        updatedAtMs: t - 5 * MINUTE,
        recentRuns: [
          {
            runId: "run_wake_1",
            jobId: "wake_ci_check",
            dedupKey: "wake_ci_check:1",
            scheduledForMs: t - 15 * MINUTE,
            firedAtMs: t - 15 * MINUTE + 120,
            status: "succeeded",
            outcome: "已检查 3 项单元测试，等待最后一轮集成测试完成",
          },
        ],
      },
      {
        id: "wake_nightly_audit",
        accountId: this.accountId,
        threadId: "thr_kv_cache",
        machineId: "dev_gpu_box_01",
        title: "每日 KV Cache 吞吐与显存回归巡检",
        kind: "cron",
        state: "scheduled",
        timezone: "Asia/Shanghai",
        cronExpr: "0 9 * * 1-5",
        nextRunAtMs: nextShanghaiWeekdayNineAmMs(t),
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 2,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "wake_nightly_audit_v1",
        permissionMode: "auto_edit",
        projectId: "prj_inference",
        createdAtMs: t - 3 * DAY,
        updatedAtMs: t - 2 * HOUR,
      },
      {
        id: "wake_arm_offline",
        accountId: this.accountId,
        threadId: "thr_web_push",
        machineId: "dev_build_arm_02",
        title: "ARM64 节点恢复在线后补跑交叉编译",
        kind: "at",
        state: "waiting_online",
        timezone: "UTC",
        nextRunAtMs: t - 4 * MINUTE,
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "wake_arm_offline_v1",
        permissionMode: "auto_edit",
        projectId: "prj_bosun",
        createdAtMs: t - 25 * MINUTE,
        updatedAtMs: t - 4 * MINUTE,
      },
    ];

    this.webhookBindingsList = [
      {
        id: "wh_ci_bosun",
        accountId: this.accountId,
        name: "GitHub Actions · bosun CI 回传",
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        projectId: "prj_bosun",
        permissionMode: "auto_edit",
        allowedEvents: ["check_run", "workflow_run", "deployment_status"],
        paused: false,
        rateLimitPerMin: 20,
        createdAtMs: t - 5 * DAY,
        updatedAtMs: t - 9 * MINUTE,
        recentDeliveries: [
          {
            deliveryId: "dlv_9012a",
            bindingId: "wh_ci_bosun",
            eventType: "workflow_run",
            receivedAtMs: t - 9 * MINUTE,
            status: "accepted",
            summary: "HMAC-SHA256 验签通过，已关联 commit 9f41c2a",
          },
          {
            deliveryId: "dlv_9012a",
            bindingId: "wh_ci_bosun",
            eventType: "workflow_run",
            receivedAtMs: t - 8 * MINUTE,
            status: "duplicate",
            summary: "重复 delivery_id 已幂等去重",
          },
        ],
      },
    ];

    this.planLifecyclesList = [
      {
        id: "plan_web_push_release",
        accountId: this.accountId,
        threadId: "thr_web_push",
        revision: 2,
        title: "Web Push 加密管线与端到端交付计划",
        goal: "完成 RFC 8291 加密发送、中继零明文验证与 CI 全绿交付",
        status: "waiting_external",
        permissionMode: "auto_edit",
        confirmedExecutions: 1,
        confirmationDigest: "sha256:plan_web_push_release:rev2",
        prLinks: [
          {
            repo: "bosun/bosun",
            number: 412,
            url: "https://github.com/bosun/bosun/pull/412",
            commitSha: "9f41c2a8b10e4d7a",
            state: "open",
          },
        ],
        items: [
          {
            id: "pi_1",
            title: "实现 aes128gcm 内容加密与 VAPID 签名",
            owner: "主控 Agent",
            ownerMachine: "MacBook Pro",
            stage: "done",
            progress: "已完成 12/12 单测",
            dependsOn: [],
            outcome: "所有向量校验通过，无明文落盘",
          },
          {
            id: "pi_2",
            title: "跨机器压测与推送回执幂等校验",
            owner: "子任务 · gpu-box-01",
            ownerMachine: "gpu-box-01",
            stage: "waiting_ci",
            progress: "等待 CI workflow_run (9f41c2a)",
            dependsOn: ["pi_1"],
            externalWait: {
              kind: "ci",
              watchId: "watch_ci_412",
              label: "CI · bosun-web-push (9f41c2a)",
              commitSha: "9f41c2a8b10e4d7a",
              environment: "ci",
            },
            prUrl: "https://github.com/bosun/bosun/pull/412",
          },
          {
            id: "pi_3",
            title: "更新移动端 PWA 订阅与重试文档",
            owner: "主控 Agent",
            ownerMachine: "MacBook Pro",
            stage: "backlog",
            progress: "待 CI 通过后自动继续",
            dependsOn: ["pi_2"],
          },
        ],
        createdAtMs: t - 55 * MINUTE,
        updatedAtMs: t - 3 * MINUTE,
      },
      {
        id: "plan_kv_rollout",
        accountId: this.accountId,
        threadId: "thr_kv_cache",
        revision: 1,
        title: "KV Cache 分块回收优化方案",
        goal: "修复长上下文下显存碎片并验证吞吐提升",
        status: "waiting_user",
        permissionMode: "auto_edit",
        confirmedExecutions: 0,
        prLinks: [],
        items: [
          {
            id: "kv_1",
            title: "调整 paged-attention 块大小与释放阈值",
            owner: "gpu-box-01",
            ownerMachine: "gpu-box-01",
            stage: "planning",
            progress: "等待你确认后执行",
            dependsOn: [],
          },
          {
            id: "kv_2",
            title: "运行 32K 上下文基准对比并输出产物",
            owner: "gpu-box-01",
            ownerMachine: "gpu-box-01",
            stage: "backlog",
            progress: "依赖步骤 1",
            dependsOn: ["kv_1"],
          },
        ],
        createdAtMs: t - 18 * MINUTE,
        updatedAtMs: t - 2 * MINUTE,
      },
    ];

    this.childDecisionsList = [
      {
        id: "dec_parent_auto_1",
        parentThreadId: "thr_web_push",
        subtaskId: "sub_push_tests",
        childMachineId: "dev_macbook_pro",
        remote: false,
        trustedMachine: true,
        question: "是否在 worktree 中运行 bun test apps/push 验证加密向量？",
        options: ["运行单测", "跳过测试"],
        risk: "routine",
        requiresSecret: false,
        outOfScope: false,
        explicitAsk: false,
        needsHumanChoice: false,
        parentMode: "auto_edit",
        requestedMode: "auto_edit",
        machineCap: "auto_edit",
        state: "resolved_by_parent",
        answer: "运行单测",
        source: "parent_agent",
        rationale: "属于父会话已授权 worktree 内的常规测试步骤，父 Agent 自动批准继续。",
        policyBasis: "auto_edit_in_scope",
        idempotencyKey: "dec_parent_auto_1",
        createdAtMs: t - 11 * MINUTE,
        updatedAtMs: t - 11 * MINUTE,
      },
      {
        id: "dec_escalate_prod_1",
        parentThreadId: "thr_kv_cache",
        subtaskId: "sub_gpu_bench",
        childMachineId: "dev_gpu_box_01",
        remote: true,
        trustedMachine: true,
        question: "基准脚本需要把 staging 推理集群并发上限从 64 调高至 128，是否放行？",
        options: ["批准调整 staging 并发", "保持 64 仅测本地"],
        risk: "high",
        requiresSecret: false,
        outOfScope: true,
        explicitAsk: true,
        needsHumanChoice: true,
        parentMode: "auto_edit",
        requestedMode: "auto_edit",
        machineCap: "auto_edit",
        state: "pending_user",
        rationale: "涉及外部共享 staging 环境配置变更，超出本地工作区范围，已升级等待你决策。",
        policyBasis: "escalated_high_risk_or_out_of_scope",
        idempotencyKey: "dec_escalate_prod_1",
        createdAtMs: t - 4 * MINUTE,
        updatedAtMs: t - 4 * MINUTE,
      },
    ];

    this.deliveryWatchesList = [
      {
        id: "watch_ci_412",
        accountId: this.accountId,
        threadId: "thr_web_push",
        planId: "plan_web_push_release",
        planItemId: "pi_2",
        kind: "ci",
        repo: "bosun/bosun",
        prNumber: 412,
        prUrl: "https://github.com/bosun/bosun/pull/412",
        commitSha: "9f41c2a8b10e4d7a",
        workflow: "bosun-web-push-ci",
        environment: "ci",
        state: "watching",
        authority: { observeStatus: true, canMerge: false, canRelease: false, canWriteProd: false },
        timeoutAtMs: t + 28 * MINUTE,
        rateLimitHits: 0,
        continuationCount: 0,
        createdAtMs: t - 7 * MINUTE,
        updatedAtMs: t - 2 * MINUTE,
      },
      {
        id: "watch_deploy_staging",
        accountId: this.accountId,
        threadId: "thr_kv_cache",
        kind: "deployment",
        repo: "bosun/inference-engine",
        commitSha: "3e8a10f9c241b7de",
        workflow: "staging-rollout",
        environment: "staging",
        deploymentVersion: "v0.9.4-rc2",
        state: "failed",
        authority: { observeStatus: true, canMerge: false, canRelease: false, canWriteProd: false },
        failureReason: "健康检查 /readyz 连续 3 次返回 503（显存预留不足）",
        logUrl: "https://ci.example.test/runs/88214",
        nextStep: "调低预分配页缓存比例后重新提交 commit，等待新一次只读观测。",
        timeoutAtMs: t + 10 * MINUTE,
        rateLimitHits: 0,
        continuationCount: 1,
        createdAtMs: t - 32 * MINUTE,
        updatedAtMs: t - 6 * MINUTE,
      },
    ];

    this.browserSharesList = [
      {
        id: "bshare_local_preview",
        accountId: this.accountId,
        threadId: "thr_web_push",
        ownerDeviceId: this.deviceId,
        targetMachineId: "dev_macbook_pro",
        label: "本地预览页 · 127.0.0.1:4173",
        scope: "read_only",
        allowedOrigin: "http://127.0.0.1:4173",
        allowedTabId: "tab_preview_01",
        allowedPathPrefix: "/preview",
        expiresAtMs: t + 25 * MINUTE,
        createdAtMs: t - 5 * MINUTE,
        auditLog: [
          {
            atMs: t - 3 * MINUTE,
            action: "inspect_dom",
            tabId: "tab_preview_01",
            url: "http://127.0.0.1:4173/preview/push",
            allowed: true,
            reason: "已命中授权标签页与只读范围",
          },
          {
            atMs: t - 2 * MINUTE,
            action: "read_cookies",
            tabId: "tab_preview_01",
            url: "http://127.0.0.1:4173/preview/push",
            allowed: false,
            reason: "策略禁止读取 Cookie、存储或个人浏览器数据",
          },
        ],
      },
    ];
  }

  private seedProjectChat(t: number): void {
    const id = "thr_bosun_main";
    const subtask = (
      input: Pick<SubtaskItem, "id" | "title" | "state" | "runtime" | "summary"> & Partial<SubtaskItem>,
    ): SubtaskItem => ({
      kind: "subtask",
      parentThreadId: id,
      parentThreadTitle: "bosun",
      machineId: "dev_macbook_pro",
      machine: "MacBook Pro",
      machineOnline: true,
      updatedAt: t - 2 * MINUTE,
      ts: t - 50 * MINUTE,
      ...input,
    });
    const say = (kind: "user" | "assistant", itemId: string, minutesAgo: number, md: string): TimelineItem =>
      kind === "user"
        ? { kind, id: itemId, md, ts: t - minutesAgo * MINUTE, from: "这台设备" }
        : { kind, id: itemId, md, ts: t - minutesAgo * MINUTE, streaming: false };
    this.threadsMap.set(id, {
      summary: {
        id,
        role: "project",
        createdAt: t - 3 * DAY,
        projectContext: {
          rev: 4,
          goal: "手机和桌面都能放心地管理跨机器的 Agent 工作。",
          rules: "界面改动要在 375 和 320 宽的屏幕上验证。\n改协议前先更新文档。",
          decisions: [
            {
              id: "dec_push_aes",
              text: "推送内容只带事件类型，正文由客户端解密后显示。",
              ts: t - 2 * DAY,
              thread: "thr_web_push",
            },
            { id: "dec_tabs", text: "手机底部导航固定四项，不再增加。", ts: t - 26 * 60 * MINUTE },
          ],
        },
        tickets: [
          {
            id: "tkt_demo_quiet_hours",
            rev: 1,
            title: "推送支持免打扰时段",
            text: "## 要做什么\n\n晚上 11 点到早上 7 点只推送失败和审批。\n\n## 为什么\n\n夜里跑长任务时，完成通知会把人吵醒。",
            by: "user",
            createdAt: t - 5 * 60 * MINUTE,
            updatedAt: t - 5 * 60 * MINUTE,
            closed: false,
          },
          {
            id: "tkt_demo_widget",
            rev: 1,
            title: "锁屏小组件显示等你处理的数量",
            text: "",
            by: "agent",
            createdAt: t - 2 * DAY,
            updatedAt: t - 2 * DAY,
            closed: false,
          },
        ],
        title: "bosun",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "main",
          workspaceMode: "main",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 2 * MINUTE,
        badge: null,
        unread: 0,
        messageCount: 7,
        waiting: [],
        pinned: true,
        running: false,
        lastPreview: "发布流程和 iOS 检查同时在修",
      },
      queued: [],
      contextUsedTokens: 21_400,
      contextLimitTokens: 200_000,
      runUsage: [
        { id: "use_1", ts: t - 40 * MINUTE, input: 182_400, cachedInput: 141_000, output: 9_300, costUsd: 0.41 },
        { id: "use_2", ts: t - 3 * MINUTE, input: 64_200, cachedInput: 51_800, output: 4_120, costUsd: 0.16 },
      ],
      changedFiles: [],
      items: [
        say("user", "itm_pm_u1", 64, "登录页在小屏上按钮被挡住了，修一下"),
        say("assistant", "itm_pm_a1", 63, "好，我开了一个任务来修，会在 375 宽的屏幕上验证。"),
        subtask({
          id: "sub_pm_login",
          title: "修复小屏登录按钮被遮挡",
          state: "done",
          runtime: "Codex",
          summary: "按钮改为跟随内容滚动，375 和 320 宽都已验证",
          updatedAt: t - 31 * MINUTE,
          ts: t - 62 * MINUTE,
        }),
        say("assistant", "itm_pm_a2", 30, "登录按钮已经修好，375 和 320 宽的屏幕上都能点到。"),
        say("user", "itm_pm_u2", 12, "发布流程坏了，顺便把 iOS 检查也弄稳定"),
        say("assistant", "itm_pm_a3", 11, "这是两件独立的事，我分成两个任务同时做。"),
        subtask({
          id: "sub_pm_release",
          title: "修复打标签后的发布流程",
          state: "running",
          runtime: "Claude Code",
          currentAction: "签名步骤已通过，等当前提交的检查跑完",
          summary: "签名步骤已通过，等当前提交的检查跑完",
          ts: t - 11 * MINUTE,
        }),
        subtask({
          id: "sub_pm_ios",
          title: "让 iOS 检查稳定下来",
          state: "running",
          runtime: "Codex",
          currentAction: "正在对比最近三次失败的日志",
          summary: "正在对比最近三次失败的日志",
          ts: t - 11 * MINUTE,
        }),
      ],
    });
    for (const [subtaskId, prNumber, state] of [
      ["sub_pm_login", 408, "passed"],
      ["sub_pm_release", 410, "watching"],
    ] as const) {
      this.deliveryWatchesList.push({
        ...this.deliveryWatchesList[0]!,
        id: `watch_${subtaskId}`,
        threadId: id,
        subtaskId,
        prNumber,
        prUrl: `https://github.com/bosun/bosun/pull/${prNumber}`,
        state,
      });
    }
  }

  /** Work in stages: one is merged, one waits for the person, one conflicts, and one waits to be started. */
  private seedStages(t: number): void {
    const id = "thr_stages";
    const title = "会话列表支持按标签筛选";
    const target = `refs/heads/bosun/${id}`;
    const place: ThreadSnapshot["summary"]["location"] = {
      machineId: "dev_macbook_pro", machineName: "MacBook Pro", runtimeId: "claude", runtime: "Claude Code", project: "bosun", projectId: "prj_bosun",
      path: "/Users/demo/Desktop/project/bosun", branch: `bosun/${id}`, workspaceMode: "worktree", model: "claude-sonnet-4-6", effort: "medium",
      permissionMode: "auto_edit",
    };
    const stage = (
      input: Pick<SubtaskItem, "id" | "title" | "state" | "runtime" | "summary"> & Partial<SubtaskItem>, minutesAgo: number,
    ): SubtaskItem => ({
      kind: "subtask", parentThreadId: id, parentThreadTitle: title, machineId: "dev_macbook_pro", machine: "MacBook Pro", machineOnline: true,
      permissionMode: "auto_edit", attempt: 1, attemptId: `${input.id}.a1`, updatedAt: t - (minutesAgo - 4) * MINUTE, ts: t - minutesAgo * MINUTE, ...input,
    });
    const files = [
      { path: "packages/client-core/src/models/tag-filter.ts", added: 86, removed: 0 },
      { path: "packages/client-core/src/models/tag-filter.test.ts", added: 64, removed: 0 },
      { path: "apps/web/src/components/ProjectNav.tsx", added: 22, removed: 7 },
    ];
    const head = "7d1e0c4b9a52f3680e4c1d7b2a95f8e36c0b4d71";
    const base = "b40f6a2d81c97e5530af2b6c4d18e9073f5a6c22";
    const childId = "thr_stages_filter";
    const summary = "筛选逻辑和界面都写好了，新增的 9 个测试全部通过。";
    this.threadsMap.set(id, {
      summary: {
        id, homeThreadId: "thr_bosun_main", title, location: place, stages: "each", createdAt: t - 90 * MINUTE, updatedAt: t - 9 * MINUTE,
        badge: null, unread: 0, messageCount: 7, waiting: [], running: false, lastPreview: "标签筛选写好了，等你确认合并",
      },
      queued: [],
      items: [
        { kind: "user", id: "itm_stages_u1", md: "会话列表加上按标签筛选。分阶段做，每一步写完先检查，再合并。", ts: t - 90 * MINUTE, from: "这台设备" },
        { kind: "assistant", id: "itm_stages_a1", md: "分成三步：先加标签的数据结构，再做筛选，最后补文档。每一步合并之后，下一步才从合并后的代码开始。", ts: t - 89 * MINUTE, streaming: false },
        stage({
          id: "tsk_stage_model", title: "给会话加上标签字段", state: "done", runtime: "Codex", summary: "标签存进会话的同步字段，旧设备不受影响。",
          resultSummary: "标签存进会话的同步字段，旧设备不受影响。",
          integration: {
            state: "merged", level: "each", head: "2f8a61c0d4b7e95318a6f0c2d7e4b1593a8c6f04", target, merged: base,
            base: "51aad33e7c60b2f914d85a3e6b7c02f1d948e5a0", files: [{ path: "packages/client-core/src/types.ts", added: 9, removed: 1 }],
            fileCount: 1, added: 9, removed: 1,
          },
        }, 86),
        stage({
          id: "tsk_stage_filter", title: "实现标签筛选和界面", state: "done", runtime: "Claude Code", childThreadId: childId, dependsOn: ["tsk_stage_model"],
          summary, resultSummary: summary,
          integration: {
            state: "confirm", level: "each", head, target, base, files, fileCount: files.length, added: 172, removed: 7,
            review: { task: "tsk_stage_review", verdict: "pass", summary: "筛选条件和空结果都有测试，没有发现问题。" },
          },
        }, 48),
        stage({
          id: "tsk_stage_review", title: "检查标签筛选的改动", state: "done", runtime: "Codex", permissionMode: "read_only", reviews: "tsk_stage_filter",
          dependsOn: ["tsk_stage_filter"], summary: "可以合并。筛选条件和空结果都有测试，没有发现问题。", resultSummary: "可以合并。筛选条件和空结果都有测试，没有发现问题。",
        }, 24),
        stage({
          id: "tsk_stage_count", title: "在侧边栏显示每个标签的数量", state: "done", runtime: "Codex", dependsOn: ["tsk_stage_model"],
          summary: "数量会随筛选条件更新。", resultSummary: "数量会随筛选条件更新。",
          integration: {
            state: "conflict", level: "each", head: "c93b5e7f10d24a86b7e1f95c3d06a8427be1905d", target,
            base: "51aad33e7c60b2f914d85a3e6b7c02f1d948e5a0", files: [{ path: "packages/client-core/src/types.ts", added: 4, removed: 2 }, { path: "apps/web/src/components/TaskList.tsx", added: 31, removed: 5 }],
            fileCount: 2, added: 35, removed: 7, conflicts: ["packages/client-core/src/types.ts"],
          },
        }, 40),
        stage({
          id: "tsk_stage_docs", title: "更新使用说明", state: "queued", runtime: "Claude Code", dependsOn: ["tsk_stage_model"], held: true,
          summary: "前一步已经合并，等你开始。", integration: { state: "working", level: "each" },
        }, 20),
      ],
    });
    this.threadsMap.set(childId, {
      summary: {
        id: childId, parentThreadId: id, taskId: "tsk_stage_filter", taskAttempt: 1, title: "实现标签筛选和界面", location: { ...place, branch: `bosun/${childId}` },
        updatedAt: t - 26 * MINUTE, badge: null, unread: 0, messageCount: 2, waiting: [], running: false, lastPreview: summary,
        result: { summary, ts: t - 26 * MINUTE },
      },
      queued: [],
      changedFiles: files.map(file => file.path),
      items: [
        { kind: "user", id: "itm_stage_filter_u1", md: "实现标签筛选和侧边栏的界面，补上测试，完成后提交。", ts: t - 48 * MINUTE, from: "主控会话派发" },
        { kind: "assistant", id: "itm_stage_filter_a1", md: summary, ts: t - 26 * MINUTE, streaming: false },
      ],
    });
  }

  private seedThreads(t: number): void {
    const thread1: ThreadSnapshot = {
      summary: {
        id: "thr_web_push",
        homeThreadId: "thr_bosun_main",
        brief: {
          rev: 2,
          text: "## 要做什么\n\n浏览器推送改用 `aes128gcm`，手机收到通知后能直接打开审批。\n\n## 为什么\n\n旧的 `aesgcm` 已经从标准里移除，Safari 收不到通知。\n\n## 怎样算完成\n\n- Chrome、Firefox 和 Safari 都能收到\n- 通知里不出现命令内容\n- 点通知直接到对应的审批卡片",
          by: "agent",
          ts: t - 18 * MINUTE,
        },
        briefBefore: {
          rev: 1,
          text: "## 要做什么\n\n浏览器推送改用 `aes128gcm`。\n\n## 为什么\n\n旧的 `aesgcm` 已经从标准里移除，Safari 收不到通知。\n\n## 怎样算完成\n\n- Chrome、Firefox 和 Safari 都能收到\n- 通知里不出现命令内容",
          by: "user",
          ts: t - 90 * MINUTE,
        },
        title: "重构 Web Push 加密管线与移动端审批推送",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "feat/web-push",
          workspaceMode: "worktree",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 35_000,
        badge: "waiting_approval",
        unread: 2,
        messageCount: 11,
        waiting: ["approval"],
        pinned: true,
        running: true,
        pullRequest: {
          repo: "bosun/bosun",
          number: 412,
          url: "https://github.com/bosun/bosun/pull/412",
          title: "Web Push 改用 aes128gcm",
          state: "checks_running",
          record: { headSha: DEMO_PULL_REQUEST_SHA, state: "open", draft: false, checksPassed: false, checks: { passed: 3, total: 4 }, syncFailed: false },
        },
        lastPreview: "等待批准运行测试命令、写入 apps/push/src/webpush.ts 及评论 PR",
      },
      queued: [
        {
          id: "q_demo_1",
          text: "测试全绿后补充 Safari 17+ 桌面主屏幕推送兼容说明。",
          createdAt: t - 55_000,
        },
      ],
      contextUsedTokens: 64_200,
      contextLimitTokens: 200_000,
      runUsage: [
        { id: "use_1", ts: t - 40 * MINUTE, input: 182_400, cachedInput: 141_000, output: 9_300, costUsd: 0.41 },
        { id: "use_2", ts: t - 3 * MINUTE, input: 64_200, cachedInput: 51_800, output: 4_120, costUsd: 0.16 },
      ],
      changedFiles: ["apps/push/src/webpush.ts", "apps/push/src/vapid.ts", "packages/identity/src/push.ts"],
      items: [
        {
          kind: "user",
          id: "itm_u1",
          md: "请实现 RFC 8291 `aes128gcm` Web Push 加密发送器，并核对中继推送不泄露任何对话明文。",
          ts: t - 14 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "reasoning",
          id: "itm_r1",
          summary: "思考过程 · 4.2s",
          durationMs: 4200,
          text: "核对 apps/push 现有 APNs / FCM 网关结构，确认仅传输固定泛型文案（approval / task / wake）。RFC 8291 使用 P-256 ECDH + HKDF-SHA256 推导 CEK 与 Nonce，首部编码 16B salt + 4B rs + 1B idlen + 65B uncompressed ephemeral key。",
          ts: t - 13 * MINUTE,
        },
        {
          kind: "tool_run",
          id: "itm_tr1",
          summary: "执行了 4 步 · 1 项失败",
          ts: t - 11 * MINUTE,
          steps: [
            {
              id: "st_1",
              kind: "read",
              status: "ok",
              title: "读取 packages/identity/src/push.ts",
              code: "packages/identity/src/push.ts",
              duration: "0.2s",
              output: "已确认 PushKind 列表与零明文约束（116 行）",
            },
            {
              id: "st_2",
              kind: "search",
              status: "ok",
              title: "检索 push_register 调用点",
              code: "rg \"push_register\" apps/",
              duration: "0.4s",
              output: "匹配 3 个文件：apps/account/src/push.ts, apps/account/src/server.ts, apps/push/src/index.ts",
            },
            {
              id: "st_3",
              kind: "edit",
              status: "ok",
              title: "草拟 apps/push/src/vapid.ts",
              code: "apps/push/src/vapid.ts",
              duration: "0.6s",
              output: "生成 ES256 JWT 签发与 Crypto-Key / Authorization 头编码",
            },
            {
              id: "st_4",
              kind: "shell",
              status: "failed",
              title: "运行 RFC 8291 Appendix A 向量校验",
              code: "bun test apps/push/src/webpush.test.ts",
              duration: "1.8s",
              exitCode: 1,
              output: "FAIL apps/push/src/webpush.test.ts\nAssertionError: expected IKM info label 'WebPush: info\\0' length 147, received 146 (missing trailing 0x01 delimiter byte)",
            },
          ],
        },
        {
          kind: "assistant",
          id: "itm_a1",
          streaming: true,
          run: "run_wp_01",
          ts: t - 6 * MINUTE,
          md: `已定位 Appendix A 测试向量偏差：\`WebPush: info\\0\` 派生 IKM 时漏掉了 \`ua_public || as_public\` 后的 \`0x01\` 计数尾字节。

修正后的密钥推导核心如下：

\`\`\`ts
export function deriveWebPushCekAndNonce(
  sharedSecret: Uint8Array,
  authSecret: Uint8Array,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
  salt: Uint8Array,
): { cek: Uint8Array; nonce: Uint8Array } {
  const keyInfo = concatBytes(
    utf8("WebPush: info\\0"),
    uaPublic,
    asPublic,
  );
  const ikm = hkdfSha256(sharedSecret, authSecret, keyInfo, 32);
  const cek = hkdfSha256(ikm, salt, utf8("Content-Encoding: aes128gcm\\0"), 16);
  const nonce = hkdfSha256(ikm, salt, utf8("Content-Encoding: nonce\\0"), 12);
  return { cek, nonce };
}
\`\`\`

下面有 3 项操作等待你的设备签名批准（写入补丁、重跑向量测试、并在 PR 中附上校验报告）。`,
        },
        {
          kind: "approval",
          id: "itm_ap_file",
          requestId: "req_file_01",
          bindDigest: "sha256:9d4a2e18f0b1",
          type: "file_change",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "修改 1 个文件：apps/push/src/webpush.ts",
          reason: "补齐 RFC 8291 HKDF info 编码并强制 0x02 记录定界字节",
          state: "pending",
          ts: t - 4 * MINUTE,
          diffs: [
            {
              path: "apps/push/src/webpush.ts",
              kind: "update",
              added: 8,
              removed: 3,
              lines: [
                { type: "hunk", text: "@@ -42,10 +42,15 @@ export function encryptWebPushPayload(input: WebPushEncryptInput) {" },
                { type: "context", oldLine: 42, newLine: 42, text: "  const shared = p256.getSharedSecret(input.asPrivate, input.uaPublic, false).slice(1, 33);" },
                { type: "del", oldLine: 43, text: "  const keyInfo = concatBytes(utf8(\"WebPush: info\"), input.uaPublic, input.asPublic);" },
                { type: "add", newLine: 43, text: "  const keyInfo = concatBytes(utf8(\"WebPush: info\\0\"), input.uaPublic, input.asPublic);" },
                { type: "context", oldLine: 44, newLine: 44, text: "  const ikm = hkdfSha256(shared, input.authSecret, keyInfo, 32);" },
                { type: "del", oldLine: 45, text: "  const cek = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: aes128gcm\"), 16);" },
                { type: "del", oldLine: 46, text: "  const nonce = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: nonce\"), 12);" },
                { type: "add", newLine: 45, text: "  const cek = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: aes128gcm\\0\"), 16);" },
                { type: "add", newLine: 46, text: "  const nonce = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: nonce\\0\"), 12);" },
                { type: "add", newLine: 47, text: "  const padded = new Uint8Array(input.plaintext.length + 1);" },
                { type: "add", newLine: 48, text: "  padded.set(input.plaintext, 0);" },
                { type: "add", newLine: 49, text: "  padded[input.plaintext.length] = 0x02;" },
                { type: "context", oldLine: 47, newLine: 50, text: "  const ciphertext = aes128gcmSeal(cek, nonce, padded);" },
              ],
            },
          ],
        },
        {
          kind: "approval",
          id: "itm_ap_cmd",
          requestId: "req_cmd_02",
          bindDigest: "sha256:6b21f0c41e77",
          type: "command",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "bun test apps/push/src/webpush.test.ts packages/identity/src/push.test.ts",
          commandComplete: true,
          scopes: ["session", "project", "machine"],
          canStopTurn: true,
          reason: "验证 RFC 8291 Appendix A 向量与 Web Push 注册结构测试全部通过",
          state: "pending",
          ts: t - 3 * MINUTE,
        },
        {
          kind: "approval",
          id: "itm_ap_mcp",
          requestId: "req_mcp_03",
          bindDigest: "sha256:c180a9d35b20",
          type: "tool",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "Bosun 子任务范围授权 · 派发 2 项任务到未受信机器 edge-node-03",
          reason: "目标机器 edge-node-03 尚未开启同账号受信自动放行，已将本批 2 项任务合并为一次范围确认",
          state: "pending",
          onceOnly: true,
          ts: t - 2 * MINUTE,
          scopeSummary: {
            taskCount: 2,
            callerMode: "auto_edit",
            reasons: ["untrusted_remote_target:edge-node-03"],
            impact: "向未受信远程机器 edge-node-03 派发 2 项隔离工作树任务",
            targets: [
              {
                machine: "edge-node-03",
                local: false,
                trustedAutoAccept: false,
                project: "bosun",
                runtime: "codex",
                mode: "approval_required",
                cap: "approval_required",
                workspace: "worktree",
              },
              {
                machine: "edge-node-03",
                local: false,
                trustedAutoAccept: false,
                project: "bosun",
                runtime: "claude",
                mode: "approval_required",
                cap: "approval_required",
                workspace: "worktree",
              },
            ],
          },
          tool: {
            server: "bosun",
            name: "spawn_tasks",
            writes: true,
            args: [
              ["targets", "edge-node-03 （未受信）"],
              ["tasks", "2 项 · 隔离工作树回归验证 + Safari 推送探活"],
              ["callerMode", "自动"],
            ],
          },
        },
        {
          kind: "subtask",
          id: "itm_sub_1",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          childThreadId: "thr_sub_sw_verify",
          title: "校验 Service Worker 通知折叠与深链跳转",
          machineId: "dev_macbook_pro",
          machine: "MacBook Pro",
          machineOnline: true,
          runtime: "Codex",
          permissionMode: "auto_edit",
          state: "running",
          phase: "testing",
          currentAction: "正在验证 /thread/:id?item=:item 聚焦已有 PWA 窗口的客户端路由",
          dependsOn: ["检查 CORS 白名单"],
          progress: { completed: 3, total: 4 },
          summary: "正在验证 /thread/:id?item=:item 聚焦已有 PWA 窗口的客户端路由行为",
          attempt: 1,
          updatedAt: t - 42_000,
          ts: t - 5 * MINUTE,
        },
        {
          kind: "subtask",
          id: "itm_sub_2",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          childThreadId: "thr_sub_cors_check",
          title: "检查 CORS 白名单对 cookie 凭证的预检响应",
          machineId: "dev_macbook_pro",
          machine: "MacBook Pro",
          machineOnline: true,
          runtime: "Claude Code",
          permissionMode: "auto_edit",
          state: "done",
          phase: "done",
          currentAction: "已完成全部 6 项 CORS 预检断言",
          progress: { completed: 4, total: 4 },
          resultSummary: "已确认 Access-Control-Allow-Credentials 与精确 Origin 匹配，未允许通配符 *",
          summary: "已确认 Access-Control-Allow-Credentials 与精确 Origin 匹配，未允许通配符 *",
          attempt: 1,
          updatedAt: t - 7 * MINUTE,
          ts: t - 9 * MINUTE,
        },
        {
          kind: "subtask",
          id: "itm_sub_offline_long",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          title: "在 ARM64 构建机执行端到端加密中继回归测试与零明文 Web Push 协议头字节级比对校验任务",
          machineId: "dev_build_arm_02",
          machine: "build-arm-02",
          machineOnline: false,
          runtime: "Claude Code",
          permissionMode: "auto_edit",
          state: "failed",
          phase: "failed",
          currentAction: "等待目标机器恢复在线后重试",
          dependsOn: ["检查 CORS 白名单"],
          progress: { completed: 1, total: 3 },
          blockingReason: "目标机器 build-arm-02 当前离线（18 分钟前断开）",
          errorDetail: "ECONNRESET: build-arm-02 在上传测试产物前断开中继连接，支持恢复在线后一键重试。",
          summary: "目标机器 build-arm-02 离线导致测试中断，可重试或切换在线机器",
          attempt: 1,
          canRetry: true,
          updatedAt: t - 35_000,
          ts: t - 6 * MINUTE,
        },
        {
          kind: "artifact",
          id: "itm_art_1",
          title: "Web Push 协议校验报告.html",
          artifactKind: "html",
          version: 2,
          bytes: 14_820,
          mime: "text/html",
          state: "active",
          replies: true,
          ts: t - 90_000,
          previewHtml: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family:-apple-system,system-ui,sans-serif;padding:24px;color:#1d1d1c;background:#fbfaf9;line-height:1.6}h1{font-size:20px;margin:0 0 8px}table{width:100%;border-collapse:collapse;margin-top:16px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e6dfd9;font-size:13px}.ok{color:#00684f;font-weight:600}</style></head><body><h1>RFC 8291 / 8292 Web Push 校验报告</h1><p>范围：零明文推送网关与移动端 PWA Service Worker</p><table><thead><tr><th>检查项</th><th>状态</th><th>说明</th></tr></thead><tbody><tr><td>RFC 8291 Appendix A</td><td class="ok">通过</td><td>16B salt + 0x02 定界符校验一致</td></tr><tr><td>VAPID ES256 签名</td><td class="ok">通过</td><td>aud 与 endpoint origin 精确匹配</td></tr><tr><td>零明文负载约束</td><td class="ok">通过</td><td>仅发送固定泛型文案（approval / task）</td></tr></tbody></table></body></html>`,
        },
      ],
    };

    const thread2: ThreadSnapshot = {
      summary: {
        id: "thr_kv_cache",
        title: "排查推理批处理 OOM 与量化精度回退",
        location: {
          machineId: "dev_gpu_box_01",
          machineName: "gpu-box-01",
          runtimeId: "codex",
          runtime: "Codex",
          project: "inference-engine",
          projectId: "prj_inference",
          path: "/srv/ml/inference-engine",
          branch: "fix/kv-cache",
          workspaceMode: "worktree",
          model: "gpt-5.4",
          effort: "high",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 8 * MINUTE,
        badge: "waiting_approval",
        unread: 1,
        messageCount: 5,
        waiting: ["question", "plan"],
        running: false,
        lastPreview: "请确认 KV Cache 量化策略并评审 4 步修复计划",
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_kv_u1",
          md: "batch=64 跑 32k 上下文时 24GB 显存溢出，帮我定位峰值分配并给出不掉精度的修复方案。",
          ts: t - 26 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "assistant",
          id: "itm_kv_a1",
          streaming: false,
          ts: t - 18 * MINUTE,
          md: `在 \`gpu-box-01\` 上抓了 CUDA allocator snapshot，显存峰值出现在 prefill 阶段的临时 FP16 KV buffer 拷贝（单次额外占用 **6.4 GB**）。

| 阶段 | 当前峰值 | 启用 Paged FP8 KV 后 | 预期降幅 |
|---|---:|---:|---:|
| Prefill 32k | 25.1 GB (OOM) | 17.8 GB | -29.1% |
| Decode 128 tok | 19.4 GB | 13.6 GB | -29.9% |

进入修改前需要确认两个偏好，并对下方修复计划做出决定。`,
        },
        {
          kind: "question",
          id: "itm_kv_q1",
          machine: "gpu-box-01",
          runtime: "Codex",
          state: "waiting",
          ts: t - 12 * MINUTE,
          questions: [
            {
              id: "quant_format",
              header: "量化格式",
              prompt: "KV Cache 默认量化策略选择哪一种？",
              multiSelect: false,
              allowOther: true,
              options: [
                { label: "FP8 E4M3（每头动态缩放）", description: "精度损失 < 0.05 perplexity，适配当前 Ada/Hopper 卡", recommended: true },
                { label: "INT8 对称量化", description: "兼容性更广，需额外校准步" },
                { label: "保持 FP16 仅开启分块 Prefill", description: "零精度变化，但吞吐下降约 18%" },
              ],
            },
            {
              id: "bench_targets",
              header: "回归基准",
              prompt: "完成后需要顺便跑哪些验证集？（可多选）",
              multiSelect: true,
              allowOther: true,
              options: [
                { label: "Needle-in-a-Haystack 32k", recommended: true },
                { label: "吞吐与显存峰值压测" },
                { label: "长对话多轮 KV 复用校验" },
              ],
            },
          ],
        },
        {
          kind: "plan_review",
          id: "itm_kv_plan1",
          machine: "gpu-box-01",
          runtime: "Codex",
          title: "分块 Prefill + Paged FP8 KV Cache 修复计划",
          steps: [
            "将 prefill 分块大小固定为 2048 token，移除整段临时 KV 拷贝。",
            "在 paged_attention 内核中接入 FP8 E4M3 缩放因子张量。",
            "补充 24GB 显存上限断言测试，覆盖 batch=64、seq=32768。",
            "记录修复前后吞吐与 P99 首字延迟对比表。",
          ],
          decisions: [
            {
              id: "d1",
              question: "默认 KV 量化回退策略（存在精度 vs 吞吐分歧）",
              options: ["FP8 E4M3 动态缩放（推荐）", "INT8 对称量化", "仅分块 Prefill（保留 FP16）"],
              recommended: "FP8 E4M3 动态缩放（推荐）",
            },
          ],
          // Thread permissionMode is `auto_edit` — NEVER offer `full_access` above ceiling!
          allowedModes: ["read_only", "approval_required", "auto_edit"],
          currentMode: "auto_edit",
          state: "waiting",
          ts: t - 8 * MINUTE,
        },
      ],
    };

    const thread3: ThreadSnapshot = {
      summary: {
        id: "thr_secret_sync",
        title: "配置测试环境 VAPID 签名密钥与推送探活",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "agy",
          runtime: "Antigravity",
          project: "design-tokens",
          projectId: "prj_tokens",
          path: "/Users/demo/work/design-tokens",
          branch: "main",
          workspaceMode: "main",
          model: "gemini-2.5-pro",
          effort: "medium",
          permissionMode: "approval_required",
        },
        updatedAt: t - 22 * MINUTE,
        badge: "waiting_approval",
        unread: 0,
        messageCount: 3,
        waiting: ["secret"],
        running: false,
        lastPreview: "需要提供一次性的 PUSH_GATEWAY_ADMIN_TOKEN 凭据",
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_sec_u1",
          md: "帮我检查 staging 推送网关的健康状态和 VAPID 公钥指纹。",
          ts: t - 25 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "secret",
          id: "itm_sec_1",
          machine: "MacBook Pro",
          runtime: "Antigravity",
          label: "PUSH_GATEWAY_ADMIN_TOKEN",
          reason: "用于向 staging-push.bosun.sh 请求健康探活与公钥指纹校验",
          url: "https://staging-push.bosun.sh/v1/push/vapid-public-key",
          consumer: { kind: "http", host: "staging-push.bosun.sh" },
          login: null,
          ttlHours: 2,
          state: "waiting",
          ts: t - 22 * MINUTE,
        },
      ],
    };

    const thread4: ThreadSnapshot = {
      summary: {
        id: "thr_mobile_tabs",
        title: "移动端安全区域与统一分段控件校准",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "ui/mobile-tabs",
          workspaceMode: "worktree",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 2 * HOUR,
        badge: "new_result",
        unread: 1,
        messageCount: 2,
        waiting: [],
        running: false,
        lastPreview: "已完成 10px/8px 分段轨与 44px 触控热区回归检查",
        links: [{ thread: "thr_web_push", at: t - 2 * HOUR }],
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_mt_u1",
          md: "按设计系统统一手机端所有分段控件圆角，并确认 375px / 390px 下零横向滚动。",
          ts: t - 2 * HOUR - 15 * MINUTE,
          from: "MacBook Pro 桌面端",
        },
        {
          kind: "assistant",
          id: "itm_mt_a1",
          streaming: false,
          ts: t - 2 * HOUR,
          md: "已统一为 `10px` 外轨 `var(--fill-weak)` + `8px` 选中滑块 `var(--surface-strong)`，所有触控项均不小于 `44px` 且完整适配 `env(safe-area-inset-bottom)`。",
        },
      ],
    };

    const childThreadSwVerify: ThreadSnapshot = {
      summary: {
        id: "thr_sub_sw_verify",
        parentThreadId: "thr_web_push",
        title: "校验 Service Worker 通知折叠与深链跳转",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "codex",
          runtime: "Codex",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "feat/web-push",
          workspaceMode: "worktree",
          model: "gpt-5.4",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 30_000,
        badge: "waiting_approval",
        unread: 0,
        messageCount: 4,
        waiting: ["approval"],
        running: true,
        lastPreview: "已验证 3/4 项 Service Worker 通知聚焦路径，等待确认运行通知回归脚本",
      },
      queued: [],
      changedFiles: ["apps/web/public/sw.js"],
      items: [
        {
          kind: "user",
          id: "itm_sw_u1",
          md: "验证 Service Worker 在收到相同 threadId 的多条推送时按 tag 折叠，且点击后聚焦已有 PWA 窗口跳转到 `/thread/:id?item=:item`。",
          ts: t - 5 * MINUTE,
          from: "主控会话派发",
        },
        {
          kind: "tool_run",
          id: "itm_sw_tr1",
          summary: "执行了 2 步 · 全部通过",
          ts: t - 3 * MINUTE,
          steps: [
            {
              id: "sw_st_1",
              kind: "read",
              status: "ok",
              title: "检查 apps/web/public/sw.js notificationclick 逻辑",
              code: "apps/web/public/sw.js",
              duration: "0.2s",
              output: "已确认 matchAll({ type: 'window', includeUncontrolled: true }) 与 client.navigate() 回退链路",
            },
            {
              id: "sw_st_2",
              kind: "shell",
              status: "ok",
              title: "运行通知 tag 去重单元测试",
              code: "bun test apps/web/src/sw-notify.test.ts",
              duration: "1.1s",
              exitCode: 0,
              output: "PASS 4/4 notification collapse & deep-link routing checks",
            },
          ],
        },
        {
          kind: "assistant",
          id: "itm_sw_a1",
          streaming: true,
          run: "run_sw_sub_01",
          ts: t - 42_000,
          md: "已完成 3/4 项校验：同一 `threadId` 的审批推送通过 `tag: bosun:<threadId>` 自动折叠，且深链点击在已有窗口存活时优先 `client.focus()` + `postMessage` 定位目标卡片。\n\n最后一步需批准在当前子会话工作树内运行完整回归脚本以确认边界状态。",
        },
        {
          kind: "approval",
          id: "itm_sw_ap_1",
          requestId: "req_sw_child_01",
          bindDigest: "sha256:subsw0194ab",
          type: "command",
          who: "Codex · MacBook Pro (子会话)",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "bun test apps/web/src/sw-notify.test.ts --bail",
          commandComplete: true,
          reason: "在子会话隔离工作树内执行完整 Service Worker 深链回归测试",
          state: "pending",
          ts: t - 30_000,
        },
      ],
    };

    const childThreadCorsCheck: ThreadSnapshot = {
      summary: {
        id: "thr_sub_cors_check",
        parentThreadId: "thr_web_push",
        title: "检查 CORS 白名单对 cookie 凭证的预检响应",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "feat/web-push",
          workspaceMode: "worktree",
          model: "claude-sonnet-4-6",
          effort: "low",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 7 * MINUTE,
        badge: null,
        unread: 0,
        messageCount: 3,
        waiting: [],
        running: false,
        lastPreview: "已确认 Access-Control-Allow-Credentials 与精确 Origin 匹配，未允许通配符 *",
        result: { summary: "带凭证的请求只对登记过的 Origin 放行，没有使用通配符，不需要改代码。", ts: t - 7 * MINUTE },
      },
      queued: [],
      changedFiles: ["apps/api/src/accounts.ts"],
      items: [
        {
          kind: "user",
          id: "itm_cors_u1",
          md: "核对 `apps/api/src/accounts.ts` 中 `OPTIONS` 预检响应头，确认仅放行显式白名单 Origin 且正确返回 `Vary: Origin`。",
          ts: t - 9 * MINUTE,
          from: "主控会话派发",
        },
        {
          kind: "tool_run",
          id: "itm_cors_tr1",
          summary: "执行了 1 步 · 全部通过",
          ts: t - 8 * MINUTE,
          steps: [
            {
              id: "cors_st_1",
              kind: "shell",
              status: "ok",
              title: "运行 CORS 预检与 Origin 拒绝断言",
              code: "bun test apps/api/src/web-origin.test.ts",
              duration: "0.7s",
              exitCode: 0,
              output: "PASS 6/6 strict origin allowlist assertions",
            },
          ],
        },
        {
          kind: "assistant",
          id: "itm_cors_a1",
          streaming: false,
          ts: t - 7 * MINUTE,
          md: "全部 6 项 CORS 预检断言已通过：\n- 携带凭证请求严格回显已登记的精确 Origin，不返回通配符 `*`\n- 未登记 Origin 直接返回 `403` 且不附带 `Access-Control-Allow-Origin`\n- 响应头已包含 `Vary: Origin`",
        },
        {
          kind: "thread_result",
          id: "itm_result",
          ts: t - 7 * MINUTE,
          md: "带凭证的请求只对登记过的 Origin 放行，没有使用通配符，不需要改代码。",
        },
      ],
    };

    this.threadsMap.set(thread1.summary.id, thread1);
    this.threadsMap.set(thread2.summary.id, thread2);
    this.threadsMap.set(thread3.summary.id, thread3);
    this.threadsMap.set(thread4.summary.id, thread4);
    this.threadsMap.set(childThreadSwVerify.summary.id, childThreadSwVerify);
    this.threadsMap.set(childThreadCorsCheck.summary.id, childThreadCorsCheck);

    // Additional cross-machine subtasks visible on TasksTab grouped by parent thread:
    this.extraSubtasks = [
      {
        kind: "subtask",
        id: "sub_wait_approval",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "采集 Triton FP8 内核基准延迟与显存峰值曲线",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Codex",
        permissionMode: "approval_required",
        state: "waiting_approval",
        phase: "blocked",
        currentAction: "等待一次确认后在 gpu-box-01 执行压测命令",
        dependsOn: ["分块 Prefill 补丁"],
        progress: { completed: 1, total: 3 },
        blockingReason: "需要确认执行 benchmark 脚本（超出文件编辑范围的命令操作）",
        summary: "请求执行 python3 bench/fp8_kv_bench.py --batch 64",
        pendingPrompt: "需要批准在 gpu-box-01 运行显存压测脚本",
        attempt: 1,
        updatedAt: t - 3 * MINUTE,
        ts: t - 10 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_kv_running_normal",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "重构 Prefill 分块内存复用器",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "running",
        phase: "building",
        currentAction: "已受信跨机器自动执行中 · 正在修改 kernels/prefill_chunk.cu",
        progress: { completed: 2, total: 3 },
        summary: "受信机器 gpu-box-01 自动执行中（0 次额外审批）",
        attempt: 1,
        updatedAt: t - 55_000,
        ts: t - 9 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_wait_input",
        parentThreadId: "thr_mobile_tabs",
        parentThreadTitle: "移动端安全区域与统一分段控件校准",
        title: "核对 iOS Safari 地址栏折叠时的底部留白",
        machineId: "dev_macbook_pro",
        machine: "MacBook Pro",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "waiting_input",
        phase: "blocked",
        currentAction: "等待你确认紧凑屏密度策略",
        progress: { completed: 2, total: 3 },
        blockingReason: "等待确认 iPhone SE (375×667) 底部栏高度",
        summary: "等待确认是否同时兼容 iPhone SE (375×667) 紧凑密度",
        pendingPrompt: "是否把 iPhone SE 下的底部栏高度收紧到 52px？",
        attempt: 1,
        updatedAt: t - 6 * MINUTE,
        ts: t - 15 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_failed_demo",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "校验旧版 CUDA 12.1 回退路径",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "failed",
        phase: "failed",
        currentAction: "编译回退目标失败",
        dependsOn: ["重构 Prefill 分块内存复用器"],
        progress: { completed: 1, total: 2 },
        errorDetail: "目标环境未安装 nvcc 12.1 工具链（退出码 127），可切换至 CUDA 12.4 重试。",
        summary: "目标环境未安装 nvcc 12.1 工具链，已跳过旧版兼容编译",
        attempt: 1,
        canRetry: true,
        updatedAt: t - 8 * MINUTE,
        ts: t - 55 * MINUTE,
      },
    ];
  }

  private emit(event: DataEvent): void {
    this.mover.threadsChanged();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private recomputeSummary(snap: ThreadSnapshot): void {
    markTurns(snap.items);
    const waiting = new Set<ThreadSummary["waiting"][number]>();
    for (const item of snap.items) {
      if (item.kind === "approval" && item.state === "pending") waiting.add("approval");
      if (item.kind === "question" && item.state === "waiting") waiting.add("question");
      if (item.kind === "plan_review" && item.state === "waiting") waiting.add("plan");
      if (item.kind === "secret" && item.state === "waiting") waiting.add("secret");
    }
    snap.summary.waiting = [...waiting];
    snap.summary.messageCount = snap.items.length;
    if (snap.summary.waiting.length > 0) {
      snap.summary.badge = "waiting_approval";
    } else if (snap.summary.running) {
      snap.summary.badge = "running";
    } else if (snap.summary.unread > 0) {
      snap.summary.badge = "new_result";
    } else {
      snap.summary.badge = null;
    }
  }

  connection(): ConnectionState {
    return "connected";
  }

  machines(): Machine[] {
    return this.machinesList;
  }

  private replacements: MachineReplacementMap = new Map();

  machineReplacements(): MachineReplacementMap {
    return this.replacements;
  }

  canReplaceMachines(): boolean {
    return true;
  }

  async replaceMachines(changes: ReplacementChanges): Promise<void> {
    this.replacements = new Map([...this.replacements, ...stampReplacements(changes, this.replacements, Date.now())]);
    this.emit({ type: "machines" });
  }

  threads(): ThreadSummary[] {
    return [...this.mover.chains().heads]
      .sort(
        (a, b) =>
          Number(Boolean(a.parentThreadId)) - Number(Boolean(b.parentThreadId)) ||
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
          b.updatedAt - a.updatedAt,
      );
  }

  thread(threadId: ThreadId): ThreadSnapshot | undefined {
    const snap = this.threadsMap.get(threadId);
    if (!snap) return undefined;
    return {
      ...snap,
      summary: { ...snap.summary, location: { ...snap.summary.location }, waiting: [...snap.summary.waiting] },
      items: [...snap.items],
      queued: [...snap.queued],
    };
  }

  incomingTasks(): IncomingTask[] {
    return this.incomingTasksList.map(t => (t.expiresAt <= this.now() ? { ...t, state: "expired" as const } : t)).filter(t => t.state === "pending");
  }

  /** Another machine asks to run a task here. */
  offerIncomingTask(task: IncomingTask): void {
    this.incomingTasksList = [...this.incomingTasksList, task];
    this.emit({ type: "threads" });
  }

  async decideIncomingTask(id: string, decision: IncomingTaskDecision): Promise<IncomingTaskOutcome> {
    const task = this.incomingTasks().find(t => t.id === id);
    assertIncomingDecision(task, decision, this.connection() === "connected");
    const state = decision === "accept" ? "accepted" : "declined";
    this.incomingTasksList = this.incomingTasksList.map(t => (t.id === id ? { ...t, state } : t));
    this.emit({ type: "threads" });
    return {};
  }

  async workspaceDiff(_threadId: ThreadId, file: WorkspaceChange): Promise<WorkspaceFileDiff> {
    const text = file.path.endsWith("tag-filter.ts") ? TAG_FILTER_DIFF : "";
    return { ...readWorkspaceDiff({ diff: text }, file), truncated: text !== "" };
  }

  attentionItems(): AttentionItem[] {
    const out: AttentionItem[] = [...this.incomingTasks().map(incomingTaskAttention), ...stageAttention(this)];
    for (const snap of this.threadsMap.values()) {
      if (isThreadHandedOver(snap.summary)) continue;
      for (const item of snap.items) {
        if (item.kind === "approval" && item.state === "pending") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "approval",
            itemId: item.id,
            title: item.command,
            subtitle: item.reason,
            ts: item.ts,
          });
        } else if (item.kind === "question" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "question",
            itemId: item.id,
            title: item.questions[0]?.prompt ?? "待回答提问",
            subtitle: `${item.questions.length} 个待回答问题`,
            ts: item.ts,
          });
        } else if (item.kind === "plan_review" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "plan",
            itemId: item.id,
            title: item.title,
            subtitle: `${item.steps.length} 步计划待评审`,
            ts: item.ts,
          });
        } else if (item.kind === "secret" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "secret",
            itemId: item.id,
            title: `需要密钥：${item.label}`,
            subtitle: item.reason,
            ts: item.ts,
          });
        }
      }
    }
    return out.sort((a, b) => b.ts - a.ts);
  }

  subtasks(): SubtaskItem[] {
    const fromThreads: SubtaskItem[] = [];
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "subtask") fromThreads.push(item);
      }
    }
    return [...fromThreads, ...this.extraSubtasks].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  usageCalendar({ machineId, runtime }: Omit<UsageFilter, "range">): UsageCalendarDay[] {
    const sum = (values: Partial<Record<RuntimeLabel, number>> = {}) => Object.values(values).reduce((a, b) => a + b, 0);
    // Older days repeat the last ones, with some days off.
    const recent = makeDemoBuckets("90d", this.now(), machineId, runtime);
    return Array.from({ length: 280 }, (_, back) => back).filter(back => back % 7 < 5 || back % 4 === 0).map(back => {
      const bucket = recent[recent.length - 1 - (back % recent.length)]!;
      return {
        day: new Date(this.now() - back * DAY).toISOString().slice(0, 10), tokens: sum(bucket.byRuntimeTokens),
        requests: sum(bucket.byRuntimeRequests), costUsd: sum(bucket.byRuntimeCost), unpriced: 0, partial: false,
      };
    });
  }

  usage(filter: UsageFilter): UsageSnapshot {
    const t = this.now();
    const buckets = makeDemoBuckets(filter.range, t, filter.machineId, filter.runtime);

    let totalCostUsd = 0;
    let totalTokens = 0;
    const runtimeTotals = new Map<RuntimeLabel, { cost: number; tokens: number }>();

    for (const bucket of buckets) {
      for (const [rt, cost] of Object.entries(bucket.byRuntimeCost) as [RuntimeLabel, number][]) {
        totalCostUsd += cost;
        const cur = runtimeTotals.get(rt) ?? { cost: 0, tokens: 0 };
        cur.cost += cost;
        runtimeTotals.set(rt, cur);
      }
      for (const [rt, toks] of Object.entries(bucket.byRuntimeTokens) as [RuntimeLabel, number][]) {
        totalTokens += toks;
        const cur = runtimeTotals.get(rt) ?? { cost: 0, tokens: 0 };
        cur.tokens += toks;
        runtimeTotals.set(rt, cur);
      }
    }

    // Calibrate default 30d unfiltered headline to an authentic realistic figure (~US$946.42)
    if (filter.range === "30d" && !filter.machineId && !filter.runtime && totalCostUsd > 0) {
      const scale = 946.42 / totalCostUsd;
      for (const bucket of buckets) {
        for (const rt of Object.keys(bucket.byRuntimeCost) as RuntimeLabel[]) {
          bucket.byRuntimeCost[rt] = Number(((bucket.byRuntimeCost[rt] ?? 0) * scale).toFixed(2));
          bucket.byRuntimeTokens[rt] = Math.round((bucket.byRuntimeTokens[rt] ?? 0) * scale);
        }
      }
      totalCostUsd = 946.42;
      totalTokens = Math.round(totalTokens * scale);
      for (const [rt, entry] of runtimeTotals.entries()) {
        runtimeTotals.set(rt, { cost: entry.cost * scale, tokens: Math.round(entry.tokens * scale) });
      }
    }

    const activeRuntimes = (["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]).filter(
      rt => !filter.runtime || filter.runtime === rt,
    );

    const claude = runtimeTotals.get("Claude Code") ?? { cost: 0, tokens: 0 };
    const codex = runtimeTotals.get("Codex") ?? { cost: 0, tokens: 0 };
    const agy = runtimeTotals.get("Antigravity") ?? { cost: 0, tokens: 0 };

    const rawModels: { model: string; runtime: RuntimeLabel; costUsd: number; tokens: number }[] = ([
      { model: "claude-sonnet-4-6", runtime: "Claude Code" as RuntimeLabel, costUsd: claude.cost * 0.68, tokens: Math.round(claude.tokens * 0.72) },
      { model: "gpt-5.4", runtime: "Codex" as RuntimeLabel, costUsd: codex.cost * 0.82, tokens: Math.round(codex.tokens * 0.78) },
      { model: "claude-opus-4-6", runtime: "Claude Code" as RuntimeLabel, costUsd: claude.cost * 0.32, tokens: Math.round(claude.tokens * 0.28) },
      { model: "gemini-2.5-pro", runtime: "Antigravity" as RuntimeLabel, costUsd: agy.cost, tokens: agy.tokens },
      { model: "gpt-5.4-mini", runtime: "Codex" as RuntimeLabel, costUsd: codex.cost * 0.18, tokens: Math.round(codex.tokens * 0.22) },
    ]).filter(m => m.costUsd > 0 || m.tokens > 0);

    const models: UsageModelRow[] = rawModels
      .map(m => ({
        ...m,
        costUsd: Number(m.costUsd.toFixed(2)),
        shareCost: totalCostUsd > 0 ? m.costUsd / totalCostUsd : 0,
        shareTokens: totalTokens > 0 ? m.tokens / totalTokens : 0,
      }))
      .sort((a, b) => b.costUsd - a.costUsd);

    const allLimits: QuotaLimitItem[] = [
      {
        id: "lim_codex_5h",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "codex",
        runtime: "Codex",
        windowLabel: "5 小时窗口",
        kind: "percent",
        remainingPct: 12,
        pacePct: 38,
        limited: false,
        resetAt: t + HOUR + 42 * MINUTE,
      },
      {
        id: "lim_agy_weekly",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "agy",
        runtime: "Antigravity",
        windowLabel: "周额度",
        kind: "percent",
        remainingPct: 41,
        pacePct: 52,
        limited: false,
        resetAt: t + 3 * DAY + 14 * HOUR,
      },
      {
        id: "lim_claude_5h",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "claude",
        runtime: "Claude Code",
        windowLabel: "5 小时窗口",
        kind: "percent",
        remainingPct: 68,
        pacePct: 50,
        limited: false,
        resetAt: t + 2 * HOUR + 35 * MINUTE,
      },
      {
        id: "lim_opencode_tokens",
        machineId: "dev_gpu_box_01",
        machineName: "gpu-box-01",
        runtimeId: "opencode",
        runtime: "OpenCode",
        windowLabel: "今日输入",
        kind: "tokens",
        tokenCount: 72513,
        tokenPeriodLabel: "今日",
      },
      {
        id: "lim_custom_relay",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "custom",
        runtime: "自定义中转站",
        windowLabel: "账户余额",
        kind: "balance",
        balanceUsd: 42.8,
      },
    ];

    const filteredLimits = allLimits
      .filter(l => (!filter.machineId || l.machineId === filter.machineId) && (!filter.runtime || l.runtime === filter.runtime))
      .sort((a, b) => {
        const aWarn = a.kind === "percent" && (a.limited || (a.remainingPct ?? 100) <= 15) ? 0 : a.kind === "percent" ? 1 : 2;
        const bWarn = b.kind === "percent" && (b.limited || (b.remainingPct ?? 100) <= 15) ? 0 : b.kind === "percent" ? 1 : 2;
        if (aWarn !== bWarn) return aWarn - bWarn;
        return (a.remainingPct ?? 100) - (b.remainingPct ?? 100);
      });

    const sessions = filter.range === "24h" ? 18 : filter.range === "7d" ? 84 : filter.range === "90d" ? 688 : 241;
    const cacheRead = Math.round(totalTokens * 0.69);
    const cacheWrite = Math.round(totalTokens * 0.08);
    const output = Math.round(totalTokens * 0.14);
    const uncachedInput = Math.max(0, totalTokens - cacheRead - cacheWrite - output);
    const costOf = (share: number) => totalCostUsd * share;

    return {
      range: filter.range,
      sessions: filter.machineId ? Math.max(1, Math.round(sessions * 0.58)) : sessions,
      activeRuntimes,
      totalCostUsd: Number(totalCostUsd.toFixed(2)),
      totalTokens,
      tokenSplit: {
        cacheRead,
        cacheWrite,
        output,
        uncachedInput,
        cacheSavingsUsd: Number((totalCostUsd * 0.41).toFixed(2)),
      },
      tokenCosts: { uncachedInput: costOf(0.09), cacheRead: costOf(0.17), cacheWrite: costOf(0.1), output: costOf(0.64), other: 0 },
      buckets,
      models,
      requests: buckets.reduce((sum, b) => sum + Object.values(b.byRuntimeRequests ?? {}).reduce((x, y) => x + y, 0), 0),
      requestsByRuntime: Object.fromEntries(activeRuntimes.map(rt => [rt, buckets.reduce((sum, b) => sum + (b.byRuntimeRequests?.[rt] ?? 0), 0)])),
      ...(claude.cost > 0 && { fastExtraByRuntime: { "Claude Code": claude.cost * 0.07 } }),
      machineRows: [["dev_macbook_pro", 0.64], ["dev_gpu_box_01", 0.36]].flatMap(([id, share]) => {
        const machine = this.machinesList.find(m => m.id === id && (!filter.machineId || filter.machineId === id));
        const part = filter.machineId ? 1 : share as number;
        return machine ? [{
          machineId: machine.id, name: machine.name, runtimes: activeRuntimes,
          costUsd: totalCostUsd * part, tokens: Math.round(totalTokens * part), partial: false,
        }] : [];
      }),
      limits: filteredLimits,
      consent: usageConsentRequests(this.machinesList, filter),
      capabilities: {
        ranges: ["24h", "7d", "30d", "90d"],
        machineFilter: true,
        tokenSplitAvailable: true,
        cacheWriteAvailable: true,
        cacheSavingsAvailable: true,
      },
    };
  }

  private readonly login = demoLoginMethods(() => this.emit({ type: "devices" }));
  readonly loginMethods: LoginMethodsPort = this.login.port;

  account(): AccountProfile {
    return profileOf(this.login.list());
  }

  devices(): DeviceRosterItem[] {
    return this.devicesList;
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private getThreadOrThrow(threadId: ThreadId): ThreadSnapshot {
    const snap = this.threadsMap.get(threadId);
    if (!snap) throw new Error(`Unknown thread: ${threadId}`);
    return snap;
  }

  readonly sendsFiles = true;

  async uploadAttachment(_threadId: ThreadId, _attachment: PendingAttachment, { onProgress }: UploadOptions = {}): Promise<void> {
    onProgress?.(0.5);
  }

  async sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply): Promise<void> {
    await this.mover.deliver(threadId, target => this.receive(target, text, attachments, target === threadId ? answers : undefined));
  }

  private async receive(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const ts = this.now();
    if (this.machinesList.find(m => m.id === snap.summary.location.machineId)?.online === false) {
      const message = { id: `cmd_${ts.toString(36)}_${this.waitingMessages(threadId).length}`, text, files: attachments?.length ?? 0, sentAt: ts, ...(answers ? { answers } : {}) };
      this.waiting.set(threadId, [...this.waitingMessages(threadId), message]);
      this.emit({ type: "thread", threadId });
      return;
    }
    snap.items.push({
      kind: "user",
      id: `itm_u_${ts.toString(36)}`,
      md: text,
      ts,
      from: "这台设备",
      ...(answers ? { answers } : {}),
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
              ...(a.previewUrl ? { previewUrl: a.previewUrl } : {}),
              ...(a.pastedText ? { pastedText: true } : {}),
            })),
          }
        : {}),
    });
    settleFollowUps(snap.items, snap.queued);
    snap.summary.running = true;
    snap.summary.updatedAt = ts;
    snap.summary.unread = 0;
    snap.summary.lastPreview = text.slice(0, 60);

    const requestsPlan = /^\/plan\b/i.test(text.trim()) || /制定计划|先出计划|给一个计划/.test(text);
    const replyId = `itm_a_${(ts + 1).toString(36)}`;
    const assistantItem: TimelineItem = {
      kind: "assistant",
      id: replyId,
      md: requestsPlan
        ? "已按你的要求整理简短可编辑计划，确认一次后将在授权范围内连续执行："
        : "已收到指令，正在当前工作区按 Auto 模式直接执行…",
      streaming: true,
      ts: ts + 50,
    };
    snap.items.push(assistantItem);
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });

    const timer = setTimeout(() => {
      const current = this.threadsMap.get(threadId);
      if (!current) return;
      const item = current.items.find(i => i.id === replyId);
      if (item && item.kind === "assistant" && item.streaming) {
        if (requestsPlan) {
          item.md = "已整理精简执行计划，你可以直接编辑步骤或提出修改意见；点击「确认并执行」后将在当前授权范围内连续推进。";
          item.streaming = false;
          const mode = current.summary.location.permissionMode;
          const allowedModes: PermissionMode[] =
            mode === "read_only" ? ["read_only"]
            : mode === "approval_required" ? ["read_only", "approval_required"]
            : mode === "auto_edit" ? ["read_only", "approval_required", "auto_edit"]
            : ["read_only", "approval_required", "auto_edit", "full_access"];
          current.items.push({
            kind: "plan_review",
            id: `itm_plan_${this.now().toString(36)}`,
            machine: current.summary.location.machineName,
            runtime: current.summary.location.runtime,
            title: text.replace(/^\/plan\s*/i, "").trim().slice(0, 48) || "可执行计划",
            steps: [
              "梳理目标文件与调用链，定位核心改动边界。",
              "在当前工作区内按 Auto 模式完成代码修改与单测补充。",
              "运行测试与类型检查，汇总改动与验证结果。",
            ],
            allowedModes,
            currentMode: mode,
            state: "waiting",
            ts: this.now(),
          });
        } else {
          item.md = `已按「${PERMISSION_MODE_META[current.summary.location.permissionMode].shortLabel}」直接执行你的任务${attachments?.length ? `（含 ${attachments.length} 个附件）` : ""}：\n\n> ${text.slice(0, 120)}\n\n常规工作区编辑无需逐文件弹窗确认，已完成本轮处理。`;
          item.streaming = false;
        }
        current.summary.running = false;
        current.summary.updatedAt = this.now();
        this.recomputeSummary(current);
        this.emit({ type: "thread", threadId });
        this.emit({ type: "threads" });
      }
    }, 350);
    this.streamTimers.push(timer);
  }

  async steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[], answers?: QuestionReply): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const ts = this.now();
    snap.items.push({
      kind: "user",
      id: `itm_steer_${ts.toString(36)}`,
      md: text,
      steer: true,
      ts,
      from: "插话 · 这台设备",
      ...(answers ? { answers } : {}),
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
              ...(a.previewUrl ? { previewUrl: a.previewUrl } : {}),
            })),
          }
        : {}),
    });
    if (answers) settleFollowUps(snap.items, snap.queued);
    snap.summary.updatedAt = ts;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.queued.push({
      id: `q_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text,
      createdAt: this.now(),
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
            })),
          }
        : {}),
    });
    this.emit({ type: "thread", threadId });
  }

  async editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const entry = snap.queued.find(q => q.id === queuedId);
    if (entry) {
      entry.text = text;
      this.emit({ type: "thread", threadId });
    }
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.queued = snap.queued.filter(q => q.id !== queuedId);
    this.emit({ type: "thread", threadId });
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.running = false;
    for (const item of snap.items) {
      if (item.kind === "assistant" && item.streaming) {
        item.streaming = false;
        item.interrupted = true;
      }
    }
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find((i): i is ApprovalItem => i.kind === "approval" && i.id === itemId);
    if (!item) throw new Error(`Unknown approval item: ${itemId}`);

    const at = this.now();
    const payload = new TextEncoder().encode(`bosun.demo.approve:${threadId}:${item.requestId}:${item.bindDigest}:${decision}:${at}`);
    const sig = b64u(ed25519Sign(this.signingDevice.sign.seed, payload));
    this.signedApprovalLog.push({ threadId, itemId, decision, sig });

    const receipt: ApprovalReceipt = {
      decision,
      by: "当前 Web 设备",
      at,
      signaturePreview: sig.slice(0, 12),
      ...(feedback ? { feedback } : {}),
      ...(decision === "approve_session" || decision === "approve_project" || decision === "approve_machine" ? { rule: `exact_${item.requestId}` } : {}),
    };

    item.state = decision === "cancel" ? "cancelled" : decision === "decline" ? "declined" : "approved";
    item.receipt = receipt;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
    return receipt;
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "question" && i.id === itemId);
    if (!item || item.kind !== "question") return;
    if (item.followUp && answer) {
      const answers = { question: questionRecord(item), questions: item.questions.map(({ id, header, prompt }) => ({ id, header, prompt })), answer };
      return sendFollowUpReply(this, threadId, snap.summary.running, followUpReply(item, answer), answers);
    }
    const at = this.now();
    item.resolvedAt = at;
    item.state = answer === null ? "skipped" : "answered";
    if (answer !== null) item.answer = answer;
    item.resolution = answer === null
      ? `已跳过 · ${formatClock(at)}`
      : `已由当前 Web 设备回答 · ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "plan_review" && i.id === itemId);
    if (!item || item.kind !== "plan_review") return;
    const at = this.now();
    if (decision.start) {
      if (!item.allowedModes.includes(decision.mode)) {
        throw new Error("所选模式超出线程权限上限");
      }
      if (decision.steps && decision.steps.length > 0) {
        item.steps = decision.steps.map(s => s.trim()).filter(Boolean);
      }
      if (decision.decisions && item.decisions) {
        for (const d of item.decisions) {
          const picked = decision.decisions[d.id];
          if (picked !== undefined) {
            d.chosen = picked;
          }
        }
      }
      item.state = "approved";
      item.chosenMode = decision.mode;
      item.continuousAutoRun = true;
      item.stepStates = item.steps.map((_, idx) => (idx === 0 ? "running" : "pending"));
      item.resolution = `已一次确认 · 按「${PERMISSION_MODE_META[decision.mode].shortLabel}」连续执行（0 次逐步弹窗）· ${formatClock(at)}`;
      snap.summary.running = true;
      const timer = setTimeout(() => {
        const cur = this.threadsMap.get(threadId);
        if (!cur) return;
        const plan = cur.items.find(i => i.kind === "plan_review" && i.id === itemId);
        if (plan && plan.kind === "plan_review" && plan.state === "approved") {
          plan.stepStates = plan.steps.map(() => "done");
          plan.resolution = `已连续完成全部 ${plan.steps.length} 步（仅确认 1 次，0 次中途弹窗）· ${formatClock(this.now())}`;
          cur.summary.running = false;
          cur.summary.updatedAt = this.now();
          this.recomputeSummary(cur);
          this.emit({ type: "thread", threadId });
          this.emit({ type: "threads" });
        }
      }, 450);
      this.streamTimers.push(timer);
    } else {
      item.state = "declined";
      item.feedback = decision.feedback;
      item.resolution = `已发回重拟：${decision.feedback} · ${formatClock(at)}`;
    }
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "secret" && i.id === itemId);
    if (!item || item.kind !== "secret") return;
    // Never retain or log secret plaintext; digest only to simulate sealing to target machine.
    const tmp = new TextEncoder().encode(value);
    sha256(tmp).fill(0);
    tmp.fill(0);

    const at = this.now();
    item.state = "saved";
    item.deliveredMode = delivery;
    if (delivery !== "runtime_login") item.deleteAt = at + item.ttlHours * 60 * MINUTE;
    const modeLabel = delivery === "use" ? "HTTP 代理使用（Agent 不可见）" : delivery === "runtime_login" ? "运行时登录" : "0600 临时文件";
    item.resolution = `已加密送达 ${item.machine}（${modeLabel}）· ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async declineSecret(threadId: ThreadId, itemId: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "secret" && i.id === itemId);
    if (!item || item.kind !== "secret") return;
    const at = this.now();
    item.state = "declined";
    item.resolution = `已拒绝提供 · ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async deleteSecret(threadId: ThreadId, itemId: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "secret" && i.id === itemId);
    if (item?.kind !== "secret" || item.state !== "saved") return;
    item.state = "deleted";
    delete item.resolution;
    this.emit({ type: "thread", threadId });
  }

  private findSubtask(subtaskId: string): SubtaskItem | undefined {
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "subtask" && item.id === subtaskId) return item;
      }
    }
    return this.extraSubtasks.find(s => s.id === subtaskId);
  }

  async replyToSubtask(subtaskId: string, text: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = "running";
    task.summary = `已收到回复：${text.slice(0, 80)}`;
    delete task.pendingPrompt;
    delete task.question;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = decision === "approve_once" ? "running" : "cancelled";
    task.summary = decision === "approve_once" ? "已签名批准，正在继续执行" : "已拒绝并终止该子任务";
    delete task.pendingPrompt;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async cancelSubtask(subtaskId: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = "cancelled";
    task.phase = "cancelled";
    task.currentAction = "已手动停止";
    task.summary = "已手动停止子任务";
    task.canRetry = true;
    delete task.pendingPrompt;
    delete task.blockingReason;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async retrySubtask(subtaskId: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    if (task.machineOnline === false) {
      task.blockingReason = `目标机器 ${task.machine} 仍离线，请先检查连接后再重试`;
      task.updatedAt = this.now();
      this.emit({ type: "subtasks" });
      this.emit({ type: "thread", threadId: task.parentThreadId });
      return;
    }
    task.attempt = (task.attempt ?? 1) + 1;
    task.state = "running";
    task.phase = "building";
    task.currentAction = `正在执行第 ${task.attempt} 次尝试…`;
    task.summary = `已重新派发第 ${task.attempt} 次尝试（${task.machine} · ${task.runtime}）`;
    delete task.errorDetail;
    delete task.blockingReason;
    task.canRetry = false;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async integrateSubtask(subtaskId: string, decision: SubtaskIntegrationDecision): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    const command = integrateCommand(task, decision);
    if (command.op !== "task_integrate") return;
    if (command.action === "start") {
      delete task.held;
      task.state = "running";
      task.summary = "正在从合并后的代码开始";
    } else if (command.action === "merge") {
      task.integration = { ...task.integration!, state: "merged", merged: command.head };
    } else {
      task.integration = { ...task.integration!, state: "returned" };
      task.state = "running";
      task.summary = `正在按你的意见修改：${command.reason.slice(0, 80)}`;
      delete task.resultSummary;
    }
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  stageLevel(threadId: ThreadId): StageLevel | undefined {
    return stageLevelOf(this, threadId);
  }

  async setStageLevel(threadId: ThreadId, level: StageLevel): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.stages = level;
    for (const item of snap.items) if (item.kind === "subtask" && item.integration) item.integration.level = level;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
    this.emit({ type: "subtasks" });
  }

  async browseFolders(machineId: MachineId, navigation?: FolderNavigation): Promise<ProjectFolders> {
    this.onlineMachine(machineId);
    let path: string[] = [];
    if (navigation) {
      const page = this.folderPages.get(navigation.folder);
      if (!page || page.machineId !== machineId) throw new ProtocolError("unknown_candidate", "文件夹列表已过期");
      const child = "child" in navigation ? DEMO_FOLDERS[page.path.join("/")]?.[navigation.child] : undefined;
      if (!child) throw new ProtocolError("unknown_candidate", "文件夹列表已过期");
      path = [...page.path, child];
    }
    const folder = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
    this.folderPages.set(folder, { machineId, path });
    return { folder, names: [...(DEMO_FOLDERS[path.join("/")] ?? [])], more: false, canAdd: path.length > 0 };
  }

  private onlineMachine(machineId: MachineId): Machine {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (!machine?.online) throw new ProtocolError("offline", "机器离线");
    return machine;
  }

  private openFolder(machineId: MachineId, folder: string): string[] {
    const page = this.folderPages.get(folder);
    if (!page || page.machineId !== machineId) throw new ProtocolError("unknown_candidate", "文件夹列表已过期");
    return page.path;
  }

  private registerProject(machineId: MachineId, project: Omit<ProjectInfo, "id">): string {
    const machine = this.onlineMachine(machineId);
    const known = machine.projects.find(p => p.path === project.path);
    if (known) return known.id;
    const id = `prj_demo_${machine.projects.length + 1}_${this.now().toString(36)}`;
    this.machinesList = this.machinesList.map(m =>
      m === machine ? { ...m, projects: [...m.projects, { id, ...project }] } : m,
    );
    this.emit({ type: "machines" });
    return id;
  }

  async addFolder(machineId: MachineId, folder: string): Promise<string> {
    const path = this.openFolder(machineId, folder);
    return this.registerProject(machineId, { name: path.at(-1)!, path: `~/${path.join("/")}` });
  }

  async addDiscovered(machineId: MachineId, candidate: string): Promise<string> {
    const found = this.onlineMachine(machineId).discovered?.find(d => d.candidate === candidate);
    if (!found) throw new ProtocolError("unknown_candidate", "找不到这个目录");
    const { name, path, remote, branch } = found;
    const id = this.registerProject(machineId, { name, path, ...(remote ? { remote } : {}), ...(branch ? { branch } : {}) });
    this.machinesList = this.machinesList.map(m =>
      m.id === machineId ? { ...m, discovered: m.discovered!.filter(d => d.candidate !== candidate) } : m,
    );
    this.emit({ type: "machines" });
    return id;
  }

  async cloneProject(machineId: MachineId, { folder, remote, name }: CloneProjectInput): Promise<string> {
    const path = this.openFolder(machineId, folder);
    const repository = parseCloneAddress(remote)?.repository;
    return this.registerProject(machineId, {
      name,
      path: ["~", ...path, name].join("/"),
      ...(repository ? { remote: repository } : {}),
      branch: "main",
    });
  }

  waitingMessages(threadId: ThreadId): WaitingMessage[] {
    return this.waiting.get(threadId) ?? [];
  }

  async dismissWaitingMessage(threadId: ThreadId, id: string): Promise<void> {
    this.waiting.set(threadId, this.waitingMessages(threadId).filter(w => w.id !== id));
    this.emit({ type: "thread", threadId });
  }

  async createThread(input: CreateThreadInput): Promise<ThreadId> {
    const machine = this.machinesList.find(m => m.id === input.machineId) ?? this.machinesList[0]!;
    const project = machine.projects.find(p => p.id === input.projectId);
    const meta = runtimeMeta(input.runtimeId);
    const ts = this.now();
    const id = input.id?.thread ?? `thr_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const title = input.title || input.text.trim().split("\n")[0]?.slice(0, 48) || "新建对话";

    const effectiveMode = startingMode(machine, input.runtimeId, input.permissionMode);

    const snap: ThreadSnapshot = {
      summary: {
        id,
        ...(input.role ? { role: input.role } : {}),
        ...(input.home ? { homeThreadId: input.home } : {}),
        ...(input.links?.length ? { links: input.links.map(thread => ({ thread, at: ts })) } : {}),
        ...(input.continues ? { continues: input.continues.thread } : {}),
        ...(input.context ? { context: input.context } : {}),
        ...(input.brief ? { brief: { ...input.brief, rev: 1, ts } } : {}),
        ...(input.ticket ? { ticketId: input.ticket } : {}),
        ...(input.tickets ? { tickets: input.tickets } : {}),
        createdAt: ts,
        title,
        location: {
          machineId: machine.id,
          machineName: machine.name,
          runtimeId: input.runtimeId,
          runtime: meta.label,
          project: input.workspaceMode === "scratch" ? "临时目录" : project?.name ?? machine.projects[0]?.name ?? "未选择项目",
          ...(project ? { projectId: project.id } : {}),
          path: input.workspaceMode === "scratch" ? "" : project?.path ?? "",
          branch: input.workspaceMode === "worktree" ? `worktree/${id.slice(-4)}` : project?.branch ?? "main",
          workspaceMode: input.workspaceMode,
          model: input.model ?? "",
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.fast ? { fast: true } : {}),
          permissionMode: effectiveMode,
        },
        updatedAt: ts,
        badge: input.text.trim() ? "running" : null,
        unread: 0,
        messageCount: 1,
        waiting: [],
        running: false,
        lastPreview: title,
      },
      items: [],
      queued: [],
    };
    this.threadsMap.set(id, snap);
    this.emit({ type: "threads" });
    if (input.text.trim() || input.attachments?.length) {
      await this.sendMessage(id, input.text.trim() || "（附件）", input.attachments);
    }
    return id;
  }

  async forkThread({ threadId, item, mode, workspace }: ForkThreadInput): Promise<ThreadId> {
    const source = this.getThreadOrThrow(threadId);
    const point = forkPoints(source.items, source.summary.running).get(item);
    if (!point) throw new ProtocolError("unknown_item", "找不到这条消息");
    await this.pretendToWork();
    const { location } = source.summary;
    const id = await this.createThread({
      machineId: location.machineId,
      ...(location.projectId ? { projectId: location.projectId } : {}),
      workspaceMode: workspace === "worktree" ? "worktree" : "main",
      runtimeId: location.runtimeId,
      ...(location.model ? { model: location.model } : {}),
      ...(location.effort ? { effort: location.effort } : {}),
      permissionMode: mode,
      text: "",
      title: "新会话",
    });
    const fork = this.getThreadOrThrow(id);
    const runs = [...new Set(source.items.flatMap(entry => ((entry.kind === "user" || entry.kind === "assistant") && entry.run) || []))];
    const through = runs[point.kept - 1] ?? null;
    fork.summary.forkedFrom = { sourceThread: threadId, anchor: item, through, method: "context", seed: through ? "excerpt" : "none" };
    const changesNotCopied = workspace === "worktree";
    const origin = fork.summary.forkedFrom;
    fork.items.push({
      ...noticeItem("notice", "itm_thread_forked", { code: "thread_forked", ...origin, changesNotCopied }, this.now())!,
      fork: { code: "thread_forked", origin, changesNotCopied },
    });
    this.recomputeSummary(fork);
    this.emit({ type: "threads" });
    return id;
  }

  async setThreadModel(threadId: ThreadId, choice: ModelChoice): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.location.runtimeId = choice.runtimeId;
    snap.summary.location.runtime = choice.runtime;
    if (choice.model !== undefined) snap.summary.location.model = choice.model;
    if (choice.effort !== undefined) snap.summary.location.effort = choice.effort;
    else delete snap.summary.location.effort;
    if (choice.fast !== undefined) snap.summary.location.fast = choice.fast;
    else delete snap.summary.location.fast;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.location.permissionMode = mode;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async listFiles(_threadId: ThreadId, path?: string): Promise<FileNode[]> {
    let nodes = DEMO_FILES;
    for (const name of path?.split("/") ?? []) nodes = nodes.flatMap(node => (node.kind === "directory" && node.name === name ? node.children : []));
    return nodes;
  }

  async readFile(_threadId: ThreadId, path: string): Promise<ProjectFile> {
    return { text: DEMO_FILE_TEXT[path] ?? `// ${path}\n`, truncated: false };
  }

  async readAttachment(threadId: ThreadId, itemId: string, attachmentId: string): Promise<Uint8Array> {
    const item = this.getThreadOrThrow(threadId).items.find(entry => entry.id === itemId);
    const url = item?.kind === "user" ? item.attachments?.find(file => file.id === attachmentId)?.previewUrl : undefined;
    if (!url) throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
    return new Uint8Array(await (await fetch(url)).arrayBuffer());
  }

  async markThreadRead(threadId: ThreadId): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    if (!snap || snap.summary.unread === 0) return;
    snap.summary.unread = 0;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setProjectContext(chatId: ThreadId, context: ProjectContext): Promise<void> {
    const { summary } = this.getThreadOrThrow(chatId);
    if ((summary.projectContext?.rev ?? 0) !== context.rev) {
      throw Object.assign(new Error("项目内容已更新"), { code: "conflict" });
    }
    summary.projectContext = { ...context, rev: context.rev + 1 };
    this.emit({ type: "threads" });
  }

  async editProjectContext(chatId: ThreadId, before: ProjectContext, after: ProjectContext, resolves: readonly string[] = []): Promise<void> {
    const { summary } = this.getThreadOrThrow(chatId);
    const saved = summary.projectContext ?? EMPTY_PROJECT_CONTEXT;
    const at = Math.max(Date.now(), ...Object.values(saved.settled ?? {}).map(n => n + 1), ...(summary.contextEdits ?? []).map(e => e.at + 1));
    const edits = [...(summary.contextEdits ?? []), { dev: "dev_demo", at, ...diffContext(before, after), resolves: [...resolves] }];
    if (this.machines().find(m => m.id === summary.location.machineId)?.online) {
      summary.projectContext = { ...applyContextEdits(saved, edits), rev: saved.rev + 1 };
      delete summary.contextEdits;
    } else {
      summary.contextEdits = edits;
    }
    this.emit({ type: "threads" });
  }

  async linkThread(threadId: ThreadId, otherId: ThreadId, linked: boolean): Promise<void> {
    for (const { on, links } of linkHalves(this.threads(), threadId, otherId, linked, this.now())) {
      const { summary } = this.getThreadOrThrow(on.id);
      summary.links = mergeThreadLinks(summary.links ?? [], links);
    }
    this.emit({ type: "threads" });
  }

  async setThreadBrief(threadId: ThreadId, { rev, text }: ThreadBriefEdit): Promise<void> {
    const { summary } = this.getThreadOrThrow(threadId);
    if ((summary.brief?.rev ?? 0) !== rev) throw new ProtocolError("conflict", "需求文档已更新");
    if (summary.brief) summary.briefBefore = summary.brief;
    summary.brief = { rev: rev + 1, text, by: "user", ts: this.now() };
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async saveTicket(chatId: ThreadId, { id, rev, title, text }: ProjectTicketEdit): Promise<void> {
    const known = this.getThreadOrThrow(chatId).summary.tickets?.find(t => t.id === id);
    if (known?.closed) throw new ProtocolError("unknown_item", "这个线程已经开始或删除");
    if ((known?.rev ?? 0) !== rev) throw new ProtocolError("conflict", "内容已更新");
    const now = this.now();
    this.showTicket(chatId, { by: "user", createdAt: now, ...known, id, rev: rev + 1, title, text, updatedAt: now, closed: false });
  }

  async deleteTicket(chatId: ThreadId, ticketId: string): Promise<void> {
    const known = this.getThreadOrThrow(chatId).summary.tickets?.find(t => t.id === ticketId);
    if (known) this.showTicket(chatId, { ...known, rev: known.rev + 1, closed: true });
  }

  async setThreadTitle(threadId: ThreadId, title: string): Promise<void> {
    this.mark(threadId, "title", title);
  }

  async setThreadTicketKey(threadId: ThreadId, key: string | null): Promise<void> {
    this.mark(threadId, "ticketKey", key);
  }

  canDeleteThread(): boolean {
    return true;
  }

  private activeArtifact(threadId: ThreadId, artifactId: string): ArtifactItem {
    const found = this.getThreadOrThrow(threadId).items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
    if (found?.state !== "active") throw new ProtocolError("artifact_deleted", "The artifact was deleted");
    return found;
  }

  async replyArtifact(threadId: ThreadId, { artifact, version, text, data }: ArtifactReply): Promise<ArtifactReplyReceipt> {
    const { title } = this.activeArtifact(threadId, artifact);
    const snap = this.getThreadOrThrow(threadId);
    const ts = this.now();
    snap.items.push({
      kind: "user",
      id: `itm_u_${ts.toString(36)}`,
      md: [text ?? `来自产物「${title}」`, ...(data === undefined ? [] : ["```json\n" + JSON.stringify(data, null, 2) + "\n```"])].join("\n\n"),
      ts,
      via: { artifact, version },
    });
    this.emit({ type: "thread", threadId });
    return { disposition: "dispatched" };
  }

  async deleteArtifact(threadId: ThreadId, artifactId: string): Promise<void> {
    const { previewHtml: _html, previewText: _text, ...rest } = this.activeArtifact(threadId, artifactId);
    const snap = this.getThreadOrThrow(threadId);
    snap.items = snap.items.map(item => (item.kind === "artifact" && item.id === artifactId ? { ...rest, bytes: 0, state: "deleted" } : item));
    this.emit({ type: "thread", threadId });
  }

  async deleteThread(threadId: ThreadId): Promise<void> {
    this.getThreadOrThrow(threadId);
    this.threadsMap.delete(threadId);
    this.emit({ type: "threads" });
  }

  async setThreadWorkStatus(threadId: ThreadId, value: WorkStatus | null): Promise<void> {
    this.mark(threadId, "workStatus", value ? { value, at: this.now() } : undefined);
  }

  async setThreadGroup(threadId: ThreadId, group: string | null): Promise<void> {
    this.mark(threadId, "group", group ?? undefined);
  }

  async setTicketMark(chatId: ThreadId, ticketId: string, mark: TicketMark): Promise<void> {
    this.mark(chatId, "ticketMarks", { ...this.getThreadOrThrow(chatId).summary.ticketMarks, [ticketId]: mark });
  }

  async publishDraft(threadId: ThreadId, text: string | null): Promise<void> {
    const own = this.devicesList.find(device => device.current)?.device;
    if (!own) return;
    const others = this.getThreadOrThrow(threadId).summary.drafts?.filter(draft => draft.device !== own) ?? [];
    this.mark(threadId, "drafts", [...others, ...(text?.trim() ? [{ device: own, text, at: this.now() }] : [])]);
  }

  private mark<K extends "title" | "workStatus" | "ticketKey" | "group" | "ticketMarks" | "drafts">(threadId: ThreadId, field: K, value: ThreadSummary[K] | undefined): void {
    const { summary } = this.getThreadOrThrow(threadId);
    if (value === undefined) delete summary[field];
    else summary[field] = value;
    this.emit({ type: "threads" });
  }

  private showTicket(chatId: ThreadId, ticket: ProjectTicket): void {
    const { summary } = this.getThreadOrThrow(chatId);
    summary.tickets = withTicket(summary.tickets, ticket);
    this.emit({ type: "threads" });
  }

  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.pinned = pinned;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setThreadArchived(threadId: ThreadId, archived: boolean): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.archived = archived;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setTaskPolicy(machineId: MachineId, edit: TaskPolicyEdit): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (!machine?.taskPolicy) return;
    machine.taskPolicy = applyTaskPolicyEdit(machine.taskPolicy, edit);
    this.emit({ type: "machines" });
  }

  async setRuntimeEnabled(machineId: MachineId, runtime: RuntimeId, enabled: boolean): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (!machine) return;
    const others = (machine.disabledRuntimes ?? []).filter(id => id !== runtime);
    machine.disabledRuntimes = enabled ? others : [...others, runtime];
    this.emit({ type: "machines" });
  }

  async signInRuntime(machineId: MachineId, runtime: RuntimeId, how: RuntimeSignIn): Promise<RuntimeSignInCode | undefined> {
    if (how.method === "chatgpt") {
      return { url: "https://auth.openai.com/codex/device", code: "DEMO-12345", expiresAt: Date.now() + 15 * 60_000 };
    }
    const row = this.machinesList.find(m => m.id === machineId)?.runtimes.find(rt => rt.id === runtime);
    if (!row) return undefined;
    if (how.method === "custom" && how.test) return undefined;
    const withKey = how.method !== "own";
    row.login = withKey && runtime === "codex" ? "unknown" : "logged_in";
    if (withKey) Object.assign(row, { apiKeyAuth: true, limits: [], quotaGroups: undefined });
    else delete row.apiKeyAuth;
    delete row.apiKeyHost;
    if (how.method === "custom") {
      row.apiKeyHost = how.url.replace(/^.*:\/\//, "").replace(/\/.*$/, "");
      row.models = how.models.map((id, i) => ({ id, label: id, ...(i === 0 && { default: true }) }));
    }
    this.emit({ type: "machines" });
    return undefined;
  }

  async gatewayModels(): Promise<string[]> {
    return ["qwen4-coder", "deepseek-v4", "kimi-k3", "glm-5.5", "llama-5-70b"];
  }

  async setRuntimeUpdateChecks(machineId: MachineId, enabled: boolean): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (machine?.runtimeUpdateChecks) machine.runtimeUpdateChecks = { ...machine.runtimeUpdateChecks, enabled };
    this.emit({ type: "machines" });
  }

  async setDevelopmentPorts(machineId: MachineId, enabled: boolean): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (machine) machine.developmentPorts = { enabled };
    this.emit({ type: "machines" });
  }

  readonly terminals = createDemoTerminals();

  async setTerminalsAllowed(machineId: MachineId, allowed: boolean): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (machine?.terminalPolicy) {
      machine.terminalPolicy = { ...machine.terminalPolicy, mode: allowed ? "account" : "disabled", revision: machine.terminalPolicy.revision + 1 };
      if (allowed) machine.terminalInstance = DEMO_TERMINAL_INSTANCE;
      else delete machine.terminalInstance;
    }
    this.emit({ type: "machines" });
  }

  private readonly mergedPullRequests = new Set<number>();
  readonly githubPreviews = new LiveGitHubPreviews("demo", undefined, async threadId => {
    const { machineId, projectId = "" } = this.getThreadOrThrow(threadId).summary.location;
    return { machine: machineId, project: projectId, epoch: 0, online: this.machinesList.find(({ id }) => id === machineId)?.online === true };
  }, {
    githubPreview: (_machine, request) => demoGitHubPreview(request, this.now(), this.mergedPullRequests.has(request.number)),
  });

  async mergePullRequest(threadId: ThreadId, target: PrDiffTarget): Promise<boolean> {
    const { summary } = this.getThreadOrThrow(threadId);
    if (!canMerge(summary.pullRequest, target)) return false;
    this.mergedPullRequests.add(target.number);
    summary.pullRequest = { ...summary.pullRequest!, state: "merged", record: { ...summary.pullRequest!.record!, state: "merged" } };
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
    return true;
  }

  async checkoutPullRequest(_threadId: ThreadId, _machineId: MachineId, { repo, number, expectedHeadSha }: PrDiffTarget): Promise<PrCheckoutResult> {
    return { repo, number, headSha: expectedHeadSha };
  }

  async developmentServers(threadId: ThreadId): Promise<DevelopmentServer[]> {
    return this.serversByThread[threadId] ?? [];
  }

  async readDevelopmentServer(): Promise<DevelopmentServerPage> {
    return { path: "/", status: 200, html: true, text: "<h1>Bosun</h1><p>首页的静态内容。</p>" };
  }

  async stopDevelopmentServer(threadId: ThreadId, { port }: DevelopmentServer): Promise<void> {
    this.serversByThread[threadId] = (this.serversByThread[threadId] ?? []).filter(s => s.port !== port);
  }

  async setWorkspaceCleanup(machineId: MachineId, after: WorkspaceCleanupAfter): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (!machine) return;
    machine.workspaceCleanup = after;
    this.emit({ type: "machines" });
  }

  async allowUsage(machineId: MachineId, runtimes: readonly RuntimeId[], allowed = true): Promise<void> {
    const consent = this.machinesList.find(m => m.id === machineId)?.usageConsent;
    if (!consent) return;
    consent.allowedRuntimes = withUsageAllowed(consent.allowedRuntimes, runtimes, allowed);
    consent.decided = true;
    consent.revision += 1;
    this.emit({ type: "machines" });
  }

  async refreshUsage(): Promise<void> {
    this.emit({ type: "usage" });
  }

  getWebPushCapability(): { supported: boolean; vapidPublicKey?: string } {
    return { supported: true };
  }

  async registerWebPush(subscription: WebPushRegistrationPayload | null): Promise<boolean> {
    this.lastWebPushPayload = subscription;
    return true;
  }

  getRegisteredWebPush(): WebPushRegistrationPayload | null {
    return this.lastWebPushPayload;
  }

  // ---- P0 (1)-(4) & P1 (5), (8): Automation & Scoped Browser Sharing ----

  wakeJobs(): WakeJobRecord[] {
    return this.wakeJobsList.map(j => ({ ...j, ...(j.recentRuns ? { recentRuns: [...j.recentRuns] } : {}) }));
  }

  async scheduleWake(input: ScheduleWakeInput): Promise<WakeJobRecord> {
    const now = this.now();
    const minIntervalMs = Math.max(60_000, input.minIntervalMs ?? 60_000);
    if (input.intervalMs !== undefined && input.intervalMs < 60_000) {
      throw new Error("循环唤醒间隔不能低于 60 秒");
    }
    const idempotencyKey = input.idempotencyKey ?? `${input.threadId}:${input.kind}:${input.title}:${now}`;
    const existing = this.wakeJobsList.find(j => j.idempotencyKey === idempotencyKey);
    if (existing) return { ...existing };

    const machine = this.machinesList.find(m => m.id === input.machineId);
    const nextRunAtMs =
      input.runAtMs ??
      (input.delayMs !== undefined ? now + Math.max(1_000, input.delayMs) : now + (input.intervalMs ?? 5 * MINUTE));
    const job: WakeJobRecord = {
      id: `wake_${Math.random().toString(36).slice(2, 9)}`,
      accountId: this.accountId,
      threadId: input.threadId,
      machineId: input.machineId,
      title: input.title.trim() || "定时唤醒任务",
      kind: input.kind,
      action: input.action ?? "notify_only",
      ...(input.action === "continue_thread" && input.continuationPrompt?.trim()
        ? { continuationPrompt: input.continuationPrompt.trim() }
        : {}),
      state: machine && !machine.online ? "waiting_online" : "scheduled",
      timezone: input.timezone || "Asia/Shanghai",
      ...(input.cronExpr ? { cronExpr: input.cronExpr } : {}),
      nextRunAtMs,
      ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
      misfirePolicy: input.misfirePolicy ?? "coalesce_once",
      retryCount: 0,
      maxRetries: input.maxRetries ?? 3,
      minIntervalMs,
      revision: 1,
      idempotencyKey,
      permissionMode: input.permissionMode ?? "auto_edit",
      ...(input.projectId ? { projectId: input.projectId } : {}),
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.wakeJobsList = [job, ...this.wakeJobsList];
    this.emit({ type: "automation" });
    return { ...job };
  }

  async pauseWake(jobId: string): Promise<void> {
    const job = this.wakeJobsList.find(j => j.id === jobId);
    if (!job || job.state === "completed" || job.state === "cancelled") return;
    job.state = "paused";
    job.revision += 1;
    job.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async resumeWake(jobId: string): Promise<void> {
    const job = this.wakeJobsList.find(j => j.id === jobId);
    if (!job || job.state !== "paused") return;
    const machine = this.machinesList.find(m => m.id === job.machineId);
    job.state = machine && !machine.online ? "waiting_online" : "scheduled";
    job.revision += 1;
    job.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async cancelWake(jobId: string): Promise<void> {
    const job = this.wakeJobsList.find(j => j.id === jobId);
    if (!job || job.state === "completed" || job.state === "cancelled") return;
    job.state = "cancelled";
    job.revision += 1;
    job.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async deleteWake(jobId: string): Promise<void> {
    this.wakeJobsList = this.wakeJobsList.filter(j => j.id !== jobId);
    this.emit({ type: "automation" });
  }

  webhookBindings(): WebhookBindingRecord[] {
    return this.webhookBindingsList.map(b => ({
      ...b,
      allowedEvents: [...b.allowedEvents],
      ...(b.recentDeliveries ? { recentDeliveries: [...b.recentDeliveries] } : {}),
    }));
  }

  async createWebhook(input: CreateWebhookInput): Promise<WebhookBindingRecord> {
    if (!input.secret || input.secret.trim().length < 16) {
      throw new Error("Webhook 验签密钥长度至少 16 位");
    }
    const now = this.now();
    const binding: WebhookBindingRecord = {
      id: `wh_${Math.random().toString(36).slice(2, 9)}`,
      accountId: this.accountId,
      name: input.name.trim() || "未命名 Webhook",
      threadId: input.threadId,
      machineId: input.machineId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      permissionMode: input.permissionMode ?? "auto_edit",
      allowedEvents: input.allowedEvents.length > 0 ? [...input.allowedEvents] : ["workflow_run"],
      paused: false,
      rateLimitPerMin: Math.max(1, Math.min(120, input.rateLimitPerMin ?? 20)),
      createdAtMs: now,
      updatedAtMs: now,
      recentDeliveries: [],
    };
    this.webhookBindingsList = [binding, ...this.webhookBindingsList];
    this.emit({ type: "automation" });
    return { ...binding };
  }

  async setWebhookPaused(bindingId: string, paused: boolean): Promise<void> {
    const binding = this.webhookBindingsList.find(b => b.id === bindingId);
    if (!binding) return;
    binding.paused = paused;
    binding.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async deleteWebhook(bindingId: string): Promise<void> {
    this.webhookBindingsList = this.webhookBindingsList.filter(b => b.id !== bindingId);
    this.emit({ type: "automation" });
  }

  planLifecycles(): PlanLifecycleRecord[] {
    return this.planLifecyclesList.map(p => ({
      ...p,
      items: p.items.map(i => ({ ...i, dependsOn: [...i.dependsOn] })),
      prLinks: p.prLinks.map(l => ({ ...l })),
    }));
  }

  lastPlanConfirmation(planId: string): PlanConfirmOutcomeRecord | undefined {
    return this.planConfirmationsMap.get(planId);
  }

  async updatePlanLifecycle(
    planId: string,
    patch: { expectedRevision: number; title?: string; items?: PlanWorkItemRecord[] },
  ): Promise<PlanLifecycleRecord> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan) throw new Error(`Unknown plan: ${planId}`);
    if (plan.revision !== patch.expectedRevision) {
      throw new Error("计划版本已更新，请刷新后再编辑");
    }
    if (patch.title !== undefined && patch.title.trim()) plan.title = patch.title.trim();
    if (patch.items) plan.items = patch.items.map(i => ({ ...i, dependsOn: [...i.dependsOn] }));
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
    return { ...plan };
  }

  async confirmPlanLifecycle(
    planId: string,
    expectedRevision: number,
    mode: PermissionMode,
  ): Promise<PlanLifecycleRecord> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan) throw new Error(`Unknown plan: ${planId}`);
    const digest = `sha256:${plan.id}:rev${expectedRevision}`;
    // Idempotent single-execution guarantee: repeated confirmation of the same revision never double-runs!
    if (plan.confirmationDigest === digest && plan.confirmedExecutions >= 1) {
      this.planConfirmationsMap.set(plan.id, {
        plan: { ...plan },
        executed: false,
        confirmationDigest: digest,
      });
      return { ...plan };
    }
    if (plan.revision !== expectedRevision) {
      throw new Error("计划版本已变更，需要重新确认最新版本");
    }
    plan.permissionMode = mode;
    plan.confirmationDigest = digest;
    plan.confirmedExecutions += 1;
    plan.status = "running";
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    if (plan.items[0] && (plan.items[0].stage === "planning" || plan.items[0].stage === "backlog")) {
      plan.items[0].stage = "in_progress";
      plan.items[0].progress = "已确认，正在执行";
    }
    this.planConfirmationsMap.set(plan.id, {
      plan: { ...plan },
      executed: true,
      confirmationDigest: digest,
    });
    this.emit({ type: "automation" });
    return { ...plan };
  }

  async requestPlanRevision(planId: string, feedback: string): Promise<PlanLifecycleRecord> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan) throw new Error(`Unknown plan: ${planId}`);
    plan.status = "revision_requested";
    plan.revisionFeedback = feedback.trim() || "请补充验证步骤后重拟计划";
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
    return { ...plan };
  }

  async pausePlan(planId: string): Promise<void> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (
      !plan ||
      plan.confirmedExecutions === 0 ||
      plan.status === "completed" ||
      plan.status === "cancelled" ||
      plan.status === "draft" ||
      plan.status === "revision_requested"
    ) {
      return;
    }
    plan.status = "paused";
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async resumePlan(planId: string): Promise<void> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan || plan.status !== "paused") return;
    for (const item of plan.items) {
      if (!item.externalWait) continue;
      const watch = this.deliveryWatchesList.find(w => w.id === item.externalWait?.watchId);
      if (!watch || watch.state === "cancelled") {
        delete item.externalWait;
        if (item.stage === "waiting_ci") {
          item.stage = plan.confirmedExecutions > 0 || item.subtaskId ? "in_progress" : "planning";
        }
      } else if (watch.state === "passed") {
        delete item.externalWait;
        item.stage = "done";
      } else if (watch.state === "failed" || watch.state === "timed_out") {
        delete item.externalWait;
        item.stage = "waiting_user";
      }
    }
    if (plan.items.some(i => i.stage === "waiting_user")) {
      plan.status = "waiting_user";
    } else if (plan.items.some(i => i.stage === "waiting_ci" || i.externalWait)) {
      plan.status = "waiting_external";
    } else if (plan.items.length > 0 && plan.items.every(i => i.stage === "done")) {
      plan.status = "completed";
    } else if (plan.confirmedExecutions > 0) {
      plan.status = "running";
    } else {
      plan.status = plan.revisionFeedback ? "revision_requested" : "waiting_user";
    }
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async completePlan(planId: string, summary: string): Promise<void> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan || plan.status === "cancelled") return;
    plan.status = "completed";
    plan.resultSummary = summary.trim() || "计划已完成";
    for (const item of plan.items) {
      if (item.stage !== "cancelled") item.stage = "done";
    }
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  async cancelPlan(planId: string, reason?: string): Promise<void> {
    const plan = this.planLifecyclesList.find(p => p.id === planId);
    if (!plan || plan.status === "completed" || plan.status === "cancelled") return;
    plan.status = "cancelled";
    plan.resultSummary = reason?.trim() || "用户已取消计划";
    plan.revision += 1;
    plan.updatedAtMs = this.now();
    this.emit({ type: "automation" });
  }

  childDecisions(): ChildDecisionRecord[] {
    return this.childDecisionsList.map(d => ({ ...d, options: [...d.options] }));
  }

  async answerChildDecision(
    decisionId: string,
    approved: boolean,
    answer: string,
    rationale?: string,
  ): Promise<ChildDecisionRecord> {
    const dec = this.childDecisionsList.find(d => d.id === decisionId);
    if (!dec) throw new Error(`Unknown decision: ${decisionId}`);
    if (dec.state !== "pending_user") {
      throw new Error("该决策已处理，不可重复提交");
    }
    dec.state = approved ? "resolved_by_user" : "rejected";
    dec.source = "human_user";
    dec.answer = answer;
    if (rationale) dec.rationale = rationale;
    dec.updatedAtMs = this.now();
    this.emit({ type: "automation" });
    return { ...dec };
  }

  deliveryWatches(): DeliveryWatchRecord[] {
    return this.deliveryWatchesList.map(w => ({ ...w, authority: { ...w.authority } }));
  }

  lastWatchOutcome(watchId: string): WatchEventOutcomeRecord | undefined {
    return this.watchOutcomesMap.get(watchId);
  }

  async submitDeliveryWatchEvent(input: SubmitDeliveryWatchEventInput): Promise<WatchEventOutcomeRecord> {
    const watch = this.deliveryWatchesList.find(w => w.id === input.watchId);
    if (!watch) throw new Error(`Unknown watch: ${input.watchId}`);
    if (watch.state === "cancelled") {
      const out: WatchEventOutcomeRecord = { action: "ignored_cancelled", watch: { ...watch } };
      this.watchOutcomesMap.set(watch.id, out);
      return out;
    }
    if (input.commitSha !== watch.commitSha) {
      const out: WatchEventOutcomeRecord = {
        action: "ignored_stale_commit",
        expectedCommit: watch.commitSha,
        receivedCommit: input.commitSha,
      };
      this.watchOutcomesMap.set(watch.id, out);
      return out;
    }
    watch.updatedAtMs = input.observedAtMs ?? this.now();
    if (input.status === "passed" || input.status === "failed") {
      watch.state = input.status;
      watch.continuationCount = 1;
      if (input.failureReason) watch.failureReason = input.failureReason;
      if (input.nextStep) watch.nextStep = input.nextStep;
      const out: WatchEventOutcomeRecord = {
        action: "continue_once",
        watch: { ...watch },
        passed: input.status === "passed",
        authority: { ...watch.authority },
      };
      this.watchOutcomesMap.set(watch.id, out);
      this.emit({ type: "automation" });
      return out;
    }
    watch.state = input.status === "rate_limited" ? "rate_limited" : "watching";
    const out: WatchEventOutcomeRecord = {
      action: "still_waiting",
      watch: { ...watch },
      ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
    };
    this.watchOutcomesMap.set(watch.id, out);
    this.emit({ type: "automation" });
    return out;
  }

  async ingestWebhook(input: IngestWebhookInput): Promise<WebhookIngestOutcomeRecord> {
    const binding = this.webhookBindingsList.find(b => b.id === input.bindingId);
    if (!binding) throw new Error(`Unknown webhook: ${input.bindingId}`);
    const now = this.now();
    const delivery = {
      deliveryId: input.deliveryId,
      bindingId: binding.id,
      eventType: input.eventType,
      receivedAtMs: now,
      status: "accepted" as const,
      summary: `已接收 ${input.eventType}`,
    };
    binding.recentDeliveries = [delivery, ...(binding.recentDeliveries ?? [])];
    this.emit({ type: "automation" });
    return { result: { status: "accepted", delivery } };
  }

  async cancelDeliveryWatch(watchId: string): Promise<void> {
    const watch = this.deliveryWatchesList.find(w => w.id === watchId);
    if (!watch || watch.state === "cancelled" || watch.state === "passed" || watch.state === "failed" || watch.state === "timed_out") {
      return;
    }
    watch.state = "cancelled";
    watch.updatedAtMs = this.now();
    if (watch.planId && watch.planItemId) {
      const plan = this.planLifecyclesList.find(
        p => p.id === watch.planId && p.accountId === watch.accountId && p.threadId === watch.threadId,
      );
      if (plan && plan.status !== "completed" && plan.status !== "cancelled" && plan.status !== "paused") {
        const item = plan.items.find(i => i.id === watch.planItemId);
        if (item && item.externalWait?.watchId === watch.id) {
          delete item.externalWait;
          if (item.stage === "waiting_ci") {
            item.stage = plan.confirmedExecutions > 0 || item.subtaskId ? "in_progress" : "planning";
            item.progress = `已取消 ${watch.workflow} 监听，等待后续继续`;
          }
          if (
            plan.status === "waiting_external" &&
            !plan.items.some(i => i.stage === "waiting_ci" || i.externalWait)
          ) {
            plan.status = plan.confirmedExecutions > 0 ? "running" : "waiting_user";
          }
          plan.updatedAtMs = this.now();
        }
      }
    }
    this.emit({ type: "automation" });
  }

  browserShares(): BrowserShareSessionRecord[] {
    return this.browserSharesList.map(s => ({ ...s, auditLog: [...s.auditLog] }));
  }

  browserTabs(): readonly BrowserTab[] {
    return [
      { id: "tab_preview_01", url: "http://127.0.0.1:4173/preview/push", origin: "http://127.0.0.1:4173" },
      { id: "tab_preview_02", url: "http://127.0.0.1:8080/", origin: "http://127.0.0.1:8080" },
    ];
  }

  async createBrowserShare(input: CreateBrowserShareInput): Promise<BrowserShareSessionRecord> {
    if (!this.browserTabs().some(tab => tab.id === input.allowedTabId && tab.origin === input.allowedOrigin)) {
      throw new ProtocolError("browser_tab_unavailable", "这个标签页已经关闭或换了网站，请重新选择。");
    }
    const parsed = new URL(input.allowedOrigin);
    const now = this.now();
    const ttlMs = Math.max(60_000, Math.min(4 * HOUR, input.ttlMs));
    const rec: BrowserShareSessionRecord = {
      id: `bshare_${Math.random().toString(36).slice(2, 9)}`,
      accountId: this.accountId,
      threadId: input.threadId,
      ownerDeviceId: this.deviceId,
      targetMachineId: input.targetMachineId,
      label: input.label.trim() || `${parsed.host} · ${input.allowedTabId.trim()}`,
      scope: input.scope,
      allowedOrigin: parsed.origin,
      allowedTabId: input.allowedTabId.trim(),
      ...(input.allowedPathPrefix?.trim() ? { allowedPathPrefix: input.allowedPathPrefix.trim() } : {}),
      expiresAtMs: now + ttlMs,
      createdAtMs: now,
      auditLog: [
        {
          atMs: now,
          action: "inspect_dom",
          tabId: input.allowedTabId.trim(),
          url: parsed.origin,
          allowed: true,
          reason: `用户创建${input.scope === "operate" ? "操作" : "只读"}共享授权`,
        },
      ],
    };
    this.browserSharesList = [rec, ...this.browserSharesList];
    this.emit({ type: "automation" });
    return { ...rec };
  }

  async revokeBrowserShare(sessionId: string, reason = "user_revoked"): Promise<void> {
    const rec = this.browserSharesList.find(s => s.id === sessionId);
    if (!rec || rec.revokedAtMs !== undefined) return;
    rec.revokedAtMs = this.now();
    rec.revokeReason = reason;
    this.emit({ type: "automation" });
  }

  close(): void {
    for (const timer of this.streamTimers) clearTimeout(timer);
    this.streamTimers = [];
  }
}
