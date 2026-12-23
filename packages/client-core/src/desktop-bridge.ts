import { formatClock } from "./models/format.ts";
import { PERMISSION_MODE_META, runtimeMeta } from "./models/runtime-visibility.ts";
import type {
  ApprovalDecision,
  ApprovalItem,
  ApprovalReceipt,
  AttentionItem,
  BosunDataSource,
  ConnectionState,
  CreateThreadInput,
  DataEvent,
  DeviceRosterItem,
  DiffLine,
  Machine,
  MachineId,
  ModelChoice,
  PendingAttachment,
  PermissionMode,
  PlanReviewItem,
  QuestionAnswer,
  QuestionItem,
  QuotaLimitItem,
  RuntimeId,
  RuntimeLabel,
  SecretDelivery,
  SecretItem,
  SubtaskItem,
  SubtaskPhase,
  SubtaskState,
  ThreadBadge,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  UnifiedFileDiff,
  UsageBucket,
  UsageModelRow,
  UsageRange,
  UsageSnapshot,
  WaitingKind,
  WorkspaceMode,
} from "./types.ts";

export interface DesktopBridgeConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly client: "bosun-desktop";
  readonly artifactExternalBrowser?: boolean;
}

declare global {
  interface Window {
    __BOSUN_DESKTOP_BRIDGE__?: DesktopBridgeConfig;
  }
}

/**
 * Returns the loopback bridge configuration injected ONLY by `bosun-desktop`'s local host.
 * Always returns `null` when `apps/web` runs as a standalone Mobile Web PWA or on external origins.
 */
export function getDesktopBridgeConfig(): DesktopBridgeConfig | null {
  if (typeof window === "undefined") return null;
  const raw = window.__BOSUN_DESKTOP_BRIDGE__;
  if (!raw || typeof raw.baseUrl !== "string" || typeof raw.token !== "string" || !raw.token) {
    return null;
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(raw.baseUrl)) {
    return null;
  }
  return raw;
}

// ---- Wire shapes emitted by `apps/desktop/crates/bosun-desktop/src/web_host.rs` ----

interface RustRuntimeModel {
  id: string;
  label: string;
  description?: string | null;
  contextWindow?: number | null;
  supportsEffort?: boolean;
  efforts?: string[];
  defaultEffort?: string | null;
  fastOutput?: boolean;
  isDefault?: boolean;
}

interface RustRuntimeStatus {
  id: string;
  displayName: string;
  installed: boolean;
  enabled: boolean;
  loggedIn: boolean;
  healthy: boolean;
  version?: string | null;
  defaultModel?: string | null;
  permissionCap?: string | null;
  remainingFraction?: number | null;
  limited?: boolean;
  models?: RustRuntimeModel[];
}

interface RustMachineView {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  isLocal: boolean;
  lastSeenMs: number;
  permissionCap?: string | null;
  runtimes: RustRuntimeStatus[];
}

interface RustProjectView {
  id: string;
  machineId: string;
  name: string;
  path: string;
  branch?: string | null;
}

interface RustThreadSummary {
  id: string;
  title: string;
  machineId: string;
  machineName: string;
  projectId?: string | null;
  projectName?: string | null;
  runtime: string;
  runtimeEpoch?: number;
  model: string;
  effort?: string | null;
  fast?: boolean;
  permissionMode: string;
  workspaceMode: string;
  branch?: string | null;
  badge: unknown;
  unreadCount: number;
  pendingAttentionCount: number;
  pinned: boolean;
  archived: boolean;
  preview: string;
  updatedAtMs: number;
}

interface RustSubtaskView {
  id: string;
  threadId: string;
  threadTitle: string;
  childThreadId?: string | null;
  title: string;
  machineId?: string;
  machineName?: string;
  machineOnline?: boolean;
  runtime: string;
  status: string;
  phase?: string;
  currentAction?: string;
  dependsOn?: string[];
  progressCompleted?: number;
  progressTotal?: number;
  blockingReason?: string | null;
  errorDetail?: string | null;
  resultSummary?: string | null;
  attempt?: number;
  attemptId?: string | null;
  permissionMode?: string | null;
  canRetry?: boolean;
  latestOutput: string;
  updatedAtMs: number;
}

interface RustThreadDetail {
  summary: RustThreadSummary;
  timeline: Record<string, unknown>[];
  streamingText?: string | null;
  isRunning: boolean;
  queuedMessages: { id: string; text: string; queuedAtMs: number }[];
  contextUsedTokens?: number;
  contextLimitTokens?: number;
  changedFiles?: string[];
}

interface RustAppState {
  connectionState: unknown;
  authState: unknown;
  machines: RustMachineView[];
  projects: RustProjectView[];
  threads: RustThreadSummary[];
  attention: {
    id: string;
    requestId: string;
    threadId: string;
    threadTitle: string;
    machineName: string;
    kind: string;
    title: string;
    subtitle: string;
    createdAtMs: number;
  }[];
  subtasks: RustSubtaskView[];
  usage: {
    totalTokens: number;
    totalCostUsd: number;
    activeSessions: number;
    daily: {
      date: string;
      claudeTokens: number;
      codexTokens: number;
      agyTokens: number;
      claudeCostUsd: number;
      codexCostUsd: number;
      agyCostUsd: number;
    }[];
    byRuntime: {
      runtime: string;
      label: string;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      totalTokens: number;
      costUsd: number;
      sessionCount: number;
    }[];
    quotas: {
      id: string;
      runtime: string;
      label: string;
      remainingFraction: number;
      lowRemainingWarning: boolean;
    }[];
  };
  settings?: {
    relayUrl?: string;
  };
}

