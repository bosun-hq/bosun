import { createDeviceHttpAuthHeader, ed25519Sign } from "@bosun/crypto";
import {
  buildRecoveryRotationSupport, buildRecoveryRotationSupportRequest, isAccountId, parseRecoveryVaultEnvelope,
  recoveryAuthV1Digest, verifyRecoveryRotationSupport, verifyRecoveryRotationSupportRequest,
  type AccountKeys, type DeviceIdentity, type DeviceList, type RecoveryRotateEntry, type RecoveryRotationAbort,
  type RecoveryRotationSupport, type RecoveryVaultEnvelope, type RecoveryVaultSummary,
} from "@bosun/identity";
import { b64u, isRelayLoopback, ProtocolError, relayAuthResponse } from "@bosun/protocol";
import { devicePageEnd, isHash, MAX_PAGE, readMessage, type RelayMessage } from "../net/relay-pages";
import { EnrollmentFailure } from "./adapter";
import { classifyEnrollmentError, closeKind, HttpFailure, isCancelled, isNetworkDenial, knownMessages, retryAfterMs } from "./errors";
import type { FirstDeviceBinding, ProvisioningSocket } from "./first-device";
import { readNativeAccountCookie, requestNativeAccount } from "./native-account-http";
import { grantsEndpoint } from "./network-grant";
import { loginMethodsClient } from "./native-login-methods";
import type { PasskeyPlatform } from "./login-methods-port";

const failed = () => new EnrollmentFailure("failed");
// The socket closed, errored or went quiet: the relay was not reached or stopped answering.
const lost = () => new EnrollmentFailure("network");

/** What a failed transport call means: the host is not allowed for this build, the service answered
 * with a redirect it must not follow (an unexpected response), or it was not reached. The original
 * error stays as the cause, for the app log only. A cancelled call is passed through unchanged. */
function transportFailure(error: unknown, endpoint: URL): unknown {
  if (isCancelled(error)) return error;
  // The denied operation was a network request, so a denial here concerns the network capability. When this build's
  // manifest does not name the account host at all, the person is told which host is missing instead of "update Bosun".
  if (isNetworkDenial(error, true)) {
    return grantsEndpoint(endpoint)
      ? new EnrollmentFailure("blocked", { cause: error })
      : new EnrollmentFailure("host_not_granted", { cause: error, host: endpoint.host });
  }
  const message = error instanceof Error ? error.message : "";
  return new EnrollmentFailure(/redirect/i.test(message) ? "server" : "network", { cause: error });
}

/** The socket closed: the close code and the relay's fixed reason say whether it is the network or the service. */
function closeFailure(code: number, reason: string): EnrollmentFailure {
  if (code === 4403 && reason === "revoked") return new EnrollmentFailure("revoked_device");
  const kind = closeKind(code, reason);
  return new EnrollmentFailure(kind === "unknown" ? "failed" : kind, { cause: new Error(`websocket closed code=${code}`) });
}

const maxErrorBody = 16 * 1024;
const maxSuccessBody = 256 * 1024;

/** The body as text, read at most `limit` bytes; a longer body is cut (and so fails to parse) rather than buffered. */
async function boundedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return ""; }
      text += decoder.decode(value, { stream: true });
    }
  } catch { return ""; }
  return text + decoder.decode();
}

async function boundedJson(response: Response, limit: number): Promise<unknown> {
  return JSON.parse(await boundedText(response, limit));
}

/** An unexpected response from the account service: a success status with a body this client cannot use. */
const unexpected = (response?: Response) => new EnrollmentFailure("server", { cause: new HttpFailure(response?.status ?? 200) });

/** A non-success response, as the failure to show. Only the status, a short machine code from the body and
 * the wait the server asked for are read; the body text itself is never kept. */
async function httpFailure(response: Response): Promise<EnrollmentFailure> {
  let code: string | undefined;
  try {
    const body = await boundedJson(response, maxErrorBody) as { code?: unknown; error?: unknown; message?: unknown } | null;
    const raw = typeof body?.code === "string" ? body.code : typeof body?.error === "string" ? body.error : undefined;
    if (raw && /^[A-Za-z0-9_]{1,40}$/.test(raw)) code = raw;
    // Hooks of the account service throw a message without a code: only its own fixed strings are recognised.
    else if (typeof body?.message === "string" && Object.hasOwn(knownMessages, body.message)) code = knownMessages[body.message];
  } catch { /* no usable body */ }
  const cause = new HttpFailure(response.status, code,
    retryAfterMs(response.headers.get("retry-after") ?? response.headers.get("x-retry-after")));
  const problem = classifyEnrollmentError(cause);
  return new EnrollmentFailure(problem.kind === "unknown" ? "failed" : problem.kind, {
    cause, ...(problem.afterMs !== undefined && { afterMs: problem.afterMs }),
  });
}

