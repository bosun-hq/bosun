// What the 登录方式 page (设置 / 账号与设备 / 登录方式) asks of the account service, and the rules it applies to the answers (#302).
// No UI and no native imports: the client's page, its fake and the tests share this module.
//
// `LoginMethodsPort` is the page's seam. The production host builds it in `login-methods-port.ts` from the native account client
// (`native-login-methods.ts`, endpoints under /v0/account/login-methods) and the device-side recovery rotation (`recovery-rotation.ts`);
// `data/fakeLoginMethods.ts` is the scripted one for tests. No web page is ever opened to manage sign-in methods.
// Nothing here is logged. A recovery code lives in `RecoveryRegeneration.groups` for as long as its dialog is open and is cleared
// best-effort by `wipeGroups` when the dialog closes (strings are immutable, so this is hygiene, not a guarantee).

import { shortDate } from "../ui/settings/short-date";

/** One way to sign in to the account. Ids are the service's; the client never invents one. */
export type LoginMethod =
  | {
    kind: "email"; id: string; address: string; addedAt?: number;
    /** The service said this address cannot be changed here (no mail is configured), or cannot be used to sign in. Absent: assumed yes. */
    canChange?: boolean; canSignIn?: boolean;
  }
  | {
    kind: "passkey"; id: string; name?: string;
    /** The device the passkey was created on; `thisDevice` draws "这台 …". */
    createdOn?: { name: string; thisDevice?: boolean };
    createdAt?: number; lastUsedAt?: number;
  }
  /** The service reports no GitHub login name, only the link: `login` is drawn when it is known and "GitHub" otherwise. */
  | { kind: "github"; id: string; login?: string; linkedAt?: number };

export type LoginMethodKind = LoginMethod["kind"];

/**
 * A new recovery code, generated on this client by the device-side rotation (`recovery-rotation.ts`). Recovery material stays local: the
 * service only ever sees public keys and the signed rotation entry, never the code. The new code is only PREPARED here: the old one stays
 * valid until `confirmSaved` succeeds, so closing, unmounting or losing the connection while the code is shown never leaves the account with
 * a code nobody saved.
 */
export interface RecoveryRegeneration {
  /**
   * The code as its dash-separated parts: eight groups, preceded by `B1` and the account part for a rotated code. The panel draws and
   * exports them joined with "-". Mutable so the dialog can clear them best-effort when it closes.
   */
  groups: string[];
  /** The rotation asks the person to type the whole new code again; `confirmSaved` is then given what they typed. */
  requiresReentry?: boolean;
  /** The person confirmed they saved the new code: activates it and retires the old one. Safe to call again after a failure. */
  confirmSaved(reentered?: string): Promise<void>;
  /** The dialog closed without activating it: forgets the prepared code. Not called after a successful `confirmSaved`. */
  discard?(): void;
}

/**
 * Proof that the person is who they say, which the account service asks for before it shows or changes anything here (its session is
 * short-lived and lives only in memory): a one-time code to the CURRENT sign-in address, or a passkey assertion where the platform can
 * make one. `verified` is not tracked: a call without a fresh session rejects with `reauth_required` and the page asks again.
 */
export interface LoginReauth {
  /** The address this client signed in with, when it knows it. Absent: the person types it. */
  readonly email?: string | undefined;
  /** Sends the code. Resolves when the service accepted it. */
  sendCode(email: string, signal?: AbortSignal): Promise<{ resendAfterMs?: number } | void>;
  verifyCode(email: string, code: string, signal?: AbortSignal): Promise<void>;
  /** Present only where this platform can present a passkey assertion (never on a platform without a native WebAuthn module). */
  verifyPasskey?(signal?: AbortSignal): Promise<void>;
}

/** What regenerating the recovery code asks for beyond the warning (the rotation needs the current code and a fresh sign-in). */
export interface RecoveryStepUp {
  readonly email?: string | undefined;
  sendCode(email: string, signal?: AbortSignal): Promise<{ resendAfterMs?: number } | void>;
}

