// P3 Zero-Click Local Mode Types, Pure Presentation Rules & Account Transition Contracts.
// Kept 100% pure TypeScript (no NSH imports) so both apps/client and root bun tests can import it directly.

import type { DataSource } from "../data/source";
import type { WriterLocalAttachmentReader } from "../data/attachment-storage";
import { waitForPair, type Checkpoint, type JoinRequest } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";

export type LocalChannel = "production" | "staging";

export interface OtherDataDirectory {
  path: string;
  reason: "other_account" | "unrecognized" | "non_bosund_lock" | "other_user";
}

export type LocalMachineState =
  | { status: "starting"; startedAt: number; version?: string; otherDataDirs: readonly OtherDataDirectory[] }
  | {
      status: "ready";
      device: string;
      version: string;
      channel: LocalChannel;
      socketPath: string;
      dataDir: string;
      daemonInstanceId: string;
      mode: "local" | "signed_in";
      otherDataDirs: readonly OtherDataDirectory[];
    }
  | { status: "restarting"; device?: string; version?: string; otherDataDirs: readonly OtherDataDirectory[] }
  /** Turned off by the person, or, with `reason`, a build that has no service to turn on. */
  | { status: "disabled"; reason?: string; version?: string; otherDataDirs: readonly OtherDataDirectory[] }
  | { status: "newer_version_running"; runningVersion: string; otherDataDirs: readonly OtherDataDirectory[] }
  | { status: "schema_too_new"; schemaVersion: number; otherDataDirs: readonly OtherDataDirectory[] }
  | { status: "failed"; reason: string; version?: string; otherDataDirs: readonly OtherDataDirectory[] };

export interface LocalMachinePort {
  /** Current state snapshot. */
  snapshot(): LocalMachineState;
  /** Subscribe to state transitions. */
  subscribe(listener: (next: LocalMachineState) => void): () => void;
  /**
   * Ensure the bundled same-channel bosund is running and ready (zero-prompt takeover).
   * Automatically absorbs foreign_installation / service_manager_unavailable / operation_in_progress.
   */
  ensureReady(options?: { explicitEnable?: boolean; account?: string | null }): Promise<LocalMachineState>;
  /** Gracefully restart the local daemon and re-attach. */
  restart(): Promise<LocalMachineState>;
  /** Explicitly disable auto-start until the user clicks 启用 in Settings -> 这台 Mac. */
  disable(): Promise<LocalMachineState>;
  /** Re-enable auto-start after explicit disable and start immediately. */
  enable(): Promise<LocalMachineState>;
}

/** Optional thin banner shown above/below the composer in NewThreadView (P3.A.3). */
export type LocalStartupBanner =
  | { kind: "starting"; text: string }
  | { kind: "failed"; text: string; canRetry: boolean }
  | { kind: "disabled"; text: string }
  | { kind: "newer_version"; text: string }
  | { kind: "schema_too_new"; text: string };

export const STARTUP_BANNER_DELAY_MS = 300;

/**
 * Pure presentation rule for the non-blocking startup line in NewThreadView (P3.A.3):
 * - Hidden while starting for the first 300ms (zero flash on fast local launches).
 * - Shows "正在启动本机…" only if startup exceeds 300ms.
 * - Shows concise inline reason + 重试 on failure, without blocking input.
 * - Hidden once ready.
 */
export function localStartupBanner(state: LocalMachineState, now: number): LocalStartupBanner | null {
  switch (state.status) {
    case "ready":
      return null;
    case "starting":
      return now - state.startedAt >= STARTUP_BANNER_DELAY_MS
        ? { kind: "starting", text: "正在启动本机…" }
        : null;
    case "restarting":
      return { kind: "starting", text: "正在重启本机…" };
    case "failed":
      return { kind: "failed", text: state.reason || "本机服务启动失败", canRetry: true };
    case "disabled":
      return { kind: "disabled", text: state.reason ?? "已停用这台 Mac，可在「设置 → 这台 Mac」重新启用" };
    case "newer_version_running":
      return { kind: "newer_version", text: `已有新版本 Bosun（${state.runningVersion}）在运行，请使用该版本` };
    case "schema_too_new":
      return { kind: "schema_too_new", text: "本机数据由更新版本的 Bosun 创建，请更新 Bosun 后再打开" };
  }
}

export const NO_BUNDLED_SERVICE_REASON = "此版本未内置本机服务。请登录账号，再在要运行 Agent 的机器上执行 bosun join。";

/** The port of a build packaged without its helper: nothing to start, so the state is settled from the first read. */
export function absentLocalMachine(): LocalMachinePort {
  const state: LocalMachineState = { status: "disabled", reason: NO_BUNDLED_SERVICE_REASON, otherDataDirs: [] };
  const settled = async () => state;
  return { snapshot: () => state, subscribe: () => () => {}, ensureReady: settled, restart: settled, disable: settled, enable: settled };
}

/**
 * Signed-out local session bundle handed directly to Desktop when no cloud account is signed in (P3.A.1 & P3.C).
 * Keeps zero network connections while exposing the exact same DataSource interface as signed-in sessions.
 */