async function readJson<T>(response: Response): Promise<T> {
  try { return await boundedJson(response, maxSuccessBody) as T; } catch { throw unexpected(response); }
}
const timeoutMs = 15_000;
const supportTimeoutMs = 30_000;
const maxPages = 1_000;
const maxUnits = 32 * 1024 * 1024;

export interface Announcement {
  v: 0;
  t: "join_announce";
  rv: string;
  device: string;
  role: "client" | "machine";
  expiresAt: number;
}

export type OAuthProvider = "github" | "google";

export interface AuthProviders {
  email: boolean;
  github: boolean;
  google: boolean;
  passkey: boolean;
  managedSync: boolean;
}

export interface RelayBinding extends FirstDeviceBinding {
  resetBind?: FirstDeviceBinding["bind"];
  email?: string;
  sponsorOnline: boolean;
  sponsorReachable: boolean;
  pairV1: boolean;
  hasManagedKey: boolean;
  vaults: readonly RecoveryVaultSummary[];
  recoveryRotation?: RecoveryRotationSession;
  announce(notice: Announcement, signal: AbortSignal): Promise<void>;
  getVault(slot: string, signal: AbortSignal): Promise<RecoveryVaultEnvelope>;
  putVault(envelope: RecoveryVaultEnvelope, signal: AbortSignal): Promise<void>;
  getManagedKey(signal: AbortSignal): Promise<string | null>;
  putManagedKey(code: string, signal: AbortSignal): Promise<void>;
  signOut(signal?: AbortSignal): Promise<void>;
  close(): void;
}

/** Uses the existing in-memory account session. The session owner supplies the
 * request function so the rotation flow never handles or stores session cookies. */
export interface RecoveryRotationSession {
  readonly account: string;
  readonly signedInAt: number;
  readonly supported: boolean;
  commit(entry: RecoveryRotateEntry, support: readonly RecoveryRotationSupport[], signal: AbortSignal): Promise<{
    head: { seq: number; hash: string };
    duplicate: boolean;
  }>;
}

const recoveryUpgrade = () => new ProtocolError("recovery_upgrade_required", "Recovery requires an updated account service");

export async function recoveryRotationReceipt(response: Response): Promise<Awaited<ReturnType<RecoveryRotationSession["commit"]>>> {
  if (!response.ok) {
    const raw = await boundedJson(response, maxErrorBody).catch(() => null) as { code?: unknown } | null;
    const errors = ["invalid", "invalid_support", "support_expired", "support_limit", "rate_limited", "too_large",
      "unauthorized", "reauth_required", "disabled", "seq_conflict", "rotation_limit", "aborted"];
    const code = response.status === 404 ? "recovery_upgrade_required"
      : typeof raw?.code === "string" && errors.includes(raw.code) ? raw.code : "recovery_unavailable";
    throw new ProtocolError(code, "Recovery rotation was refused");
  }
  const result = await boundedJson(response, maxSuccessBody).catch(() => null) as {
    head?: { seq?: unknown; hash?: unknown };
    duplicate?: unknown;
  } | null;
  if (response.status !== 200 || !result?.head || Object.keys(result).length !== 2 || Object.keys(result.head).length !== 2 ||
      typeof result.head.seq !== "number" || !Number.isSafeInteger(result.head.seq) || result.head.seq < 1 ||
      !isHash(result.head.hash) || typeof result.duplicate !== "boolean") throw unexpected(response);
  return { head: { seq: result.head.seq, hash: result.head.hash }, duplicate: result.duplicate };
}

