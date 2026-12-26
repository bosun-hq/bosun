// Sign-in methods of the account: what the 登录方式 page asks of the account service, and the rules it applies to the answers.
// No UI here. The service wants a fresh sign-in before it changes anything, so a call may reject with `reauth_required`.

export type SocialProvider = "github" | "google";
export const SOCIAL_NAMES: Record<SocialProvider, string> = { github: "GitHub", google: "Google" };

/** One way to sign in to the account. Ids are the service's. */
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
  /** The service reports only the link: `login` is drawn when it is known and the provider's name otherwise. */
  | { kind: SocialProvider; id: string; login?: string; linkedAt?: number };

export interface LoginMethodsList {
  methods: LoginMethod[];
  /** The name the account has, from the provider it signed up with. */
  name?: string;
  /** Providers that this server can link. Absent: an older server, which doesn't say what it can. */
  linkable?: SocialProvider[];
}

/** What the account page says about the person, from what this client last heard. */
export interface AccountProfile {
  email?: string;
  name?: string;
  methods?: LoginMethod[];
}

/** One request below `/v0/account/login-methods`. A refusal is an answer; only a lost connection rejects. */
export type LoginMethodsRequest = (operation: string, body?: Record<string, unknown>, signal?: AbortSignal) =>
  Promise<{ status: number; body: unknown }>;

