import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import { emailOTPClient } from "better-auth/client/plugins";

export const auth = createAuthClient({ plugins: [emailOTPClient(), passkeyClient()] });

/** What went wrong, for a person. `fallback` says it for the errors that only mean that the request failed. */
export function authErrorText(error: { code?: string; status?: number } | null | undefined, fallback: string): string {
  if (error?.status === 429) return "请求太频繁，请稍等一会儿再试。";
  switch (error?.code) {
    case "INVALID_OTP": return "验证码不对，请检查后重新输入。";
    case "OTP_EXPIRED": return "验证码已过期，请重新发送。";
    case "TOO_MANY_ATTEMPTS": return "输错次数太多，请重新发送验证码。";
    case "EMAIL_DELIVERY_FAILED": return "验证码邮件没有发出去，请稍后再试。";
    case "AUTH_CANCELLED": case "ERROR_CEREMONY_ABORTED": return "通行密钥验证已取消。";
    case "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED": case "PREVIOUSLY_REGISTERED": return "这台设备已经添加过通行密钥。";
  }
  return error?.status === 403 ? "这个账号不能登录，可能没有受邀，或者已被停用。" : fallback;
}
