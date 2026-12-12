import { ProtocolError } from "@bosun/protocol";
import type { AccountData } from "./account-data";
import type { DataSource } from "../data/source";
import type { AccountDetails } from "./account";
import { linuxCredentialProblem, localProblem } from "./diagnostics";
import { classifyEnrollmentError, problemMessage, ungrantedHostMessage, unknownMessage } from "./errors";
import type { LocalAccountAttachment, LocalMachinePort, LocalOnlySession } from "./local-mode";
import type { StagingLocalServicePort } from "./staging-local-service";

// Only trusted client adapters construct this result, after checking the signed list, committing
// local credentials and making the necessary keys available to the account-scoped source.
export interface VerifiedEnrollment {
  kind: "verified";
  source: DataSource;
  accountLabel: string;
  readAccountData?(): Promise<AccountData>;
  readRelayHealth?(signal: AbortSignal): Promise<"ready" | "unavailable" | "unknown">;
  deviceLabel: string;
  pairing: SponsorAdapter;
  offerLocalMachine?: boolean;
  localAttachment?: LocalAccountAttachment;
  localMachine?: LocalMachinePort;
  stagingLocalService?: StagingLocalServicePort;
  /** Verified account facts and the actions this client can perform on them (settings → 账号与设备). */
  details?: AccountDetails;
  close(): void;
}

export type OAuthProvider = "github" | "google";

export interface AuthProviders {
  email: boolean;
  github: boolean;
  google: boolean;
  passkey: boolean;
  managedSync: boolean;
}

export interface ExistingAccount extends Pending {
  kind: "existing";
  resetByEmail?(signal: AbortSignal): Promise<VerifiedEnrollment>;
  email?: string;
  sponsorOnline: boolean;
  sponsorReachable?: boolean;
  pairV1?: boolean;
  hasPassphraseVault?: boolean;
  requestApproval(signal: AbortSignal, options?: { singleStep?: boolean }): Promise<PendingApproval<VerifiedEnrollment>>;
  recover(code: string, signal: AbortSignal): Promise<VerifiedEnrollment>;
  recoverWithPassphrase?(passphrase: string, signal: AbortSignal): Promise<VerifiedEnrollment>;
  /** Resets an unsynced legacy account via the authenticated email session and enables cloud sync. */
  resetSync?(signal: AbortSignal): Promise<VerifiedEnrollment>;
}

export interface FirstAccount extends Pending {
  kind: "first";
  prepare(signal: AbortSignal): Promise<PendingFirstDevice>;
  /** Seamless first-device completion (skips mandatory recovery code exam on clean devices). */
  completeAutomatically?(signal: AbortSignal): Promise<VerifiedEnrollment>;
}

interface Pending {
  // Nonthrowing, idempotent release of this attempt only. It must never undo a committed enrollment.
  close(): void;
}

export interface PendingFirstDevice extends Pending {
  /** Confirming this recovery code clears the other account's data from this device. */
  replacesLocalData?: boolean;
  // Generated locally; the one-based challenge index is randomly chosen by the pairing adapter.
  revealRecoveryCode(): readonly string[];
  challengeGroup: number;
  // Validate the group locally before submitting genesis or persisting keys. A mismatch is
  // retryable on this draft. Other failures are reconciled by a fresh authenticated resume.
  confirm(group: string, signal: AbortSignal): Promise<VerifiedEnrollment>;
}