/**
 * none: nothing staged. pending: the signed entry is journalled and the service does not have it YET: the OLD code works now, the new one
 * does not, but the rotation may still land (a commit that was on its way), so both codes must be kept until it is resolved. active: the service has it: the NEW code works and the old one does not. ended: it was journalled but the list moved on
 * without it (another change took its place) and the journal was cleared: the code the person last confirmed is the one that works.
 */
export type StagedRecovery = "none" | "pending" | "active" | "ended";

export interface StagedRecoveryPort {
  /** Reads the signed list; clears a journal that can no longer matter (`ended`). */
  status(signal?: AbortSignal): Promise<StagedRecovery>;
  /**
   * Finishes it: pending needs the old code, the new code typed again and a fresh one-time code to the sign-in address; active needs only
   * the new code (the check that the list holds it). Resolves when the new code is active.
   */
  finish(input: { newCode: string; currentCode?: string; email?: string; otp?: string }, signal?: AbortSignal): Promise<void>;
  /**
   * The person gave up on it. Until the account service can fence a commit (it cannot today), a pending rotation is NOT dropped: a commit
   * already on its way may still land. Resolves to what the signed list says now: `pending` (unresolved: keep BOTH codes and check again),
   * `active` (the new code works), `ended` (it can never apply; cleared) or `none`. The journal, with the new code's public keys, stays until then.
   */
  abandon(signal?: AbortSignal): Promise<StagedRecovery>;
}

export interface RecoveryCredentials { currentCode: string; email: string; otp: string }

/**
 * The account service as the page uses it. Every call rejects with a `LoginMethodsFailure` (or anything: it is classified by
 * `classifyLoginMethodsError`, and only this client's own wording is shown). A resolved call means the service confirmed it. Every call
 * that can wait takes the page's `signal`, and aborting it must stop the work (the production port cancels the request in flight).
 *
 * The service requires step-up for everything but the first read: `reauth` supplies it (see `LoginReauth`); a port without `reauth` is
 * one that needs none (the scripted fake). A refusal for want of step-up arrives as `reauth_required` and the page asks again.
 *
 * Endpoints behind the production port (apps/account, `login-methods.ts`): GET /v0/account/login-methods (list), POST .../reauth/email/
 * begin|finish and .../reauth/passkey/begin|finish, POST .../passkeys/begin|finish (add), .../passkeys/delete, .../github/unlink,
 * .../email/begin|finish (change). The recovery code is not a service endpoint: it is rotated by a signed device-list entry (§11, #832).
 */
export interface LoginMethodsPort {
  /** Whether this client can run the platform's WebAuthn registration. False where no native module exists, and hides 添加通行密钥. */
  readonly canAddPasskey: boolean;
  /**
   * Asks the server once per session whether it has these endpoints; a found server is kept. `unsupported` shows 服务器版本不支持;
   * `forbidden` (the server refused the request's origin) shows its own state, never "too old".
   * A rejection (no connection, a server error) is not an answer: the page reads the list and shows the failure it gets.
   */
  probe?(signal?: AbortSignal): Promise<"supported" | "unsupported" | "forbidden">;
  readonly reauth?: LoginReauth;
  readonly recoveryStepUp?: RecoveryStepUp;
  /**
   * A rotation that was journalled but did not finish (a lost reply, a sign-in that expired, a throttle, a restart). It is always either
   * finished or abandoned from the page, and the page always says which recovery code works. Absent where there is no rotation.
   */
  readonly stagedRecovery?: StagedRecoveryPort;
  /** False where this client cannot rotate the recovery code (no rotation behind the port): the page then does not offer it. Absent: it can. */
  readonly canRegenerateRecovery?: boolean;
  /** True when the host shell uses cloud-managed sync and hides manual recovery-code management from the UI. */
  readonly hideRecoveryUi?: boolean;
  listMethods(signal?: AbortSignal): Promise<readonly LoginMethod[]>;
  /** Resolves when the passkey is registered. Rejects with kind `cancelled` when the person dismissed the system window or `signal` aborted. */
  addPasskey(signal?: AbortSignal): Promise<void>;
  removePasskey(id: string, signal?: AbortSignal): Promise<void>;
  unlinkGitHub(id: string, signal?: AbortSignal): Promise<void>;
  /** Sends a one-time code to the new address. */
  startChangeEmail(address: string, signal?: AbortSignal): Promise<{ resendAfterMs?: number } | void>;
  confirmChangeEmail(address: string, code: string, signal?: AbortSignal): Promise<void>;
  /**
   * Generates the new code locally (see `RecoveryRegeneration`). With `recoveryStepUp` the credentials are required: the page collects them
   * first; without it (the fake) none are asked for. The old code stays valid until `confirmSaved`.
   */
  regenerateRecoveryCode(credentials?: RecoveryCredentials, signal?: AbortSignal): Promise<RecoveryRegeneration>;
  /** The page was left: forget the session, the prepared code and anything in flight. The port stays usable. */
  close?(): void;
}

