import { isAccountId, pairRelayUrl } from "@bosun/identity";
import { isRelayLoopback, ProtocolError } from "@bosun/protocol";

interface SignInOptions {
  relay: string;
  device: string;
  signal: AbortSignal;
  out(text: string): void;
}

export async function signInMachine({ relay, device, signal, out }: SignInOptions) {
  const endpoint = pairRelayUrl(relay);
  const url = new URL(endpoint.replace(/^ws/, "http"));
  if (url.protocol !== "https:" && !isRelayLoopback(url.hostname)) {
    throw new ProtocolError("invalid", "Machine sign-in requires HTTPS.");
  }
  const { origin } = url;
  async function post(path: string, body: object, active: AbortSignal, session?: string) {
    const response = await fetch(new URL(path, origin), {
      method: "POST",
      redirect: "error",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Origin: origin, ...(session && { Authorization: `BosunMachine ${session}` }) },
      signal: active,
    });
    if (response.status === 204) return {};
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const code = typeof error?.error === "string" && /^[a-z_]{1,64}$/.test(error.error) ? error.error : "sign_in_unavailable";
      throw new ProtocolError(code, code === "no_sponsor" ? "Open Bosun on an existing signed-in device and try again."
        : code === "expired" ? "The sign-in or pairing code expired. Run bosun join again."
        : code === "sign_in_unavailable" ? "This relay does not support machine sign-in."
        : `Machine sign-in failed (${code}). Run bosun join again.`);
    }
    return await response.json();
  }

  const start = await post("/v0/machine-sign-in/start", { device }, signal);
  if (typeof start.userCode !== "string" || !/^[A-F0-9]{10}$/.test(start.userCode) ||
      typeof start.poll !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(start.poll) ||
      typeof start.expiresAt !== "number" || !Number.isSafeInteger(start.expiresAt) ||
      typeof start.intervalMs !== "number" || !Number.isSafeInteger(start.intervalMs) ||
      start.intervalMs < 1_000 || start.intervalMs > 30_000) {
    throw new ProtocolError("invalid", "Invalid machine sign-in challenge from relay.");
  }
  out(`Open ${origin}/admin/machine-sign-in and enter code ${start.userCode}.\n`);
  const deadline = Math.min(start.expiresAt, Date.now() + 300_000);
  while (Date.now() + start.intervalMs < deadline) {
    await Bun.sleep(start.intervalMs);
    signal.throwIfAborted();
    const result = await post("/v0/machine-sign-in/poll", { poll: start.poll }, signal);
    if (result.pending === true) continue;
    if (!isAccountId(result.account) || typeof result.session !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.session)) {
      throw new ProtocolError("invalid", "Invalid machine sign-in response from relay.");
    }
    const { account, session } = result;
    return {
      account,
      async announce(rv: string, expiresAt: number, active: AbortSignal) {
        await post("/v0/join-announcements", { v: 0, t: "join_announce", role: "machine", device, rv, expiresAt }, active, session);
      },
    };
  }
  throw new ProtocolError("expired", "The sign-in code expired. Run bosun join again.");
}