export interface EnrollmentAdapter {
  // Reopen a previously verified enrollment. A missing identity returns null.
  resume(signal: AbortSignal, showCached?: (source: DataSource) => void): Promise<VerifiedEnrollment | null>;
  // P3 zero-click offline local session when signed out on desktop (zero network, zero login required).
  /** This build was packaged without a local service: sign-in leads, and nothing waits on this machine. */
  withoutLocalService?: boolean;
  openLocalSession?(signal: AbortSignal, options?: { existingOnly?: boolean }): Promise<LocalOnlySession | null>;
  // Resolve first/existing from the authenticated relay account, never from local state alone.
  // Closing this attempt releases its session references. A verified result owns its own source.
  signIn(signal: AbortSignal, credentials?: { email: string; otp: string }): Promise<FirstAccount | ExistingAccount | VerifiedEnrollment>;
  signInWithPasskey?(signal: AbortSignal): Promise<FirstAccount | ExistingAccount | VerifiedEnrollment>;
  /** Discover which sign-in methods the configured account service supports. */
  authProviders?(signal: AbortSignal): Promise<AuthProviders>;
  /** Native OAuth browser sign-in (GitHub / Google) completed via bosun://auth/callback. */
  signInWithOAuth?(
    provider: OAuthProvider,
    signal: AbortSignal,
    options?: { onReopenReady?: (reopen: () => void) => void },
  ): Promise<FirstAccount | ExistingAccount | VerifiedEnrollment>;
  sendSignInCode?(email: string, signal: AbortSignal): Promise<void>;
  /** Recover an existing account directly via its recovery code (32-char or B1) without requiring email/passkey/GitHub login. */
  recoverDirectly?(code: string, signal: AbortSignal): Promise<VerifiedEnrollment>;
  // Clear a local identity or store this build cannot read, after the person chose to. Local state only.
  discardLocal?(): Promise<void>;
  // Back up this device's local data and reset its credentials after explicit confirmation.
  resetLocalDevice?(): Promise<void>;
}

export interface JoinNotice {
  role?: "client" | "machine";
  id: string;
  expiresAt: number;
}

export interface SponsorPreviewInfo {
  device: string;
  role: "client" | "machine";
  name: string;
  platform: string;
  choices: readonly [string, string, string];
}

export interface PendingApproval<Result> extends Pending {
  sas: string;
  expiresAt: number;
  /** True on pairV1 joiner: completes automatically once sponsor taps the matching code. */
  autoCompleting?: boolean;
  /** Resolves to the verified enrollment on autoCompleting pairV1 joiner flows. */
  waitForCompletion?: Promise<Result>;
  /** Present on pairV1 sponsor: single-screen preview with 3-choice SAS buttons. */
  preview?: SponsorPreviewInfo;
  // The adapter must bind this decision to this handshake and enforce its deadline. For a
  // joining client it waits for sponsor approval and verifies the resulting enrollment.
  confirm(matches: boolean, signal: AbortSignal): Promise<Result | void>;
}

export interface JoinCandidate extends Pending {
  role?: "client" | "machine";
  device: string;
  name: string;
  platform: string;
  expiresAt?: number;
  confirm(signal: AbortSignal): Promise<void>;
  decline?(signal: AbortSignal): Promise<void>;
}

export interface MachineCandidate extends JoinCandidate {
  role: "machine";
  transport: "local" | "remote";
  // What the person compares with the machine's terminal before adding it: a one-line description
  // (system, architecture, runtimes) and the identification code, as groups. Both come from the
  // authenticated exchange. Without a code the confirmation does not claim one.
  detail?: string;
  idCode?: readonly string[];
  // Local pairing must bind the confirmation to the authenticated same-user socket and
  // machine identity. Remote pairing must reject a joiner claiming the client role.
  confirm(signal: AbortSignal): Promise<void>;
}

// A single-use rendezvous created by this client for a headless machine. The command carries
// only its public locator. Both devices compare the handshake SAS before authorizing membership.
export interface MachineInvite extends Pending {
  command: string;
  expiresAt: number;
  compare(signal: AbortSignal): Promise<PendingApproval<MachineCandidate>>;
}