// ---- failures ----

export type LoginMethodsFailureKind =
  | "last_method" | "invalid_code" | "expired_code" | "invalid_email" | "same_email" | "email_in_use" | "rate_limited"
  | "reauth_required" | "offline" | "cancelled" | "unsupported" | "gone" | "unknown"
  // The account service refused this account, a passkey did not verify, the passkey limit is reached.
  | "forbidden" | "invalid_passkey" | "method_limit" | "tester_reauth_unavailable"
  // The recovery rotation: a wrong current/typed code, a rotation already under way, the device list moved on.
  | "invalid_recovery_code" | "recovery_pending" | "conflict";

export class LoginMethodsFailure extends Error {
  constructor(readonly kind: LoginMethodsFailureKind) { super(kind); this.name = "LoginMethodsFailure"; }
}

const codeKinds: Record<string, LoginMethodsFailureKind> = {
  last_method: "last_method", last_login_method: "last_method", last_auth_method: "last_method", cannot_remove_last_method: "last_method",
  invalid_code: "invalid_code", invalid_otp: "invalid_code", otp_invalid: "invalid_code", wrong_code: "invalid_code",
  expired_code: "expired_code", otp_expired: "expired_code", code_expired: "expired_code", expired: "expired_code",
  invalid_email: "invalid_email", same_email: "same_email",
  email_in_use: "email_in_use", email_taken: "email_in_use", email_already_in_use: "email_in_use", user_already_exists: "email_in_use",
  rate_limited: "rate_limited", too_many_attempts: "rate_limited", too_many_requests: "rate_limited",
  unauthorized: "reauth_required", session_expired: "reauth_required", reauth_required: "reauth_required", fresh_session_required: "reauth_required",
  offline: "offline", network_error: "offline",
  cancelled: "cancelled", canceled: "cancelled", aborted: "cancelled", abort_error: "cancelled", not_allowed_error: "cancelled",
  unsupported: "unsupported", not_found: "gone", gone: "gone",
  forbidden: "forbidden", invalid_passkey: "invalid_passkey", method_limit: "method_limit",
  tester_reauth_unavailable: "tester_reauth_unavailable",
  bad_recovery_code: "invalid_recovery_code", invalid_recovery_code: "invalid_recovery_code", recovery_pending: "recovery_pending", conflict: "conflict",
};

/**
 * Maps whatever a port threw to one of the fixed kinds. Only a `kind`/`code`/`name` identifier or an HTTP status is read: never the
 * message, which could carry an address, a code or a server's text.
 */