export function provisioningRelay(
  endpoint: string,
  rawRequest: (url: string, options?: RequestInit) => Promise<Response> = fetch,
  openSocket = (url: string) => new WebSocket(url),
) {
  const url = new URL(endpoint);
  if ((url.protocol !== "wss:" && !(url.protocol === "ws:" && isRelayLoopback(url.hostname))) ||
      url.username || url.password || url.search || url.hash) throw failed();
  const request = async (target: string, options?: RequestInit): Promise<Response> => {
    try { return await requestNativeAccount(rawRequest, target, options); } catch (error) { throw transportFailure(error, url); }
  };
  if (url.pathname === "/") url.pathname = "/ws";
  const socketUrl = url.toString();
  const origin = url.origin.replace(/^ws/, "http");

  function post(path: string, body: string, signal: AbortSignal, cookie?: string) {
    return request(origin + path, {
      method: "POST", body, signal,
      headers: { "Content-Type": "application/json", Origin: origin, ...(cookie && { Cookie: cookie }) },
    });
  }

  async function providers(signal: AbortSignal): Promise<AuthProviders> {
    const fallback: AuthProviders = { email: true, github: false, google: false, passkey: false, managedSync: false };
    const response = await request(origin + "/v0/auth/providers", {
      method: "GET",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.status === 404) return fallback;
    if (!response.ok) throw await httpFailure(response);
    const body = await readJson<Partial<AuthProviders> | null>(response);
    if (!body || typeof body !== "object") return fallback;
    return {
      email: body.email !== false,
      github: body.github === true,
      google: body.google === true,
      passkey: body.passkey === true,
      managedSync: body.managedSync === true,
    };
  }

  function oauthStartUrl(provider: OAuthProvider, state: string): string {
    return `${origin}/v0/auth/oauth/start?provider=${encodeURIComponent(provider)}&state=${encodeURIComponent(state)}`;
  }

  async function sendCode(email: string, signal: AbortSignal) {
    const response = await post("/api/auth/email-otp/send-verification-otp", JSON.stringify({ email, type: "sign-in" }), signal);
    if (!response.ok) throw await httpFailure(response);
  }

  async function bindingFromSession(
    userId: string, initialCookie: string, signedInAt: number, signal: AbortSignal, emailOtp = false, initialEmail?: string,
  ): Promise<RelayBinding> {
    let cookie: string | undefined = initialCookie;
    const lookup = await request(origin + "/v0/accounts", { headers: { Cookie: cookie }, signal });
    if (!lookup.ok) throw await httpFailure(lookup);
    const existing = await readJson<{
      accountId?: unknown; userId?: unknown; email?: unknown; sponsorOnline?: unknown; sponsorReachable?: unknown;
      emailResetV1?: unknown; pairV1?: unknown; hasManagedKey?: unknown; vaults?: unknown; recoveryRotationV1?: unknown; recoveryRotationAbortV1?: unknown;
    } | null>(lookup);
    let accountId: string | null = null;
    if (existing !== null) {
      if (!isAccountId(existing.accountId) || existing.userId !== userId) throw unexpected(lookup);
      accountId = existing.accountId;
    }
    const email = typeof existing?.email === "string" && existing.email ? existing.email : initialEmail;
    const vaults: RecoveryVaultSummary[] = Array.isArray(existing?.vaults)
      ? (existing.vaults as unknown[]).filter((item): item is RecoveryVaultSummary =>
          typeof item === "object" && item !== null &&
          typeof (item as RecoveryVaultSummary).slot === "string" &&
          typeof (item as RecoveryVaultSummary).generation === "number" &&
          typeof (item as RecoveryVaultSummary).updatedAt === "number")
      : [];
    const sponsorOnline = existing?.sponsorOnline === true;
    const sponsorReachable = typeof existing?.sponsorReachable === "boolean" ? existing.sponsorReachable : sponsorOnline;
    const hasManagedKey = existing?.hasManagedKey === true;
    return {
      userId,
      ...(emailOtp && accountId && existing?.emailResetV1 === true && {
        async resetBind(genesis: string, replacement: string, abort: AbortSignal) {
          if (!cookie || Date.now() - signedInAt >= 300_000) throw new EnrollmentFailure("reset_reauth");
          const response = await post("/v0/accounts/reset", genesis, abort, cookie);
          if (response.status === 401 || response.status === 403) throw new EnrollmentFailure("reset_reauth");
          if (!response.ok) throw await httpFailure(response);
          if ((await readJson<{ accountId?: unknown }>(response)).accountId !== replacement) throw unexpected(response);
        },
      }),
      ...(email ? { email } : {}),
      accountId,
      sponsorOnline,
      sponsorReachable,
      pairV1: existing?.pairV1 === true,
      hasManagedKey,
      vaults,
      ...(accountId && existing?.recoveryRotationV1 === true && { recoveryRotation: {
        account: accountId,
        signedInAt,
        supported: true,
        async commit(entry, support, abort) {
          if (!cookie || entry.account !== accountId) throw failed();
          return recoveryRotationReceipt(await post("/v0/recovery/rotate", JSON.stringify({ entry, support }), abort, cookie));
        },
      } }),
      async announce(notice, abort) {
        if (!cookie || !accountId) throw failed();
        const result = await post("/v0/join-announcements", JSON.stringify(notice), abort, cookie);
        if (result.status === 409 && (await boundedJson(result, maxErrorBody).catch(() => null) as { error?: unknown } | null)?.error === "no_sponsor") {
          throw new EnrollmentFailure("no_sponsor");
        }
        if (result.status === 410) throw new EnrollmentFailure("expired");
        if (!result.ok) throw await httpFailure(result);
        if (result.status !== 204) throw unexpected(result);
      },
      async getVault(slot, abort) {
        if (!cookie || !accountId) throw failed();
        const result = await request(`${origin}/v0/accounts/vault/${encodeURIComponent(slot)}`, {
          headers: { Cookie: cookie }, signal: abort,
        });
        if (!result.ok) throw await httpFailure(result);
        const body = await readJson<{ envelope?: unknown } | null>(result);
        if (!body?.envelope) throw unexpected(result);
        const envelope = parseRecoveryVaultEnvelope(body.envelope);
        if (envelope.account !== accountId || envelope.slot !== slot) throw unexpected(result);
        return envelope;
      },
      async putVault(envelope, abort) {
        if (!cookie || !accountId) throw failed();
        const result = await request(`${origin}/v0/accounts/vault/${encodeURIComponent(envelope.slot)}`, {
          method: "PUT",
          body: JSON.stringify(envelope),
          signal: abort,
          headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie },
        });
        if (!result.ok) throw await httpFailure(result);
        const body = await readJson<{ slot?: unknown; generation?: unknown } | null>(result);
        if (body?.slot !== envelope.slot || body.generation !== envelope.generation) throw unexpected(result);
      },
      async getManagedKey(abort) {
        if (!cookie || !accountId) return null;
        const result = await request(`${origin}/v0/accounts/managed-key`, {
          headers: { Origin: origin, Cookie: cookie }, signal: abort,
        });
        if (result.status === 404) return null;
        if (!result.ok) throw await httpFailure(result);
        const body = await readJson<{ code?: unknown } | null>(result);
        return typeof body?.code === "string" && body.code.trim() ? body.code.trim() : null;
      },
      async putManagedKey(code, abort) {
        if (!cookie) throw failed();
        const result = await request(`${origin}/v0/accounts/managed-key`, {
          method: "PUT",
          body: JSON.stringify({ code }),
          signal: abort,
          headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie },
        });
        if (result.status === 404) return;
        if (!result.ok) throw await httpFailure(result);
      },
      async bind(genesis, account, abort) {
        if (!cookie) throw failed();
        const result = await post("/v0/accounts", genesis, abort, cookie);
        if (result.status === 409) throw new EnrollmentFailure("different_account");
        if (!result.ok) throw await httpFailure(result);
        if ((await readJson<{ accountId?: unknown } | null>(result))?.accountId !== account) throw unexpected(result);
      },
      async signOut(abort) {
        const activeCookie = cookie;
        cookie = undefined;
        if (!activeCookie) return;
        try {
          await request(origin + "/api/auth/sign-out", {
            method: "POST",
            ...(abort && { signal: abort }),
            headers: { "Content-Type": "application/json", Origin: origin, Cookie: activeCookie },
            body: "{}",
          });
        } catch { /* Best-effort session revocation; local cookie is already cleared. */ }
      },
      close() {
        cookie = undefined;
      },
    };
  }

  async function signIn(email: string, otp: string, signal: AbortSignal): Promise<RelayBinding> {
    const signedInAt = Date.now();
    const response = await post("/api/auth/sign-in/email-otp", JSON.stringify({ email, otp }), signal);
    if (!response.ok) throw await httpFailure(response);
    const session = await readJson<{ user?: { id?: unknown; email?: unknown } } | null>(response);
    const userId = session?.user?.id;
    const userEmail = typeof session?.user?.email === "string" ? session.user.email : email;
    const cookie = readNativeAccountCookie(response, "better-auth.session_token");
    if (!cookie || typeof userId !== "string" || !userId) throw unexpected(response);
    return bindingFromSession(userId, cookie, signedInAt, signal, true, userEmail);
  }

  async function exchangeOAuth(code: string, state: string, signal: AbortSignal): Promise<RelayBinding> {
    const signedInAt = Date.now();
    const response = await post("/v0/auth/oauth/exchange", JSON.stringify({ code, state }), signal);
    if (!response.ok) throw await httpFailure(response);
    const session = await readJson<{ user?: { id?: unknown; email?: unknown } } | null>(response);
    const userId = session?.user?.id;
    const userEmail = typeof session?.user?.email === "string" ? session.user.email : undefined;
    const cookie = readNativeAccountCookie(response, "better-auth.session_token");
    if (!cookie || typeof userId !== "string" || !userId) throw unexpected(response);
    return bindingFromSession(userId, cookie, signedInAt, signal, false, userEmail);
  }

  async function pollOAuth(pollSecret: string, signal: AbortSignal): Promise<{ status: "pending" } | { status: "ok"; binding: RelayBinding }> {
    const signedInAt = Date.now();
    const response = await post("/v0/auth/oauth/poll", JSON.stringify({ pollSecret }), signal);
    if (response.status === 202) return { status: "pending" };
    if (response.status === 410) throw new EnrollmentFailure("expired");
    if (!response.ok) {
      const body = await boundedJson(response, maxErrorBody).catch(() => null) as { error?: unknown } | null;
      if (body?.error === "account_disabled") throw new EnrollmentFailure("account_disabled");
      if (body?.error === "oauth_failed") throw new EnrollmentFailure("oauth_failed");
      throw await httpFailure(response);
    }
    const session = await readJson<{ user?: { id?: unknown; email?: unknown } } | null>(response);
    const userId = session?.user?.id;
    const userEmail = typeof session?.user?.email === "string" ? session.user.email : undefined;
    const cookie = readNativeAccountCookie(response, "better-auth.session_token");
    if (!cookie || typeof userId !== "string" || !userId) throw unexpected(response);
    return { status: "ok", binding: await bindingFromSession(userId, cookie, signedInAt, signal, false, userEmail) };
  }

  async function signInWithPasskey(passkeys: PasskeyPlatform, signal: AbortSignal): Promise<RelayBinding> {
    const signedInAt = Date.now();
    const begin = await request(origin + "/api/auth/passkey/generate-authenticate-options", {
      method: "GET",
      headers: { Origin: origin },
      signal,
    });
    if (!begin.ok) throw await httpFailure(begin);
    const challengeCookie = readNativeAccountCookie(begin, "better-auth.better-auth-passkey");
    const requestOptions = await readJson<PublicKeyCredentialRequestOptionsJSON | null>(begin);
    if (!challengeCookie || !requestOptions || typeof requestOptions.challenge !== "string" ||
        !/^[A-Za-z0-9_-]{16,256}$/.test(requestOptions.challenge) ||
        requestOptions.rpId !== url.hostname) throw unexpected(begin);
    const assertion = await passkeys.get(requestOptions, signal);
    signal.throwIfAborted();
    const finish = await post("/api/auth/passkey/verify-authentication", JSON.stringify({ response: assertion }), signal, challengeCookie);
    if (!finish.ok) throw await httpFailure(finish);
    const body = await readJson<{ session?: { userId?: unknown }; user?: { id?: unknown } } | null>(finish);
    const cookie = readNativeAccountCookie(finish, "better-auth.session_token");
    let userId = typeof body?.user?.id === "string" ? body.user.id
      : typeof body?.session?.userId === "string" ? body.session.userId
      : undefined;
    if (!cookie) throw unexpected(finish);
    try {
      if (!userId) {
        const sessionResp = await request(origin + "/api/auth/get-session", { headers: { Cookie: cookie, Origin: origin }, signal });
        if (!sessionResp.ok) throw await httpFailure(sessionResp);
        const sessionJson = await readJson<{ user?: { id?: unknown } } | null>(sessionResp);
        if (typeof sessionJson?.user?.id === "string") userId = sessionJson.user.id;
      }
      if (!userId) throw unexpected(finish);
      return await bindingFromSession(userId, cookie, signedInAt, signal);
    } catch (error) {
      void request(origin + "/api/auth/sign-out", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie },
        body: "{}",
      }).catch(() => {});
      throw error;
    }
  }

  async function abortRecoveryRotation(payload: RecoveryRotationAbort, signal: AbortSignal): Promise<"aborted" | "applied"> {
    const response = await post("/v0/recovery/rotate/abort", JSON.stringify(payload), signal);
    if (!response.ok) {
      const raw = await boundedJson(response, maxErrorBody).catch(() => null) as { code?: unknown } | null;
      const code = response.status === 404 ? "recovery_upgrade_required"
        : typeof raw?.code === "string" ? raw.code : "recovery_unavailable";
      throw new ProtocolError(code, "Recovery rotation abort was refused");
    }
    const body = await readJson<{ result?: unknown } | null>(response);
    if (body?.result === "never_applies") return "aborted";
    if (body?.result === "applied") return "applied";
    throw unexpected(response);
  }

  async function listVaultsWithDevice(account: string, device: DeviceIdentity, signal: AbortSignal): Promise<RecoveryVaultSummary[]> {
    const path = "/v0/accounts/vault";
    const authorization = await createDeviceHttpAuthHeader({
      account, device: device.device, sign: device.sign.seed, method: "GET", path, origin,
      body: new Uint8Array(),
    });
    const response = await request(origin + path, {
      method: "GET", signal,
      headers: { Authorization: authorization },
    });
    if (response.status === 400 || response.status === 404) return [];
    if (!response.ok) throw await httpFailure(response);
    const body = await readJson<{ vaults?: unknown } | null>(response);
    if (!body || !Array.isArray(body.vaults)) return [];
    return (body.vaults as unknown[]).filter((item): item is RecoveryVaultSummary =>
      typeof item === "object" && item !== null &&
      typeof (item as RecoveryVaultSummary).slot === "string" &&
      typeof (item as RecoveryVaultSummary).generation === "number" &&
      typeof (item as RecoveryVaultSummary).updatedAt === "number");
  }

  async function putVaultWithDevice(account: string, device: DeviceIdentity, envelope: RecoveryVaultEnvelope, signal: AbortSignal): Promise<void> {
    const path = `/v0/accounts/vault/${encodeURIComponent(envelope.slot)}`;
    const body = JSON.stringify(envelope);
    const authorization = await createDeviceHttpAuthHeader({
      account, device: device.device, sign: device.sign.seed, method: "PUT", path, origin,
      body: new TextEncoder().encode(body),
    });
    const response = await request(origin + path, {
      method: "PUT", body, signal,
      headers: { "Content-Type": "application/json", Authorization: authorization },
    });
    if (!response.ok) throw await httpFailure(response);
    const reply = await readJson<{ slot?: unknown; generation?: unknown } | null>(response);
    if (reply?.slot !== envelope.slot || reply.generation !== envelope.generation) throw unexpected(response);
  }

  async function deleteVaultWithDevice(account: string, device: DeviceIdentity, slot: string | undefined, signal: AbortSignal): Promise<void> {
    const path = slot ? `/v0/accounts/vault/${encodeURIComponent(slot)}` : "/v0/accounts/vault";
    const authorization = await createDeviceHttpAuthHeader({
      account, device: device.device, sign: device.sign.seed, method: "DELETE", path, origin,
      body: new Uint8Array(),
    });
    const response = await request(origin + path, {
      method: "DELETE", signal,
      headers: { Authorization: authorization },
    });
    if (!response.ok && response.status !== 404) throw await httpFailure(response);
  }


  async function connect(account: string, device: DeviceIdentity | AccountKeys, signal: AbortSignal): Promise<EnrollmentSocket> {
    const recovery = "root" in device;
    const replacement = recovery && device.recoveryVersion === 1;
    const mode = recovery ? "recovery" : "device";
    const member = recovery ? device.account : device.device;
    const seed = recovery ? device.root.seed : device.sign.seed;
    signal.throwIfAborted();
    let ws: ReturnType<typeof openSocket>;
    try { ws = openSocket(socketUrl); } catch (error) { throw transportFailure(error, url); }
    let receive: ((message: RelayMessage) => void) | undefined;
    let fail: ((error?: unknown) => void) | undefined;
    let opened: (() => void) | undefined;
    let closed = false;
    let ended: unknown;
    let recoveryGeneration: number | undefined;

    // `reason` is why the exchange ended when it was not asked to: it fails the pending exchange with it.
    function close(reason?: unknown) {
      if (closed) return;
      closed = true;
      ended = reason;
      signal.removeEventListener("abort", aborted);
      fail?.(reason);
      ws.close();
    }
    const aborted = () => close(signal.reason);

    ws.onopen = () => {
      try { opened?.(); } catch { close(); }
    };
    // The close event follows an error and carries the code; the timer only covers an error with no close.
    ws.onclose = event => close(replacement && recoveryGeneration === undefined && event?.code === 4401
      ? recoveryUpgrade() : closeFailure(event?.code ?? 1006, event?.reason ?? ""));
    ws.onerror = () => { setTimeout(() => close(lost()), 250); };
    ws.onmessage = event => {
      if (!receive) return;
      try {
        if (typeof event.data !== "string") throw failed();
        receive(readMessage(event.data));
      } catch {
        close();
      }
    };
    signal.addEventListener("abort", aborted, { once: true });

    function exchange<T>(run: () => void, match: (message: RelayMessage) => T | undefined, waitMs = timeoutMs): Promise<T> {
      signal.throwIfAborted();
      if (closed) throw ended ?? failed();
      if (fail) throw failed();
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => close(lost()), waitMs);
        function reset() {
          clearTimeout(timer);
          receive = fail = opened = undefined;
        }
        fail = (error) => {
          reset();
          reject(error ?? failed());
        };
        receive = message => {
          if (message.t === "error" || message.t === "rejected") {
            const code = message.code === "seq_conflict" || message.code === "superseded" ||
              message.code === "revoked_device" || message.code === "rate_limited" || message.code === "rate_limit" ||
              message.code === "busy" || message.code === "unauthorized" || message.code === "recovery_upgrade_required" ||
              message.code === "stale_recovery_generation" || message.code === "support_limit" ? message.code : "rejected";
            fail?.(new ProtocolError(code, "Relay rejected enrollment operation"));
            return;
          }
          const value = match(message);
          if (value === undefined) return;
          reset();
          resolve(value);
        };
        try { run(); } catch { close(); }
      });
    }

    const send = (message: object) => ws.send(JSON.stringify(message));
    try {
      const challenge = await exchange(
        () => {
          const hello = () => send({
            v: 0, t: "hello", mode, account, device: member, ...(replacement && { recoveryRotationV1: true }),
          });
          if (ws.readyState === 1) hello();
          else opened = hello;
        },
        message => message.t === "challenge" ? message : undefined,
      );
      let auth: ReturnType<typeof relayAuthResponse> & { generation?: number };
      if (replacement) {
        const { nonce, relay, at, generation } = challenge;
        if (Object.keys(challenge).length !== 6 || typeof generation !== "number" || !Number.isInteger(generation) ||
            generation < 1 || generation > 64 || !isHash(nonce) || relay !== url.origin ||
            typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) throw recoveryUpgrade();
        recoveryGeneration = generation;
        const digest = recoveryAuthV1Digest({ relay: url.origin, account, nonce, at, generation });
        auth = { v: 0, t: "auth", sig: b64u(ed25519Sign(seed, digest)), generation };
      } else {
        if (recovery && Object.keys(challenge).length !== 5) throw recoveryUpgrade();
        auth = relayAuthResponse(challenge, socketUrl, account, member, seed, mode);
      }
      await exchange(() => send(auth), message => {
        if (message.t !== "welcome") return;
        if (message.device !== member) throw failed();
        return true;
      });
    } catch (error) {
      close();
      if (replacement && recoveryGeneration === undefined && error instanceof ProtocolError &&
          (error.code === "rejected" || error.code === "unauthorized")) throw recoveryUpgrade();
      throw error;
    }
    let lastGrantsNext = 0;
    return {
      close,
      ...(recoveryGeneration !== undefined && { recoveryGeneration }),
      async devices(expected, from) {
        if (expected !== account) throw failed();
        let after = from;
        const entries: RelayMessage[] = [];
        let units = 0;
        for (let i = 0; i < maxPages; i++) {
          const page: RelayMessage[] = [];
          const end = await exchange(() => send({ v: 0, t: "devs", account, after }), message => {
            if (message.t === "dev") {
              if (message.account !== account || message.seq !== after + page.length + 1 || page.length >= MAX_PAGE) throw failed();
              units += JSON.stringify(message).length;
              if (units > maxUnits) throw failed();
              page.push(message);
            }
            if (message.t === "devs_end") {
              if (message.account !== account) throw failed();
              return devicePageEnd(message, after, page.length);
            }
          });
          entries.push(...page);
          if (!end.more) return { entries, head: end.head };
          after = end.next;
        }
        throw failed();
      },
      lastGrantCursor() { return lastGrantsNext; },
      async grants() {
        let after = 0;
        let units = 0;
        const entries: RelayMessage[] = [];
        for (let i = 0; i < maxPages; i++) {
          let count = 0;
          const end = await exchange(() => send({ v: 0, t: "grants", to: member, after }), message => {
            if (message.t === "grant") {
              if (message.to !== member || message.account !== account || ++count > MAX_PAGE) throw failed();
              units += JSON.stringify(message).length;
              if (units > maxUnits) throw failed();
              entries.push(message);
            }
            if (message.t !== "grants_end") return;
            const { next, more } = message;
            if (message.to !== member || message.count !== count || typeof next !== "number" ||
                !Number.isSafeInteger(next) || typeof more !== "boolean" ||
                (count ? next <= after : next !== after || more)) throw failed();
            return { next, more };
          });
          if (!end.more) {
            lastGrantsNext = end.next;
            return entries;
          }
          after = end.next;
        }
        throw failed();
      },
      async append(entry) {
        await exchange(() => send(entry), message =>
          message.t === "dev_appended" && message.account === account && message.seq === entry.seq ? true : undefined);
      },
      async grant(envelope) {
        await exchange(() => send(envelope), message =>
          message.t === "granted" && message.scope === envelope.scope && message.key === envelope.key && message.to === envelope.to
            ? true : undefined);
      },
      async collectRecoverySupport(list, now = Date.now) {
        if (recovery || device.role !== "client" || list.account !== account) throw failed();
        const active = [...list.active()].map(member => member.device).sort();
        if (active.length > 64) throw new ProtocolError("support_limit", "Too many active devices for recovery rotation");
        const waiting = new Set(active);
        const received = new Map<string, RecoveryRotationSupport>();
        const request = buildRecoveryRotationSupportRequest(list, device, { expiresAt: now() + supportTimeoutMs });
        try {
          return await exchange(() => send(request), raw => {
            if (raw.t === "recovery_rotation_support_request") {
              const forwarded = verifyRecoveryRotationSupportRequest(list, raw, now());
              send({ v: 0, t: "recovery_rotation_support_response", support: buildRecoveryRotationSupport(list, device, forwarded) });
            } else if (raw.t === "recovery_rotation_support_response" && Object.keys(raw).length === 3) {
              const support = verifyRecoveryRotationSupport(list, raw.support, request, now());
              if (waiting.delete(support.device)) received.set(support.device, support);
              if (waiting.size === 0) return active.map(member => received.get(member)!);
            }
          }, supportTimeoutMs);
        } catch (error) {
          signal.throwIfAborted();
          if (waiting.size && error instanceof EnrollmentFailure && error.code === "network") {
            throw new RecoverySupportUnavailable([...waiting]);
          }
          throw error;
        }
      },
      async clearPush(provider) {
        await exchange(() => send(provider === "fcm"
          ? { v: 0, t: "push_register_fcm", token: null, notices: false, activity: null }
          : { v: 0, t: "push_register", notification: null, activity: null, update: null }),
        message => message.t === "push_registered" ? true : undefined);
      },
    };
  }

  async function health(signal: AbortSignal): Promise<"ready" | "unavailable" | "unknown"> {
    try {
      const response = await request(origin + "/health", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      await response.body?.cancel();
      if (response.status === 200) return "ready";
      if (response.status === 503) return "unavailable";
    } catch (error) {
      signal.throwIfAborted();
      // Not reachable is "unknown"; a host this build may not contact is a different answer.
      if (error instanceof EnrollmentFailure && error.code === "host_not_granted") throw error;
      if (classifyEnrollmentError(error).kind === "blocked") throw new EnrollmentFailure("blocked", { cause: error });
    }
    return "unknown";
  }

  return {
    socketUrl, providers, oauthStartUrl, exchangeOAuth, pollOAuth, sendCode, signIn, signInWithPasskey, connect, health, abortRecoveryRotation,
    listVaultsWithDevice, putVaultWithDevice, deleteVaultWithDevice,
    loginMethods: (account: string) => loginMethodsClient(socketUrl, account, rawRequest),
  };
}

export interface EnrollmentSocket extends ProvisioningSocket {
  clearPush?(provider: "apns" | "fcm"): Promise<void>;
  readonly recoveryGeneration?: number;
  grants(): Promise<readonly unknown[]>;
  lastGrantCursor?(): number;
  collectRecoverySupport?(list: DeviceList, now?: () => number): Promise<readonly RecoveryRotationSupport[]>;
}

export class RecoverySupportUnavailable extends ProtocolError {
  constructor(readonly missingDevices: readonly string[]) {
    super("recovery_support_unavailable", "Some active devices did not confirm recovery rotation support");
  }
}