export interface LoginMethodsPort {
  /** The address this client signed in with, when it knows it. */
  readonly email?: string | undefined;
  list(signal?: AbortSignal): Promise<LoginMethodsList>;
  sendCode(email: string, signal?: AbortSignal): Promise<void>;
  verifyCode(email: string, code: string, signal?: AbortSignal): Promise<void>;
  removePasskey(id: string, signal?: AbortSignal): Promise<void>;
  unlink(provider: SocialProvider, id: string, signal?: AbortSignal): Promise<void>;
  /** Starts a link that the person finishes in the browser. Resolves to the page to open, or to nothing when the host opened it. */
  link(provider: SocialProvider, signal?: AbortSignal): Promise<string | undefined>;
  /** Whether `link` opens the browser by itself. */
  readonly opensLinks: boolean;
  startChangeEmail(address: string, signal?: AbortSignal): Promise<void>;
  confirmChangeEmail(address: string, code: string, signal?: AbortSignal): Promise<void>;
  /** The page was left: the session for these requests may end. */
  close?(): void;
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(record).filter(row => typeof row.id === "string") : [];
const time = (value: unknown) => typeof value === "number" ? value : undefined;

/** The service's list as rows. A field it does not report is left out. */
export function loginMethodsOf(raw: unknown): LoginMethodsList {
  const list = record(raw);
  const email = record(list.email);
  if (typeof email.address !== "string") throw new LoginMethodsFailure("unsupported");
  const canLink = list.canLink === undefined ? undefined : record(list.canLink);
  const social = (kind: SocialProvider): LoginMethod[] => rows(list[kind]).map(row => {
    const linkedAt = time(row.linkedAt);
    return { kind, id: row.id as string, ...(linkedAt !== undefined && { linkedAt }) };
  });
  const name = typeof list.name === "string" ? list.name.trim() : "";
  return {
    ...(name && { name }),
    ...(canLink && { linkable: (["github", "google"] as const).filter(provider => canLink[provider] === true) }),
    methods: [
      { kind: "email", id: "email", address: email.address, canChange: email.canChange !== false, canSignIn: email.canSignIn !== false },
      ...rows(list.passkeys).map((key): LoginMethod => {
        const createdAt = time(key.createdAt);
        return { kind: "passkey", id: key.id as string, ...(typeof key.name === "string" && key.name && { name: key.name }), ...(createdAt !== undefined && { createdAt }) };
      }),
      ...social("github"),
      ...social("google"),
    ],
  };
}

export const profileOf = (list: LoginMethodsList): AccountProfile => {
  const email = list.methods.find(method => method.kind === "email");
  return { ...(list.name && { name: list.name }), ...(email?.kind === "email" && { email: email.address }), methods: list.methods };
};

/** `begin` answers of the address step mean a bad address; of the code step, a change that is gone. */
function refusal(status: number, body: unknown, action: "send" | "code" | "other"): LoginMethodsFailure {
  const code = record(body).error;
  if (code === "invalid") return new LoginMethodsFailure(action === "send" ? "invalid_email" : action === "code" ? "expired_code" : "unknown");
  if (code === "rate_limit") return new LoginMethodsFailure("rate_limited");
  if (code === "disabled") return new LoginMethodsFailure("forbidden");
  if (status === 404 && code !== "not_found") return new LoginMethodsFailure("unsupported");
  // The service answers 403 for an origin that it was not set up for, and also when the sign-in is too old: only the code tells.
  return new LoginMethodsFailure(classifyLoginMethodsError({ code: code ?? undefined, status }));
}

export function loginMethodsPort(host: {
  request: LoginMethodsRequest; email(): string | undefined; opensLinks: boolean; close?: () => void;
  /** Every list that arrives, for the account page. */
  seen?: (list: LoginMethodsList) => void;
}): LoginMethodsPort {
  const ask = async (operation: string, action: "send" | "code" | "other", body?: Record<string, unknown>, signal?: AbortSignal) => {
    let reply;
    try { reply = await host.request(operation, body, signal); }
    catch (error) {
      if (signal?.aborted) throw new LoginMethodsFailure("cancelled");
      throw error instanceof LoginMethodsFailure ? error : new LoginMethodsFailure("offline");
    }
    if (reply.status < 200 || reply.status > 299) throw refusal(reply.status, reply.body, action);
    return reply.body;
  };
  const read = (raw: unknown) => { const list = loginMethodsOf(raw); host.seen?.(list); return list; };
  return {
    get email() { return host.email(); },
    opensLinks: host.opensLinks,
    list: async signal => read(await ask("", "other", undefined, signal)),
    sendCode: async (email, signal) => { await ask("/reauth/email/begin", "send", { email }, signal); },
    verifyCode: async (email, otp, signal) => { await ask("/reauth/email/finish", "code", { email, otp }, signal); },
    removePasskey: async (id, signal) => { await ask("/passkeys/delete", "other", { id }, signal); },
    unlink: async (provider, id, signal) => { await ask(`/${provider}/unlink`, "other", { id }, signal); },
    link: async (provider, signal) => {
      const url = record(await ask(`/${provider}/link`, "other", {}, signal)).url;
      return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
    },
    startChangeEmail: async (email, signal) => { await ask("/email/begin", "send", { email }, signal); },
    confirmChangeEmail: async (email, otp, signal) => { await ask("/email/finish", "code", { email, otp }, signal); },
    ...(host.close && { close: host.close }),
  };
}

/** Sample sign-in methods for the demo: any six digits but 000000 are a right code. */
export function demoLoginMethods(changed: () => void): { port: LoginMethodsPort; list(): LoginMethodsList } {
  const day = 86_400_000;
  let list: LoginMethodsList = {
    name: "Demo", linkable: ["github", "google"],
    methods: [
      { kind: "email", id: "email", address: "user@example.test", addedAt: Date.now() - 90 * day, canSignIn: true },
      { kind: "passkey", id: "pk-demo", name: "iCloud 钥匙串", createdAt: Date.now() - 40 * day },
      { kind: "github", id: "github", linkedAt: Date.now() - 60 * day },
    ],
  };
  let verified = false;
  const set = (methods: LoginMethod[]) => { list = { ...list, methods }; changed(); };
  const guard = () => { if (!verified) throw new LoginMethodsFailure("reauth_required"); };
  const check = (code: string) => { if (code === "000000") throw new LoginMethodsFailure("invalid_code"); };
  const remove = (id: string) => {
    guard();
    if (removalDecision(list.methods, id) === "last") throw new LoginMethodsFailure("last_method");
    set(list.methods.filter(method => method.id !== id));
  };
  return {
    list: () => list,
    port: {
      get email() { return profileOf(list).email; },
      opensLinks: true,
      list: async () => list,
      sendCode: async () => {},
      verifyCode: async (_, code) => { check(code); verified = true; },
      removePasskey: async id => remove(id),
      unlink: async (_, id) => remove(id),
      link: async provider => {
        guard();
        set([...list.methods.filter(method => method.kind !== provider), { kind: provider, id: provider, linkedAt: Date.now() }]);
        return undefined;
      },
      startChangeEmail: async () => guard(),
      confirmChangeEmail: async (address, code) => {
        guard();
        check(code);
        set(list.methods.map(method => method.kind === "email" ? { ...method, address, addedAt: Date.now() } : method));
      },
    },
  };
}

/** `us***@example.test`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return email;
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${email.slice(at)}`;
}

/** "11 月 25 日" */
export function shortDate(ms: number): string {
  const date = new Date(ms);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

// ---- failures ----

export type LoginMethodsFailureKind =
  | "last_method" | "invalid_code" | "expired_code" | "invalid_email" | "same_email" | "email_in_use" | "rate_limited"
  | "reauth_required" | "offline" | "cancelled" | "unsupported" | "gone" | "unknown"
  // The account service refused this account, a passkey did not verify, the passkey limit is reached.
  | "forbidden" | "invalid_passkey" | "method_limit" | "tester_reauth_unavailable";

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

export type LoginMethodsAction = "list" | "remove" | "link" | "unlink" | "send" | "confirm" | "verify";

const uncertain: Record<LoginMethodsAction, string> = {
  list: "无法读取登录方式，请重试。",
  remove: "没有收到确认，通行密钥可能已经删除。请核对列表。",
  link: "关联没有开始，请重试。",
  unlink: "没有收到确认，可能已经取消关联。请核对列表。",
  send: "验证码是否已发送还不确定，请稍后重试。",
  confirm: "没有收到确认，邮箱可能已经更改。请核对列表。",
  verify: "没有收到确认，请稍后重试。",
};

/** The line shown for a failure. `last_method` has its own dialog; `cancelled` is not a failure. Fixed wording only. */
export function loginMethodsErrorText(kind: LoginMethodsFailureKind, action: LoginMethodsAction): string {
  switch (kind) {
    case "invalid_code": return "验证码不正确，请检查后重试。";
    case "expired_code": return "验证码已过期，请重新发送。";
    case "invalid_email": return "邮箱地址格式不正确。";
    case "same_email": return "这已经是当前的登录邮箱。";
    case "email_in_use": return "这个邮箱已被其他账号使用。";
    case "rate_limited": return "操作太频繁，请稍后再试。";
    case "reauth_required": return "需要重新验证身份，请稍后再试。";
    case "unsupported": return "这个服务器不支持该操作。请更新服务器。";
    case "forbidden": return "服务器拒绝了这个请求。请检查服务器的访问地址设置，或这个账号是否可用。";
    case "tester_reauth_unavailable": return "测试账号使用共享验证码登录，无法用它确认登录方式的更改。";
    case "invalid_passkey": return "通行密钥没能通过验证，请重试。";
    case "method_limit": return "通行密钥数量已达上限，请先删除不用的。";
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
    case "github": case "google": return join([`用 ${SOCIAL_NAMES[method.kind]} 账号登录`, method.linkedAt !== undefined ? `关联于 ${shortDate(method.linkedAt)}` : undefined]);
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