export function classifyLoginMethodsError(error: unknown): LoginMethodsFailureKind {
  if (error instanceof LoginMethodsFailure) return error.kind;
  if (typeof error !== "object" || error === null) return "unknown";
  const record = error as { kind?: unknown; code?: unknown; name?: unknown; status?: unknown };
  for (const raw of [record.kind, record.code, record.name]) {
    if (typeof raw !== "string") continue;
    const key = raw.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const found = codeKinds[key];
    if (found) return found;
  }
  if (record.status === 429) return "rate_limited";
  if (record.status === 401 || record.status === 403) return "reauth_required";
  return "unknown";
}

/** The service said no, so nothing changed. Anything else (a lost connection, an unreadable reply) may have been applied. */
export function isDefinite(kind: LoginMethodsFailureKind): boolean {
  return kind !== "unknown" && kind !== "offline";
}

export type LoginMethodsAction = "list" | "add" | "remove" | "unlink" | "send" | "confirm" | "regenerate" | "save" | "verify" | "resume";

const uncertain: Record<LoginMethodsAction, string> = {
  list: "无法读取登录方式，请重试。",
  add: "没有收到确认，通行密钥可能已经添加。请核对列表。",
  remove: "没有收到确认，通行密钥可能已经删除。请核对列表。",
  unlink: "没有收到确认，GitHub 可能已经取消关联。请核对列表。",
  send: "验证码是否已发送还不确定，请稍后重试。",
  confirm: "没有收到确认，邮箱可能已经更改。请核对列表。",
  regenerate: "没有收到结果。新恢复码还没有生效，旧恢复码不受影响，请再生成一次。",
  verify: "没有收到确认，请稍后重试。",
  resume: "没有收到确认。新恢复码是否已生效还不确定，旧恢复码可能已经失效：请保存好新码，再重试。",
  save: "没能确认已保存。新恢复码是否已生效还不确定，旧恢复码可能已经失效：请先复制、保存或打印这份新码，再点继续重试；也可以离开，之后在恢复码一栏继续完成。",
};

/** The line shown for a failure. `last_method` has its own dialog; `cancelled` is not a failure. Fixed wording only. */
export function loginMethodsErrorText(kind: LoginMethodsFailureKind, action: LoginMethodsAction): string {
  switch (kind) {
    case "invalid_code": return "验证码不正确，请检查后重试。";
    case "expired_code": return "验证码已过期，请重新发送。";
    case "invalid_email": return "邮箱地址格式不正确。";
    case "same_email": return "这已经是当前的登录邮箱。";
    case "email_in_use": return "这个邮箱已被其他账号使用。";
    case "rate_limited": return action === "save"
      ? "操作太频繁。新恢复码还没有生效，旧恢复码仍然有效。请稍后再点继续。"
      : "操作太频繁，请稍后再试。";
    case "reauth_required": return action === "save"
      ? "验证已过期。新恢复码还没有生效，旧恢复码仍然有效。请离开，之后在恢复码一栏继续完成。"
      : action === "resume" ? "验证已过期，请重新发送验证码。" : "需要重新验证身份，请稍后再试。";
    case "unsupported": return "这个服务器不支持该操作。请更新服务器。";
    case "forbidden": return "服务器拒绝了这个请求。请检查服务器的访问地址设置，或这个账号是否可用。";
    case "tester_reauth_unavailable": return "测试账号使用共享验证码登录，无法用它确认登录方式的更改。";
    case "invalid_passkey": return "通行密钥没能通过验证，请重试。";
    case "method_limit": return "通行密钥数量已达上限，请先删除不用的。";
    case "invalid_recovery_code": return action === "save" ? "输入的新恢复码与上面显示的不一致，请核对后重试。"
      : action === "resume" ? "恢复码不正确，请核对当前恢复码和新恢复码。" : "当前恢复码不正确，请核对你保存的那份。";
    case "recovery_pending": return "上一次更换恢复码还没有最终确定。请先在恢复码一栏继续完成或重新检查。";
    case "conflict": return "设备列表已经变化，这次更换没有生效。请使用你最近一次确认保存的恢复码。";
    case "gone": return "这个登录方式已经不存在，已重新读取列表。";
    case "last_method": return "这是你唯一的登录方式，不能删除。";
    case "cancelled": return "";
    default: return uncertain[action];
  }
}

