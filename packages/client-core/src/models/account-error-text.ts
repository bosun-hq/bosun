import { ProtocolError } from "@bosun/protocol";

/**
 * What went wrong while signing in, by the code of the account service, of the approval between two
 * devices, or of the desktop core. Better Auth sends sentences instead of codes; `codeOf` turns those
 * into the same form.
 */
const ACCOUNT_ERROR_TEXT: Readonly<Record<string, string>> = {
  // Getting there
  offline: "连不上服务器，请检查网络和服务器地址后重试。",
  invalid_server: "服务器地址不对，请检查后重试。",
  bad_response: "这个地址不像是 Bosun 服务器，请检查服务器地址。",
  rate_limit: "请求太频繁，请稍等一会儿再试。",
  unavailable: "服务器暂时不可用，请稍后重试。",
  // Code sign-in
  invalid_otp: "验证码不对，请检查后重新输入。",
  otp_expired: "验证码已过期，请重新发送。",
  too_many_attempts: "验证码输错次数太多，请重新发送。",
  invalid_email: "请输入有效的邮箱地址",
  email_sign_in_unavailable: "这个服务器没有启用邮箱登录。",
  registration_unavailable: "这个服务器暂不开放注册。",
  disabled: "这个账号已停用。",
  account_disabled: "这个账号已停用。",
  // The session
  unauthorized: "登录会话已过期，请重新登录。",
  reauth_required: "登录会话已过期，请重新登录。",
  account_changed: "登录会话已变更，请重新登录。",
  forbidden: "服务器拒绝了这次请求，请确认服务器地址后重新登录。",
  // Approval by another device
  no_sponsor: "没有检测到在线的已登录设备。",
  no_answer: "另一台设备没有回应，请在那台设备上打开 Bosun 后重新请求。",
  declined: "已登录设备拒绝了此次登录请求。",
  expired: "设备批准请求已过期，请重新发起。",
  rv_busy: "服务器正忙，请稍后重新请求批准。",
  revoked: "这台设备已被账号移除，请重新登录。",
  verification_failed: "没能核对这个账号的设备记录，为安全起见已停止。请重试。",
};

function codeOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function known(text: string): string | undefined {
  const code = codeOf(text);
  return Object.hasOwn(ACCOUNT_ERROR_TEXT, code) ? ACCOUNT_ERROR_TEXT[code] : undefined;
}

/**
 * A sentence for a failed sign-in step. HTTP statuses, JSON and English messages never come through:
 * what has no sentence of its own becomes `fallback`.
 */
export function accountErrorText(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  if (/\p{Script=Han}/u.test(err.message) && !/[{}]|\bHTTP\b/.test(err.message) && !/^请求失败/.test(err.message)) {
    return err.message;
  }
  const text = (err instanceof ProtocolError ? known(err.code) : undefined) ?? known(err.message);
  if (text) return text;
  // `fetch` rejects with a TypeError when there is no answer at all.
  if (err instanceof TypeError) return ACCOUNT_ERROR_TEXT.offline!;
  const status = (err as { status?: unknown }).status;
  if (status === 401) return ACCOUNT_ERROR_TEXT.unauthorized!;
  if (typeof status === "number" && status >= 500) return ACCOUNT_ERROR_TEXT.unavailable!;
  return fallback;
}

/** No signed-in device is there to approve this one. That is a state to wait out, not a failure. */
export function isNoSponsorError(err: unknown): boolean {
  return err instanceof ProtocolError && (codeOf(err.code) === "no_sponsor" || codeOf(err.message) === "no_sponsor");
}