interface BridgeSnapshotPayload {
  state: RustAppState;
  threadDetails: Record<string, RustThreadDetail>;
  artifactPreviews?: Record<string, string>;
}

function normalizePermissionMode(raw: string | undefined): PermissionMode {
  if (raw === "read_only" || raw === "approval_required" || raw === "auto_edit" || raw === "full_access") {
    return raw;
  }
  if (raw === "auto") return "auto_edit";
  return "auto_edit";
}

function normalizeWorkspaceMode(raw: string | undefined): WorkspaceMode {
  if (raw === "main" || raw === "main_dir") return "main";
  if (raw === "scratch") return "scratch";
  return "worktree";
}

function normalizeRuntimeId(raw: string | undefined): RuntimeId {
  const lower = (raw ?? "claude").toLowerCase();
  if (lower === "codex") return "codex";
  if (lower === "agy" || lower === "antigravity") return "agy";
  return "claude";
}

function mapSubtaskState(raw: string): SubtaskState {
  switch (raw) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "waiting_input":
      return "waiting_input";
    case "completed":
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

function mapSubtaskPhase(raw: string | undefined): SubtaskPhase | undefined {
  switch (raw) {
    case "planning":
    case "building":
    case "testing":
    case "reviewing":
    case "blocked":
    case "done":
    case "failed":
    case "cancelled":
      return raw;
    default:
      return undefined;
  }
}

function mapConnectionState(raw: unknown): ConnectionState {
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "connected" || lower === "demo") return "connected";
    if (lower === "connecting") return "connecting";
    if (lower === "reconnecting") return "reconnecting";
    if (lower === "needs_recovery") return "needs_recovery";
    if (lower === "offline" || lower === "disconnected") return "offline";
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.kind === "string") {
      return mapConnectionState(obj.kind);
    }
    if ("reconnecting" in obj || "Reconnecting" in obj) return "reconnecting";
    if ("disconnected" in obj || "Disconnected" in obj || "offline" in obj) return "offline";
    if ("connecting" in obj || "Connecting" in obj) return "connecting";
    if ("connected" in obj || "Connected" in obj || "demo" in obj || "Demo" in obj) return "connected";
    if ("needs_recovery" in obj || "needsRecovery" in obj) return "needs_recovery";
  }
  return "offline";
}

export class DesktopBridgeDataSource implements BosunDataSource {
  readonly mode = "live" as const;
  readonly clientKind = "bosun-desktop" as const;
  accountId?: string | undefined;
  relayUrl?: string | undefined;
  deviceId?: string | undefined;

  private readonly config: DesktopBridgeConfig;
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private snapshot: BridgeSnapshotPayload | null = null;
  private abortController: AbortController | null = null;
  private closed = false;

  constructor(config: DesktopBridgeConfig, initialSnapshot?: BridgeSnapshotPayload) {
    this.config = config;
    if (initialSnapshot) {
      this.applySnapshot(initialSnapshot);
    } else {
      void this.bootstrap();
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      "X-Bosun-Desktop-Token": this.config.token,
      ...extra,
    };
  }

  private async bootstrap(): Promise<void> {
    try {
      const resp = await fetch(`${this.config.baseUrl}/api/desktop/state`, {
        headers: this.headers(),
      });
      if (resp.ok) {
        const data = (await resp.json()) as BridgeSnapshotPayload;
        this.applySnapshot(data);
      }
    } catch {
      // SSE retry loop below will recover cleanly.
    }
    if (!this.closed) {
      void this.connectEvents();
    }
  }

  private async connectEvents(): Promise<void> {
    while (!this.closed) {
      const ctrl = new AbortController();
      this.abortController = ctrl;
      try {
        const resp = await fetch(`${this.config.baseUrl}/api/desktop/events`, {
          headers: this.headers({ Accept: "text/event-stream" }),
          signal: ctrl.signal,
        });
        if (!resp.ok || !resp.body) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const dataLines = frame
              .split("\n")
              .filter(line => line.startsWith("data:"))
              .map(line => line.slice(5).trim());
            if (dataLines.length > 0) {
              try {
                const payload = JSON.parse(dataLines.join("\n")) as BridgeSnapshotPayload;
                this.applySnapshot(payload);
              } catch {
                // Ignore malformed SSE frame.
              }
            }
          }
        }
      } catch {
        if (this.closed) break;
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  }

  private applySnapshot(payload: BridgeSnapshotPayload): void {
    this.snapshot = payload;
    this.relayUrl = payload.state.settings?.relayUrl;
    const auth = payload.state.authState as Record<string, unknown> | null | undefined;
    const authKind = auth && typeof auth === "object" && typeof auth.kind === "string"
      ? auth.kind.toLowerCase()
      : undefined;
    if (!auth || typeof auth !== "object" || authKind === "signed_out" || authKind === "local_only") {
      this.accountId = undefined;
      this.deviceId = undefined;
    } else {
      const signedInObj =
        (auth.signed_in && typeof auth.signed_in === "object" ? (auth.signed_in as Record<string, unknown>) : undefined)
        ?? (auth.SignedIn && typeof auth.SignedIn === "object" ? (auth.SignedIn as Record<string, unknown>) : undefined)
        ?? auth;
      const acct = typeof signedInObj.account_id === "string"
        ? signedInObj.account_id
        : typeof signedInObj.accountId === "string"
          ? signedInObj.accountId
          : undefined;
      const dev = typeof signedInObj.device_id === "string"
        ? signedInObj.device_id
        : typeof signedInObj.deviceId === "string"
          ? signedInObj.deviceId
          : undefined;
      this.accountId = acct && acct.length > 0 ? acct : undefined;
      this.deviceId = dev && dev.length > 0 ? dev : undefined;
    }
    this.emit({ type: "connection", state: this.connection() });
    this.emit({ type: "machines" });
    this.emit({ type: "threads" });
    this.emit({ type: "subtasks" });
    this.emit({ type: "usage" });
    for (const id of Object.keys(payload.threadDetails ?? {})) {
      this.emit({ type: "thread", threadId: id });
    }
  }