// ---- the last-method rule ----

/**
 * The methods that can be taken away. The primary email is changed, never removed, so it does not count. This is the board's rule
 * (its blocked dialog arises with an email on the account and one passkey left); it needs confirming with the account-service lane,
 * whose `last_method` refusal is authoritative and maps to the same dialog.
 */
export const removableMethods = (methods: readonly LoginMethod[]): LoginMethod[] => methods.filter(method => method.kind !== "email");

/**
 * Whether `id` may be removed. At least one usable sign-in method must stay: when the account's primary email is verified
 * and enabled for sign-in (`canSignIn === true`), removing the only passkey/GitHub is allowed (matching the account service's
 * `verifiedEmail` rule). When email sign-in is unavailable or unspecified, at least one removable method must stay; the
 * service's `last_method` refusal remains authoritative.
 */
export function removalDecision(methods: readonly LoginMethod[], id: string): "ok" | "last" | "missing" {
  const removable = removableMethods(methods);
  if (!removable.some(method => method.id === id)) return "missing";
  if (methods.some(method => method.kind === "email" && method.canSignIn === true)) return "ok";
  return removable.length <= 1 ? "last" : "ok";
}

// ---- rows ----

/** "今天 09:12" for today, otherwise "11 月 20 日". */
export function lastUsedText(ms: number, now: number): string {
  const date = new Date(ms);
  const today = new Date(now);
  const same = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  if (!same) return shortDate(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");

/** A field the service did not report is left out; nothing is made up. */
export function methodMeta(method: LoginMethod, now: number): string {
  switch (method.kind) {
    case "email": return join([method.canSignIn === false ? undefined : "用验证码登录", method.addedAt !== undefined ? `添加于 ${shortDate(method.addedAt)}` : undefined]);
    case "github": return join(["用 GitHub 账号登录", method.linkedAt !== undefined ? `关联于 ${shortDate(method.linkedAt)}` : undefined]);
    case "passkey": return join([
      method.createdOn ? (method.createdOn.thisDevice ? `在这台 ${method.createdOn.name} 上创建` : `在 ${method.createdOn.name} 上创建`)
        : method.createdAt !== undefined ? `创建于 ${shortDate(method.createdAt)}` : undefined,
      method.lastUsedAt !== undefined ? `上次使用：${lastUsedText(method.lastUsedAt, now)}` : undefined,
    ]);
  }
}

export const passkeyName = (method: { name?: string }): string => method.name?.trim() || "通行密钥";

// ---- changing the email: two steps ----

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const RESEND_AFTER_MS = 60_000;

/** Step 1 types the new address, step 2 the code that was sent to it. Nothing changes until `confirmChangeEmail` resolves. */
export type EmailChange =
  | { step: "address"; address: string; busy: boolean; error?: string }
  | { step: "code"; address: string; code: string; resendAt: number; busy: boolean; error?: string }
  | { step: "done"; address: string };

export const emailChangeStart = (): EmailChange => ({ step: "address", address: "", busy: false });

export const isEmailAddress = (value: string): boolean => EMAIL.test(value.trim());

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function editAddress(state: EmailChange, value: string): EmailChange {
  return state.step === "address" && !state.busy ? { step: "address", address: value, busy: false } : state;
}

/** Why 发送验证码 cannot be pressed, or `null` when it can. `current` is the address in use now. */
export function sendBlocked(state: EmailChange, current: string | undefined): "busy" | "invalid" | "same" | null {
  if (state.step !== "address" || state.busy) return "busy";
  if (!isEmailAddress(state.address)) return "invalid";
  if (current && same(state.address, current)) return "same";
  return null;
}

export const sending = (state: EmailChange): EmailChange =>
  state.step === "address" ? { step: "address", address: state.address, busy: true } : state;

export function sendFailed(state: EmailChange, error: string): EmailChange {
  return state.step === "address" ? { step: "address", address: state.address, busy: false, error } : state;
}

export function sent(state: EmailChange, now: number, resendAfterMs: number = RESEND_AFTER_MS): EmailChange {
  if (state.step !== "address") return state;
  return { step: "code", address: state.address.trim(), code: "", resendAt: now + Math.max(0, resendAfterMs), busy: false };
}

export function editCode(state: EmailChange, value: string): EmailChange {
  if (state.step !== "code" || state.busy) return state;
  const code = value.replace(/\D/g, "").slice(0, 6);
  return { step: "code", address: state.address, code, resendAt: state.resendAt, busy: false };
}

export const confirmBlocked = (state: EmailChange): boolean => state.step !== "code" || state.busy || state.code.length !== 6;

export function confirming(state: EmailChange): EmailChange {
  if (state.step !== "code") return state;
  const { error: _cleared, ...rest } = state;
  return { ...rest, busy: true };
}

/** A refused or uncertain confirmation keeps the step and clears the digits so the next try starts clean. */
export function confirmFailed(state: EmailChange, error: string): EmailChange {
  return state.step === "code" ? { step: "code", address: state.address, code: "", resendAt: state.resendAt, busy: false, error } : state;
}

export const confirmed = (state: EmailChange): EmailChange => state.step === "code" ? { step: "done", address: state.address } : state;

/** 上一步: back to the address, which is kept. Not while a request is in flight. */
export const back = (state: EmailChange): EmailChange =>
  state.step === "code" && !state.busy ? { step: "address", address: state.address, busy: false } : state;

export const resendSeconds = (state: EmailChange, now: number): number =>
  state.step === "code" ? Math.max(0, Math.ceil((state.resendAt - now) / 1000)) : 0;

/** A resend asks for a new code: the digits go, the countdown restarts. */
export function resent(state: EmailChange, now: number, resendAfterMs: number = RESEND_AFTER_MS): EmailChange {
  return state.step === "code" ? { step: "code", address: state.address, code: "", resendAt: now + Math.max(0, resendAfterMs), busy: false } : state;
}

/** Whether closing the change-email dialog now loses a typed address or a code that was sent. */
export const emailChangeDirty = (state: EmailChange): boolean =>
  state.step === "code" || (state.step === "address" && state.address.trim() !== "");

// ---- regenerating the recovery code ----

/**
 * confirm: the warning (and the current code, when the rotation asks for it); verify: the one-time code sent to the sign-in address;
 * generating: waiting for the service; show: the new code, which must be saved before the dialog closes.
 */
export type RegeneratePhase = "confirm" | "verify" | "generating" | "show" | "saving";

/**
 * Whether Escape may start closing the dialog. Once the code is generated it cannot be dismissed until the person confirmed saving it;
 * only after a failed confirmation is there a way out, and that one asks first (`regenerationDirty`).
 */
export const regenerationClosable = (phase: RegeneratePhase, saveFailed = false): boolean =>
  phase === "confirm" || phase === "verify" || (phase === "show" && saveFailed);

/** Whether closing now would drop a code the person has not confirmed saving. */
export const regenerationDirty = (phase: RegeneratePhase): boolean => phase === "show" || phase === "saving";

/** Whether a global shortcut or navigation may close or remount settings: not while a code awaits its confirmation. */
export const regenerationHoldsWindow = (phase: RegeneratePhase): boolean => phase !== "confirm" && phase !== "verify";

/** Clears the groups in place, best effort: strings are immutable and a copy may remain elsewhere, so this is hygiene, not a control. */
export function wipeGroups(groups: string[] | undefined): void {
  try { groups?.fill(""); } catch { /* A frozen array stays as it is. */ }
}
