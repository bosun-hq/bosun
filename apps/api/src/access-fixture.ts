import type { AccountOptions } from "./accounts.ts";
import type { startRelay } from "./server.ts";

export function testAccountAuth(registration?: AccountOptions["registration"]) {
  const sent = new Map<string, string>();
  return {
    sent,
    options: {
      origin: "http://127.0.0.1",
      secret: crypto.randomUUID() + crypto.randomUUID(),
      rateLimit: false,
      ...(registration ? { registration } : {}),
      async sendEmail({ email, otp }) { sent.set(email, otp); },
    } satisfies AccountOptions,
  };
}

export function webRequests(relay: Pick<ReturnType<typeof startRelay>, "port">) {
  return (path: string, body?: unknown, extra: RequestInit = {}) => fetch(
    `http://127.0.0.1:${relay.port}${path}`,
    body === undefined ? extra : {
      method: "POST", body: JSON.stringify(body), ...extra,
      headers: { "Content-Type": "application/json", ...extra.headers },
    },
  );
}

export async function emailSignIn(
  request: ReturnType<typeof webRequests>, sent: Map<string, string>, email: string,
): Promise<Response> {
  const issue = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  if (!issue.ok) throw new Error(`Verification request failed: ${issue.status}`);
  return request("/api/auth/sign-in/email-otp", { email, otp: sent.get(email) });
}

export function sessionCookie(response: Response): string {
  if (!response.ok) throw new Error(`Sign-in failed: ${response.status}`);
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (!cookie) throw new Error("Sign-in issued no cookie");
  return cookie;
}