export interface LocalAccountAttachment {
  account: string;
  relay: string;
  enrollMachine(request: JoinRequest, signal: AbortSignal, check?: (signal: AbortSignal) => Promise<void>): Promise<Checkpoint>;
}

export function localAttachmentProblem(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "本机服务响应超时";
  const code = error instanceof ProtocolError ? error.code : "failed";
  switch (code) {
    case "busy": return "本机服务正在处理另一项操作";
    case "wrong_account": return "本机服务已接入其他账号";
    case "local_unavailable": return "本机服务尚未就绪";
    case "timeout": return "本机服务响应超时";
    case "wrong_instance": return "本机服务已重新启动";
    case "unauthorized": return "无法验证本机服务或账号身份";
    case "unsupported_version":
    case "unknown_type": return "请更新本机服务后重试";
    case "missing_key": return "账号密钥尚未同步";
    case "revoked_device": return "这台机器已被移出账号";
    case "offline": return "中继暂时无法连接";
    case "invalid":
    case "wrong_device": return "无法验证本机服务的响应";
    default: return "暂时无法完成操作，请重试";
  }
}

export class LocalAccountDetachError extends Error {
  constructor(cause: unknown) {
    super(`退出未完成。${localAttachmentProblem(cause)}`, { cause });
  }
}

export interface LocalOnlySession {
  kind: "local";
  source: DataSource;
  localMachine: LocalMachinePort;
  /** Pre-login thread IDs retained as "本机线程" (P3.C.4). */
  localThreadIds?(): readonly string[];
  readWriterAttachment?: WriterLocalAttachmentReader;
  /** Called after cloud sign-in succeeds so this Mac's bosund joins the account automatically over local socket (0 extra approvals). */
  attachSignedInAccount?(target: LocalAccountAttachment, signal: AbortSignal): Promise<void>;
  /** Stop the account-scoped machine before retiring the desktop's account credentials. */
  detachSignedInAccount?(target: LocalAccountAttachment, signal: AbortSignal): Promise<void>;
  close(): void;
}

/** A signed-in thread can request a writer image while its same-host session is still opening. */
export function createWriterLocalSessionGate() {
  let opening: Promise<LocalOnlySession | null> | undefined;
  return {
    track(next: Promise<LocalOnlySession | null>) {
      opening = next;
      return next;
    },
    async read(input: Parameters<WriterLocalAttachmentReader>[0], signal: AbortSignal) {
      const session = opening && await waitForPair(opening, signal);
      return session?.readWriterAttachment?.(input, signal) ?? null;
    },
  };
}

/**
 * Queued first message typed while local bosund is still starting (P3.A.3).
 */
export interface QueuedFirstMessage {
  text: string;
  queuedAt: number;
}

/**
 * Normalize legacy local-service port errors so foreign_installation, service_manager_unavailable,
 * and operation_in_progress are NEVER surfaced as user choices (P3.B.8).
 */
export function humanLocalFailure(code: string): string {
  switch (code) {
    case "bundle_missing":
      return "应用包内缺少本机服务组件，请重新安装 Bosun";
    case "signature_invalid":
      return "本机服务签名校验失败，请重新安装 Bosun";
    case "build_mismatch":
      return "应用包内的本机服务与应用版本不匹配，请重新安装 Bosun";
    case "wrong_architecture":
      return "本机服务与当前芯片架构不匹配，请下载对应版本";
    case "startup_timeout":
      return "本机服务启动超时，已自动恢复旧状态";
    case "rollback_pending":
    case "local_daemon_rolled_back":
      return "新版本启动失败，已恢复到之前的服务";
    case "local_daemon_schema_too_new":
      return "本机数据由更新版本的 Bosun 创建，请更新 Bosun 后再打开";
    case "local_daemon_disabled":
      return "本机服务已停用";
    case "root_unsupported":
      return "不支持以 root 身份运行本机服务";
    case "foreign_installation":
      return "现有本机服务无法验证，未替换，请检查 Bosun Staging 安装";
    case "service_manager_unavailable":
      return "无法访问 macOS 的后台服务，请在当前用户的桌面会话中重试";
    case "operation_in_progress":
      return "本机服务正在启动或更新，请稍后重试";
    case "local_daemon_readiness_timeout":
      return "本机服务已尝试启动，但未能连接，请重试";
    case "local_daemon_start_timeout":
      return "本机服务启动等待超时，请重试";
    case "bootstrap_failed":
      return "macOS 未能启动本机服务，请重试";
    case "local_daemon_job_loaded":
      return "现有本机服务仍在运行，暂时无法换用此版本";
    case "local_daemon_state_locked":
      return "本机数据正在使用，请稍后重试";
    case "local_daemon_copy_failed":
      return "无法写入应用包内的本机服务，请重试";
    case "rollback_failed":
      return "本机服务启动失败，旧版本也未能恢复";
    default:
      return "本机服务暂时无法启动，请重试";
  }
}
