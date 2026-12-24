// Email OTP sender for Resend. The account process loads its credential from a file.
import type { EmailSender } from "./accounts.ts";

const ENDPOINT = "https://api.resend.com/emails";

export function resendSender(opts: { apiKey: string; from: string; fetch?: typeof fetch; timeoutMs?: number }): EmailSender {
  const doFetch = opts.fetch ?? fetch;
  return async ({ email, otp }) => {
    const res = await doFetch(ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: opts.from,
        to: [email],
        subject: "Bosun 登录验证码",
        text: `你的 Bosun 登录验证码是 ${otp}\n\n验证码几分钟内有效。如果不是你本人操作，请忽略这封邮件。`,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`email provider returned ${res.status}`);
  };
}