export interface SponsorAdapter {
  canPairLocal?: boolean;
  // Every action rechecks that the sponsoring client is active and its verified list is not frozen.
  // Notices are authenticated and account-scoped. Display names come from the encrypted
  // exchange, not the relay announcement.
  subscribe(listener: (notice: JoinNotice) => void): () => void;
  compare(notice: JoinNotice, signal: AbortSignal, options?: { singleStep?: boolean }): Promise<PendingApproval<JoinCandidate>>;
  decline(notice: JoinNotice, signal: AbortSignal): Promise<void>;
  prepareMachine(
    pairing: { transport: "local" } | { transport: "remote"; code: string },
    signal: AbortSignal,
  ): Promise<MachineCandidate>;
  inviteMachine?(signal: AbortSignal): Promise<MachineInvite>;
}

const errorMessages = {
  revoked_device: "此设备已被移除。",
  replacement_pending: "请使用创建新账号时的邮箱登录，继续完成本机账号切换。",
  replacement_push: "请连接中继，停止旧账号在这台设备上的推送后再继续切换。",
  unavailable: "此版本暂时无法连接账号服务。",
  push_unregister: "连接中继后再退出登录，以停止此设备的推送。",
  failed: unknownMessage,
  // The account service cannot be reached or did not answer as expected; wording and cause live in errors.ts.
  network: problemMessage("network"),
  server: problemMessage("server"),
  rate_limited: problemMessage("rate_limited"),
  blocked: problemMessage("blocked"),
  // A denial for an account host this build's network capability does not name (a development run pointed at another
  // service): not a version problem. `enrollmentMessage` names the host when the failure carries it.
  host_not_granted: ungrantedHostMessage(),
  invalid_code: problemMessage("invalid_code"),
  code_attempts: problemMessage("code_attempts"),
  invalid_email: problemMessage("invalid_email"),
  registration_closed: problemMessage("registration_closed"),
  account_disabled: problemMessage("account_disabled"),
  fixture_only: problemMessage("fixture_only"),
  store_busy: "Bosun 的另一个实例正在使用本地数据库。关闭该实例后重试。",
  store_locked: "无法访问本地数据库密钥。请解锁登录钥匙串，再重新打开 Bosun。如果更新后仍无法访问，请关闭新版并打开之前可用的版本。请保留钥匙串项目和本地数据。",
  store_unconfigured: "此版本的 Bosun 未配置系统钥匙串访问权限，无法读取或保存登录凭据。请覆盖安装更新后的 Bosun，保留现有应用数据。",
  linux_store_locked: "Linux 凭据存储已锁定。请解锁当前会话中 Secret Service 的默认集合，然后重试。",
  linux_store_unavailable: "无法访问此配置的 Linux 凭据存储。请恢复原来的 Secret Service 或加密文件密钥，再重试。",
  local_unreadable: "这台设备上保存的登录数据无法读取。清除后，重新登录即可自动同步。",
  local_recovery_required: "此设备的 Bosun 凭据无法读取。",
  local_recovery_pending: "此设备上的 Bosun 数据重置尚未完成。",
  local_recovery_failed: "无法重置此设备上的 Bosun 数据。请重试。",
  local_recovery_other_keychain: "Bosun 凭据位于其他钥匙串中，请检查系统钥匙串后重试。",
  local_recovery_changed: "请重新读取本地 Bosun 数据后重试。",
  cancelled: "操作已取消。",
  reset_reauth: "请重新获取邮箱验证码，再确认重置。",
  expired: "这次请求已过期，请发起新请求。",
  declined: "加入请求已被拒绝。",
  mismatch: "验证码不一致，加入请求已结束。",
  mismatch_retry: "数字不匹配，请核对新设备屏幕后再选一次。",
  no_sponsor: "当前没有在线的可信设备，可以通过邮箱验证重置云端同步。",
  oauth_failed: "第三方账号授权未完成，请重试或改用邮箱登录。",
  oauth_cancelled: "已取消第三方账号登录。",
  recovery_group: "这组字符不匹配，请检查你保存的恢复码。",
  different_account: "请登录开始创建此设备的账号，然后继续。",
  invalid_recovery: "无法使用此恢复码恢复当前账号。",
  wrong_passphrase: "恢复口令不正确，请重新输入。",
  weak_passphrase: "恢复口令至少 10 位，且不能是纯数字短码。",
  recovery_upgrade_required: "此恢复码需要更新 Bosun 应用和账号服务后使用。",
  local_unavailable: "无法连接本机的 Bosun 守护进程。请以当前系统用户启动 bosund 后重试。",
  invalid_machine_code: "机器配对码无效或已过期。请在目标机器上重新运行 bosun join。",
  machine_disconnected: "配对连接已断开。请确认目标机器和 Bosun 中继在线，再重新运行 bosun join。",
  machine_room_missing: "目标机器的配对请求已结束，或者配对码有误。请在目标机器上重新运行 bosun join。",
  machine_offline: "配对连接已断开。请检查两台设备的网络连接，然后重新配对。",
  pair_version: "配对协议版本不兼容。请将 Bosun 应用和目标机器更新后重新配对。",
  machine_version: "无法验证这台机器的识别码。请更新目标机器上的 Bosun，然后重新运行 bosun join。",
  wrong_role: "此入口仅用于添加运行 bosund 的机器。要加入新的客户端，请在新设备上登录。",
} as const;