  private emit(event: DataEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private async dispatchAction(action: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resp = await fetch(`${this.config.baseUrl}/api/desktop/action`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(action),
    });
    const data = (await resp.json()) as {
      ok?: boolean;
      error?: string;
      outcome?: Record<string, unknown>;
      snapshot?: BridgeSnapshotPayload;
    };
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `Desktop bridge action failed (${resp.status})`);
    }
    if (data.snapshot) {
      this.applySnapshot(data.snapshot);
    }
    return data.outcome ?? {};
  }

  connection(): ConnectionState {
    return this.snapshot ? mapConnectionState(this.snapshot.state.connectionState) : "connecting";
  }

  machines(): Machine[] {
    if (!this.snapshot) return [];
    const projects = this.snapshot.state.projects ?? [];
    return (this.snapshot.state.machines ?? []).map(m => {
      const mProjects = projects
        .filter(p => p.machineId === m.id)
        .map(p => ({
          id: p.id,
          name: p.name,
          path: p.path,
          ...(p.branch ? { branch: p.branch } : {}),
        }));
      const disabledRuntimes = m.runtimes
        .filter(rt => !rt.enabled)
        .map(rt => normalizeRuntimeId(rt.id));
      const permissionCaps: Partial<Record<RuntimeId, PermissionMode>> = {};
      for (const rt of m.runtimes) {
        if (rt.permissionCap) {
          permissionCaps[normalizeRuntimeId(rt.id)] = normalizePermissionMode(rt.permissionCap);
        }
      }
      const permissionCap = m.permissionCap ? normalizePermissionMode(m.permissionCap) : undefined;
      return {
        id: m.id,
        name: m.name,
        os: m.platform.toLowerCase().includes("mac") ? "macOS" : "Linux",
        online: m.online,
        lastSeen: m.online ? "刚刚" : formatClock(m.lastSeenMs),
        lastSeenAt: m.lastSeenMs,
        ...(permissionCap ? { permissionCap } : {}),
        ...(Object.keys(permissionCaps).length > 0 ? { permissionCaps } : {}),
        disabledRuntimes,
        supportsWorktree: true,
        supportsScratch: true,
        projects: mProjects,
        runtimes: m.runtimes.map(rt => {
          const rtId = normalizeRuntimeId(rt.id);
          const quotaMatch = this.snapshot?.state.usage?.quotas?.find(
            q => normalizeRuntimeId(q.runtime) === rtId,
          );
          const remaining = typeof rt.remainingFraction === "number"
            ? rt.remainingFraction
            : quotaMatch && typeof quotaMatch.remainingFraction === "number"
              ? quotaMatch.remainingFraction
              : null;
          const isLimited = Boolean(rt.limited || (remaining !== null && remaining <= 0));
          const now = Date.now();
          return {
            id: rtId,
            version: rt.version ?? "",
            login: rt.loggedIn ? "logged_in" : "logged_out",
            healthy: rt.healthy,
            accountCount: rt.loggedIn ? 1 : 0,
            limits: remaining !== null || isLimited
              ? [{ window: "five_hour", remaining, resetAt: now + 3_600_000, observedAt: now, limited: isLimited }]
              : [],
            models: (rt.models ?? []).map(mod => {
              const ctxText = typeof mod.contextWindow === "number" && mod.contextWindow > 0
                ? mod.contextWindow >= 1_000_000
                  ? `${Math.round(mod.contextWindow / 1_000_000)}M 上下文`
                  : `${Math.round(mod.contextWindow / 1000)}k 上下文`
                : undefined;
              const desc = mod.description?.trim() || ctxText;
              const validEffortSet = new Set(["low", "medium", "high", "xhigh", "max"] as const);
              type EffortId = "low" | "medium" | "high" | "xhigh" | "max";
              const isEffort = (v: string): v is EffortId => validEffortSet.has(v as EffortId);
              const rawEfforts = Array.isArray(mod.efforts) ? mod.efforts.filter(isEffort) : [];
              const efforts = rawEfforts.length > 0 ? rawEfforts : undefined;
              const defaultEffort: EffortId | undefined =
                mod.defaultEffort && isEffort(mod.defaultEffort) && efforts?.includes(mod.defaultEffort)
                  ? mod.defaultEffort
                  : efforts?.includes("medium")
                    ? "medium"
                    : efforts?.[0];
              return {
                id: mod.id,
                label: mod.label,
                ...(desc ? { description: desc } : {}),
                ...(mod.isDefault ? { default: true } : {}),
                ...(efforts ? { efforts } : {}),
                ...(defaultEffort ? { defaultEffort } : {}),
                ...(mod.fastOutput ? { fast: true } : {}),
              };
            }),
          };
        }),
      };
    });
  }

  private mapThreadSummary(t: RustThreadSummary, detail?: RustThreadDetail): ThreadSummary {
    const rtId = normalizeRuntimeId(t.runtime);
    const rtInfo = runtimeMeta(rtId);
    const waiting = new Set<WaitingKind>();
    if (detail) {
      for (const raw of detail.timeline) {
        const k = raw.kind;
        if (k === "approval_request" && raw.status === "pending") waiting.add("approval");
        else if (k === "question_card" && raw.answered === false) waiting.add("question");
        else if (k === "plan_review" && raw.status === "pending") waiting.add("plan");
        else if (k === "secret_request" && raw.status === "pending") waiting.add("secret");
      }
    }
    const badge: ThreadBadge =
      waiting.size > 0
        ? "waiting_approval"
        : detail?.isRunning
          ? "running"
          : t.unreadCount > 0
            ? "new_result"
            : null;
    return {
      id: t.id,
      title: t.title,
      location: {
        machineId: t.machineId,
        machineName: t.machineName,
        runtimeId: rtId,
        runtime: rtInfo.label,
        project: t.projectName ?? "工作区",
        ...(t.projectId ? { projectId: t.projectId } : {}),
        path: "",
        branch: t.branch ?? "main",
        workspaceMode: normalizeWorkspaceMode(t.workspaceMode),
        model: t.model,
        ...(t.effort ? { effort: t.effort } : {}),
        ...(t.fast ? { fast: true } : {}),
        permissionMode: normalizePermissionMode(t.permissionMode),
      },
      ...(typeof t.runtimeEpoch === "number" ? { runtimeEpoch: t.runtimeEpoch } : {}),
      updatedAt: t.updatedAtMs,
      badge,
      unread: t.unreadCount,
      messageCount: detail?.timeline.length ?? 0,
      waiting: [...waiting],
      archived: t.archived,
      pinned: t.pinned,
      running: Boolean(detail?.isRunning),
      lastPreview: t.preview,
    };
  }

  threads(): ThreadSummary[] {
    if (!this.snapshot) return [];
    const details = this.snapshot.threadDetails ?? {};
    return (this.snapshot.state.threads ?? []).map(t => this.mapThreadSummary(t, details[t.id]));
  }

  private mapSubtaskView(sub: RustSubtaskView): SubtaskItem {
    const rtId = normalizeRuntimeId(sub.runtime);
    const phase = mapSubtaskPhase(sub.phase);
    const machineView = sub.machineId
      ? this.snapshot?.state.machines?.find(m => m.id === sub.machineId)
      : undefined;
    const rtView = machineView?.runtimes?.find(r => normalizeRuntimeId(r.id) === rtId);
    const capRaw = rtView?.permissionCap ?? machineView?.permissionCap;
    const capMode = capRaw ? normalizePermissionMode(capRaw) : undefined;
    const modeRank = (m: PermissionMode) =>
      m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
    const rawMode: PermissionMode = sub.permissionMode
      ? normalizePermissionMode(sub.permissionMode)
      : "auto_edit";
    const effectiveMode: PermissionMode = capMode && modeRank(rawMode) > modeRank(capMode)
      ? capMode
      : rawMode;
    return {
      kind: "subtask",
      id: sub.id,
      parentThreadId: sub.threadId,
      parentThreadTitle: sub.threadTitle,
      ...(sub.childThreadId ? { childThreadId: sub.childThreadId } : {}),
      title: sub.title,
      ...(sub.machineId ? { machineId: sub.machineId } : {}),
      machine: sub.machineName || "本机",
      machineOnline: sub.machineOnline ?? true,
      runtime: runtimeMeta(rtId).label,
      permissionMode: effectiveMode,
      state: mapSubtaskState(sub.status),
      ...(phase ? { phase } : {}),
      ...(sub.currentAction ? { currentAction: sub.currentAction } : {}),
      ...(sub.dependsOn && sub.dependsOn.length > 0 ? { dependsOn: sub.dependsOn } : {}),
      ...(sub.progressTotal && sub.progressTotal > 0
        ? { progress: { completed: sub.progressCompleted ?? 0, total: sub.progressTotal } }
        : {}),
      ...(sub.blockingReason ? { blockingReason: sub.blockingReason } : {}),
      ...(sub.errorDetail ? { errorDetail: sub.errorDetail } : {}),
      ...(sub.resultSummary ? { resultSummary: sub.resultSummary } : {}),
      ...(sub.attempt ? { attempt: sub.attempt } : {}),
      ...(sub.attemptId ? { attemptId: sub.attemptId } : {}),
      ...(sub.canRetry ? { canRetry: true } : {}),
      summary: sub.latestOutput,
      updatedAt: sub.updatedAtMs,
      ts: sub.updatedAtMs,
    };
  }

  thread(threadId: ThreadId): ThreadSnapshot | undefined {
    if (!this.snapshot) return undefined;
    const detail = this.snapshot.threadDetails?.[threadId];
    if (!detail) return undefined;
    const summary = this.mapThreadSummary(detail.summary, detail);
    const subtasksById = new Map((this.snapshot.state.subtasks ?? []).map(s => [s.id, s]));
    const previews = this.snapshot.artifactPreviews ?? {};

    const items: TimelineItem[] = [];
    const fileDiffs: UnifiedFileDiff[] = [];
    for (const raw of detail.timeline) {
      const kind = String(raw.kind ?? "");
      const id = String(raw.id ?? "");
      const ts = Number(raw.ts_ms ?? raw.tsMs ?? Date.now());
      if (kind === "user_message") {
        items.push({
          kind: "user",
          id,
          md: String(raw.text ?? ""),
          ts,
          from: "这台设备",
        });
      } else if (kind === "assistant_message") {
        items.push({
          kind: "assistant",
          id,
          md: String(raw.markdown ?? ""),
          streaming: Boolean(raw.streaming),
          ...(raw.interrupted ? { interrupted: true } : {}),
          ts,
        });
      } else if (kind === "reasoning") {
        items.push({
          kind: "reasoning",
          id,
          summary: String(raw.summary ?? "思考过程"),
          text: String(raw.text ?? ""),
          durationMs: Number(raw.duration_ms ?? raw.durationMs ?? 0),
          ts,
        });
      } else if (kind === "tool_call") {
        const statusRaw = String(raw.status ?? "completed").toLowerCase();
        const status = statusRaw === "failed" || statusRaw === "error"
          ? "failed"
          : statusRaw === "running"
            ? "running"
            : "ok";
        const ms = Number(raw.duration_ms ?? raw.durationMs ?? 0);
        items.push({
          kind: "tool_run",
          id,
          summary: String(raw.title ?? raw.tool ?? "工具调用"),
          ts,
          steps: [
            {
              id: `${id}_step`,
              kind: "shell",
              status,
              title: String(raw.title ?? raw.tool ?? "执行"),
              ...(typeof raw.command === "string" ? { code: raw.command } : {}),
              ...(typeof raw.output === "string" ? { output: raw.output } : {}),
              duration: ms > 0 ? `${(ms / 1000).toFixed(1)}s` : "0.1s",
            },
          ],
        });
      } else if (kind === "file_edit") {
        const filePath = String(raw.path ?? "");
        const diffText = String(raw.diff ?? "");
        const lines: DiffLine[] = diffText
          .split("\n")
          .filter((l, idx, arr) => idx < arr.length - 1 || l.length > 0)
          .map(line => {
            if (line.startsWith("@@")) return { type: "hunk" as const, text: line };
            if (line.startsWith("+") && !line.startsWith("+++")) return { type: "add" as const, text: line.slice(1) };
            if (line.startsWith("-") && !line.startsWith("---")) return { type: "del" as const, text: line.slice(1) };
            return { type: "context" as const, text: line.startsWith(" ") ? line.slice(1) : line };
          });
        const diffObj: UnifiedFileDiff = {
          path: filePath,
          kind: "update",
          added: Number(raw.additions ?? lines.filter(l => l.type === "add").length),
          removed: Number(raw.deletions ?? lines.filter(l => l.type === "del").length),
          lines,
        };
        if (filePath) fileDiffs.push(diffObj);
        items.push({
          kind: "tool_run",
          id,
          summary: String(raw.summary ?? `编辑 ${filePath}`),
          ts,
          steps: [
            {
              id: `${id}_edit`,
              kind: "edit",
              status: "ok",
              title: String(raw.summary ?? `编辑 ${filePath}`),
              code: filePath,
              duration: "0.2s",
              diff: diffObj,
            },
          ],
        });
      } else if (kind === "approval_request") {
        const stRaw = String(raw.status ?? "pending");
        const state: ApprovalItem["state"] =
          stRaw === "approved_once" || stRaw === "approved_session"
            ? "approved"
            : stRaw === "denied"
              ? "declined"
              : "pending";
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const decisionId = typeof (raw.decision_id ?? raw.decisionId) === "string"
          ? String(raw.decision_id ?? raw.decisionId)
          : undefined;
        items.push({
          kind: "approval",
          id: requestId,
          requestId,
          bindDigest: requestId,
          type: String(raw.tool ?? "").includes("file") ? "file_change" : "command",
          who: `${summary.location.runtime} · ${summary.location.machineName}`,
          cwd: summary.location.project,
          command: String(raw.command ?? raw.title ?? ""),
          reason: String(raw.reason ?? raw.title ?? ""),
          state,
          ...(decisionId
            ? {
                receipt: {
                  decision: stRaw === "denied" ? "decline" : stRaw === "approved_session" ? "approve_session" : "approve_once",
                  by: "Bosun Desktop",
                  at: ts,
                  signaturePreview: decisionId.slice(0, 12),
                },
              }
            : {}),
          ts,
        });
      } else if (kind === "question_card") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const opts = Array.isArray(raw.options)
          ? (raw.options as { id?: string; label?: string; description?: string }[]).map(o => ({
              label: String(o.label ?? o.id ?? ""),
              ...(o.description ? { description: o.description } : {}),
            }))
          : [];
        const qItem: QuestionItem = {
          kind: "question",
          id: requestId,
          machine: summary.location.machineName,
          runtime: summary.location.runtime,
          state: raw.answered ? "answered" : "waiting",
          questions: [
            {
              id: "q0",
              header: "确认项",
              prompt: String(raw.prompt ?? ""),
              multiSelect: Boolean(raw.multi_select ?? raw.multiSelect),
              allowOther: true,
              options: opts,
            },
          ],
          ts,
        };
        items.push(qItem);
      } else if (kind === "plan_review") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const stRaw = String(raw.status ?? "pending");
        const steps = Array.isArray(raw.steps) && raw.steps.length > 0
          ? (raw.steps as string[])
          : String(raw.markdown ?? "")
              .split("\n")
              .map(l => l.replace(/^\s*\d+\.\s*/, "").trim())
              .filter(l => l.length > 0 && !l.startsWith("#"));
        const mode = summary.location.permissionMode;
        const machineView = this.snapshot?.state.machines?.find(m => m.id === summary.location.machineId);
        const rtView = machineView?.runtimes?.find(r => normalizeRuntimeId(r.id) === summary.location.runtimeId);
        const capRaw = rtView?.permissionCap ?? machineView?.permissionCap;
        const capMode = capRaw ? normalizePermissionMode(capRaw) : undefined;
        const modeRank = (m: PermissionMode) =>
          m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
        const rawAllowed = Array.isArray(raw.allowed_modes ?? raw.allowedModes)
          ? ((raw.allowed_modes ?? raw.allowedModes) as string[]).map(normalizePermissionMode)
          : [];
        const baseModes: PermissionMode[] = rawAllowed.length > 0
          ? rawAllowed
          : mode === "read_only"
            ? ["read_only"]
            : mode === "approval_required"
              ? ["read_only", "approval_required"]
              : mode === "auto_edit"
                ? ["read_only", "approval_required", "auto_edit"]
                : ["read_only", "approval_required", "auto_edit", "full_access"];
        const allowedModes: PermissionMode[] = capMode
          ? baseModes.filter(m => modeRank(m) <= modeRank(capMode))
          : baseModes;
        const effectiveCurrentMode: PermissionMode = capMode && modeRank(mode) > modeRank(capMode)
          ? capMode
          : mode;
        const chosenModeRaw = typeof (raw.chosen_mode ?? raw.chosenMode) === "string"
          ? normalizePermissionMode(String(raw.chosen_mode ?? raw.chosenMode))
          : undefined;
        const rawDecisions = Array.isArray(raw.decisions)
          ? (raw.decisions as Record<string, unknown>[])
              .filter(d => typeof d.id === "string" && typeof d.question === "string" && Array.isArray(d.options))
              .map(d => ({
                id: String(d.id),
                question: String(d.question),
                options: (d.options as unknown[]).filter((o): o is string => typeof o === "string"),
                ...(typeof d.recommended === "string" ? { recommended: d.recommended } : {}),
                ...(typeof d.chosen === "string" ? { chosen: d.chosen } : {}),
              }))
          : undefined;
        const pItem: PlanReviewItem = {
          kind: "plan_review",
          id: requestId,
          requestId,
          ...(typeof raw.bind === "string" && raw.bind ? { bindDigest: raw.bind } : {}),
          ...(typeof (raw.plan_hash ?? raw.planHash) === "string"
            ? { planHash: String(raw.plan_hash ?? raw.planHash) }
            : {}),
          machine: summary.location.machineName,
          runtime: summary.location.runtime,
          title: String(raw.title ?? "执行计划"),
          steps,
          ...(rawDecisions && rawDecisions.length > 0 ? { decisions: rawDecisions } : {}),
          continuousAutoRun: Boolean(raw.continuous_auto_run ?? raw.continuousAutoRun),
          allowedModes: allowedModes.length > 0 ? allowedModes : ["read_only"],
          currentMode: effectiveCurrentMode,
          ...(chosenModeRaw ? { chosenMode: chosenModeRaw } : {}),
          state: stRaw === "approved" ? "approved" : stRaw === "changes_requested" ? "declined" : "waiting",
          ...(typeof raw.feedback === "string" && raw.feedback ? { feedback: raw.feedback } : {}),
          ...(stRaw === "approved"
            ? {
                resolution: `已一次确认 · 按「${PERMISSION_MODE_META[chosenModeRaw ?? mode].shortLabel}」连续执行（0 次逐步弹窗）`,
              }
            : stRaw === "changes_requested" && typeof raw.feedback === "string" && raw.feedback
              ? { resolution: `已发回修改：${raw.feedback}` }
              : {}),
          ts,
        };
        items.push(pItem);
      } else if (kind === "secret_request") {
        const requestId = String(raw.request_id ?? raw.requestId ?? id);
        const stRaw = String(raw.status ?? "pending");
        const sItem: SecretItem = {
          kind: "secret",
          id: requestId,
          machine: summary.location.machineName,
          runtime: summary.location.runtime,
          label: String(raw.env_name ?? raw.envName ?? "SECRET"),
          reason: String(raw.description ?? ""),
          consumer: { kind: "http", host: summary.location.machineName },
          login: null,
          ttlHours: 2,
          state: stRaw === "submitted" ? "saved" : stRaw === "cancelled" ? "declined" : "waiting",
          ts,
        };
        items.push(sItem);
      } else if (kind === "subtask_card") {
        const subId = String(raw.subtask_id ?? raw.subtaskId ?? id);
        const full = subtasksById.get(subId);
        if (full) {
          items.push(this.mapSubtaskView(full));
        } else {
          items.push({
            kind: "subtask",
            id: subId,
            parentThreadId: threadId,
            parentThreadTitle: summary.title,
            title: String(raw.title ?? "子任务"),
            machine: summary.location.machineName,
            machineOnline: true,
            runtime: summary.location.runtime,
            state: mapSubtaskState(String(raw.status ?? "running")),
            summary: String(raw.summary ?? ""),
            updatedAt: ts,
            ts,
          });
        }
      } else if (kind === "artifact_card") {
        const artifactId = String(raw.artifact_id ?? raw.artifactId ?? id);
        const previewHtml = previews[artifactId];
        items.push({
          kind: "artifact",
          id: artifactId,
          title: String(raw.title ?? "Artifact"),
          artifactKind: "html",
          version: 1,
          bytes: Number(raw.byte_len ?? raw.byteLen ?? previewHtml?.length ?? 0),
          mime: "text/html",
          state: "active",
          ...(previewHtml ? { previewHtml } : {}),
          ts,
        });
      } else if (kind === "notice") {
        const toneRaw = String(raw.tone ?? "info");
        const tone = toneRaw === "error" ? "danger" : toneRaw === "warning" ? "warning" : toneRaw === "info" ? "info" : "neutral";
        items.push({
          kind: "notice",
          id,
          tone,
          title: String(raw.text ?? ""),
          body: "",
          ts,
        });
      }
    }

    if (
      detail.isRunning &&
      detail.streamingText &&
      !items.some(item => item.kind === "assistant" && item.streaming)
    ) {
      items.push({
        kind: "assistant",
        id: `${threadId}_stream`,
        md: detail.streamingText,
        streaming: true,
        ts: Date.now(),
      });
    }

    return {
      summary,
      items,
      queued: (detail.queuedMessages ?? []).map(q => ({
        id: q.id,
        text: q.text,
        createdAt: q.queuedAtMs,
      })),
      ...(typeof detail.contextUsedTokens === "number" ? { contextUsedTokens: detail.contextUsedTokens } : {}),
      ...(typeof detail.contextLimitTokens === "number" ? { contextLimitTokens: detail.contextLimitTokens } : {}),
      ...(Array.isArray(detail.changedFiles) ? { changedFiles: detail.changedFiles } : {}),
      ...(fileDiffs.length > 0 ? { fileDiffs } : {}),
    };
  }

  attentionItems(): AttentionItem[] {
    if (!this.snapshot) return [];
    const threadsById = new Map((this.snapshot.state.threads ?? []).map(t => [t.id, t]));
    const subtasksById = new Map((this.snapshot.state.subtasks ?? []).map(s => [s.id, s]));
    return (this.snapshot.state.attention ?? []).map(a => {
      const kind: WaitingKind =
        a.kind === "question"
          ? "question"
          : a.kind === "plan_review"
            ? "plan"
            : a.kind === "secret"
              ? "secret"
              : "approval";
      const sub = a.kind === "subtask_input" ? subtasksById.get(a.requestId) : undefined;
      const thr = threadsById.get(a.threadId);
      const machineId = sub?.machineId ?? thr?.machineId ?? "";
      const runtimeId = normalizeRuntimeId(sub?.runtime ?? thr?.runtime);
      return {
        id: a.id,
        threadId: a.threadId,
        threadTitle: a.threadTitle,
        machineId,
        machineName: a.machineName,
        runtime: runtimeMeta(runtimeId).label,
        kind,
        itemId: a.requestId,
        title: a.title,
        subtitle: a.subtitle,
        ts: a.createdAtMs,
      };
    });
  }

  subtasks(): SubtaskItem[] {
    if (!this.snapshot) return [];
    return (this.snapshot.state.subtasks ?? []).map(s => this.mapSubtaskView(s));
  }

  usage(filter: { range: UsageRange; machineId: MachineId | null; runtime: RuntimeLabel | null }): UsageSnapshot {
    const u = this.snapshot?.state.usage;
    if (!u) {
      return {
        range: filter.range,
        sessions: 0,
        activeRuntimes: [],
        totalCostUsd: 0,
        totalTokens: 0,
        tokenSplit: { cacheRead: 0, cacheWrite: 0, output: 0, uncachedInput: 0, cacheSavingsUsd: 0 },
        buckets: [],
        models: [],
        limits: [],
      };
    }

    const buckets: UsageBucket[] = (u.daily ?? []).map((d, i) => ({
      key: `${filter.range}:${i}`,
      label: d.date,
      byRuntimeCost: {
        "Claude Code": d.claudeCostUsd,
        Codex: d.codexCostUsd,
        Antigravity: d.agyCostUsd,
      },
      byRuntimeTokens: {
        "Claude Code": d.claudeTokens,
        Codex: d.codexTokens,
        Antigravity: d.agyTokens,
      },
    }));

    const models: UsageModelRow[] = (u.byRuntime ?? []).map(r => ({
      model: r.label,
      runtime: runtimeMeta(normalizeRuntimeId(r.runtime)).label,
      costUsd: r.costUsd,
      tokens: r.totalTokens,
      shareCost: u.totalCostUsd > 0 ? r.costUsd / u.totalCostUsd : 0,
      shareTokens: u.totalTokens > 0 ? r.totalTokens / u.totalTokens : 0,
    }));

    const limits: QuotaLimitItem[] = (u.quotas ?? []).map(q => ({
      id: q.id,
      machineId: "",
      machineName: "桌面端",
      runtimeId: normalizeRuntimeId(q.runtime),
      runtime: runtimeMeta(normalizeRuntimeId(q.runtime)).label,
      windowLabel: q.label,
      kind: "percent",
      remainingPct: Math.round(q.remainingFraction * 100),
      limited: q.remainingFraction <= 0,
    }));

    const cacheRead = Math.round(u.totalTokens * 0.65);
    const cacheWrite = Math.round(u.totalTokens * 0.09);
    const output = Math.round(u.totalTokens * 0.14);
    const uncachedInput = Math.max(0, u.totalTokens - cacheRead - cacheWrite - output);

    return {
      range: filter.range,
      sessions: u.activeSessions,
      activeRuntimes: ["Claude Code", "Codex", "Antigravity"],
      totalCostUsd: u.totalCostUsd,
      totalTokens: u.totalTokens,
      tokenSplit: {
        cacheRead,
        cacheWrite,
        output,
        uncachedInput,
        cacheSavingsUsd: Number((u.totalCostUsd * 0.38).toFixed(2)),
      },
      buckets,
      models,
      limits,
    };
  }

  devices(): DeviceRosterItem[] {
    return this.machines().map((m, idx) => ({
      device: m.id,
      name: m.name,
      role: "machine" as const,
      platform: `${m.os} · bosund`,
      addedAt: m.lastSeenAt ?? Date.now(),
      current: idx === 0,
      online: m.online,
      securityCode: ["BOSN", "DESK", "E2EE", "LOCAL"],
    }));
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    await this.dispatchAction({
      kind: "sendMessage",
      threadId,
      text,
      attachments: (attachments ?? []).map(a => ({ id: a.id, name: a.name, mime: a.mime, bytes: a.bytes })),
    });
  }

  async steer(threadId: ThreadId, text: string): Promise<void> {
    await this.dispatchAction({ kind: "steer", threadId, text });
  }

  async queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    await this.dispatchAction({
      kind: "queueMessage",
      threadId,
      text,
      attachments: (attachments ?? []).map(a => ({ id: a.id, name: a.name, mime: a.mime, bytes: a.bytes })),
    });
  }

  async editQueued(_threadId: ThreadId, _queuedId: string, _text: string): Promise<void> {
    // Queue editing not yet exposed as a separate ClientAction in Rust engine.
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    await this.dispatchAction({ kind: "removeQueued", threadId, queuedId });
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    await this.dispatchAction({ kind: "interrupt", threadId });
  }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt> {
    const outcome = await this.dispatchAction({
      kind: "approve",
      threadId,
      requestId: itemId,
      decision,
    });
    return {
      decision,
      by: "Bosun Desktop",
      at: Date.now(),
      signaturePreview: String(outcome.decisionId ?? "signed").slice(0, 12),
      ...(feedback ? { feedback } : {}),
    };
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const first = answer ? Object.values(answer)[0] : undefined;
    await this.dispatchAction({
      kind: "answerQuestion",
      threadId,
      requestId: itemId,
      selected: first?.selected ?? [],
      freeform: first?.other ?? null,
    });
  }

  async reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void> {
    if (decision.start) {
      await this.dispatchAction({
        kind: "reviewPlan",
        threadId,
        requestId: itemId,
        start: true,
        mode: decision.mode,
        ...(decision.steps ? { steps: decision.steps } : {}),
        ...(decision.decisions ? { decisions: decision.decisions } : {}),
      });
    } else {
      await this.dispatchAction({
        kind: "reviewPlan",
        threadId,
        requestId: itemId,
        start: false,
        feedback: decision.feedback,
      });
    }
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, _delivery: SecretDelivery): Promise<void> {
    await this.dispatchAction({
      kind: "provideSecret",
      threadId,
      requestId: itemId,
      value,
    });
  }

  async declineSecret(_threadId: ThreadId, _itemId: string): Promise<void> {
    // Decline handled locally if unsupported by remote engine.
  }

  private findSubtaskThreadId(subtaskId: string): string {
    return this.subtasks().find(s => s.id === subtaskId)?.parentThreadId ?? "";
  }

  async replyToSubtask(subtaskId: string, text: string): Promise<void> {
    await this.dispatchAction({
      kind: "replySubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
      text,
    });
  }

  async approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void> {
    if (decision === "decline") {
      await this.cancelSubtask(subtaskId);
    } else {
      await this.replyToSubtask(subtaskId, "Approved");
    }
  }

  async cancelSubtask(subtaskId: string): Promise<void> {
    await this.dispatchAction({
      kind: "cancelSubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
    });
  }

  async retrySubtask(subtaskId: string): Promise<void> {
    await this.dispatchAction({
      kind: "retrySubtask",
      threadId: this.findSubtaskThreadId(subtaskId),
      subtaskId,
    });
  }

  async openArtifactExternal(threadId: ThreadId, artifactId: string): Promise<void> {
    await this.dispatchAction({
      kind: "openArtifact",
      threadId,
      artifactId,
      openBrowser: true,
    });
  }

  async createThread(input: CreateThreadInput): Promise<ThreadId> {
    const outcome = await this.dispatchAction({
      kind: "createThread",
      machineId: input.machineId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      workspaceMode: input.workspaceMode,
      runtimeId: input.runtimeId,
      ...(input.model ? { model: input.model } : {}),
      permissionMode: input.permissionMode,
      text: input.text,
    });
    return String(outcome.threadId ?? "");
  }

  async setThreadModel(threadId: ThreadId, choice: ModelChoice): Promise<void> {
    const existing = this.snapshot?.state.threads?.find(t => t.id === threadId);
    const expectedRuntimeEpoch =
      typeof existing?.runtimeEpoch === "number" ? existing.runtimeEpoch : undefined;
    await this.dispatchAction({
      kind: "setThreadModel",
      threadId,
      ...(choice.runtimeId ? { runtimeId: choice.runtimeId } : {}),
      ...(expectedRuntimeEpoch !== undefined ? { expectedRuntimeEpoch } : {}),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      ...(choice.fast !== undefined ? { fast: choice.fast } : {}),
    });
  }

  async setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void> {
    await this.dispatchAction({ kind: "setThreadPermissionMode", threadId, mode });
  }

  async markThreadRead(threadId: ThreadId): Promise<void> {
    await this.dispatchAction({ kind: "markThreadRead", threadId });
  }

  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<void> {
    await this.dispatchAction({ kind: "setThreadPinned", threadId, pinned });
  }

  async setThreadArchived(threadId: ThreadId, archived: boolean): Promise<void> {
    await this.dispatchAction({ kind: "setThreadArchived", threadId, archived });
  }

  async setWorkspaceCleanup(): Promise<void> {
    // Managed by daemon policy.
  }

  async refreshUsage(): Promise<void> {
    await this.bootstrap();
  }

  close(): void {
    this.closed = true;
    this.abortController?.abort();
    this.listeners.clear();
  }
}