export type EnrollmentError = keyof typeof errorMessages;
export class EnrollmentFailure extends Error {
  /** `cause` is the transport or server error behind it, kept for the app log only. `afterMs` is a wait the server gave.
   * `host` is the account host this build was configured with, for `host_not_granted` only. */
  constructor(readonly code: EnrollmentError, options?: { cause?: unknown; afterMs?: number; host?: string }) {
    super(code, options && "cause" in options ? { cause: options.cause } : undefined);
    this.name = "EnrollmentFailure";
    if (options?.afterMs !== undefined) this.afterMs = options.afterMs;
    if (code === "host_not_granted" && options?.host !== undefined) this.host = options.host;
  }
  readonly afterMs?: number;
  readonly host?: string;
}

// Never pass transport diagnostics or server-provided text to the UI or notifications. The cause of
// a failure is logged separately (diagnostics.ts), by stage, from errors this client threw.
export function enrollmentError(error: unknown): EnrollmentError {
  return enrollmentProblem(error).code;
}

/** The code to show, the wait the server asked for when the code is `rate_limited`, and the configured host when it is
 * `host_not_granted`. */
export function enrollmentProblem(error: unknown): { code: EnrollmentError; afterMs?: number; host?: string } {
  if (error instanceof EnrollmentFailure && Object.hasOwn(errorMessages, error.code)) {
    return {
      code: error.code,
      ...(error.afterMs !== undefined && { afterMs: error.afterMs }),
      ...(error.host !== undefined && { host: error.host }),
    };
  }
  if (error instanceof ProtocolError && error.code === "revoked_device") return { code: "revoked_device" };
  if (error instanceof Error && error.message === "IOS_KEYCHAIN_UNCONFIGURED") {
    return { code: "store_unconfigured" };
  }
  const linux = linuxCredentialProblem(error);
  if (linux) return { code: linux === "locked" ? "linux_store_locked" : "linux_store_unavailable" };
  const local = localProblem(error);
  if (local === "busy") return { code: "store_busy" };
  if (local === "locked") return { code: "store_locked" };
  const problem = classifyEnrollmentError(error);
  return problem.kind === "unknown" ? { code: "failed" } : { code: problem.kind, ...(problem.afterMs !== undefined && { afterMs: problem.afterMs }) };
}

/** `afterMs` only changes `rate_limited`, and only when the server gave a wait; `host` only `host_not_granted`. */
export function enrollmentMessage(error: EnrollmentError, afterMs?: number, host?: string): string {
  if (error === "rate_limited") return problemMessage("rate_limited", afterMs);
  if (error === "host_not_granted") return ungrantedHostMessage(host);
  return errorMessages[error];
}

export const unavailableEnrollment: EnrollmentAdapter = {
  async resume() { return null; },
  // This build has no usable account address (missing or rejected), so no attempt can reach the service.
  async signIn() { throw new EnrollmentFailure("blocked"); },
};
