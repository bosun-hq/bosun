import { ed25519Sign, sha256 } from "@bosun/crypto";
import {
  accountKey,
  accountSigner,
  addEntry,
  buildGrant,
  committedAccountKey,
  createDevice,
  DeviceList,
  deviceSigner,
  entryHash,
  exportDevice,
  importDevice,
  isAccountId,
  isDeviceId,
  joinRequest,
  keyActiveEntry,
  keyEntry,
  keyIdOf,
  keyNumber,
  newKey,
  openGrant,
  openPassphraseRecoveryVault,
  PAIR_TTL_MS,
  parseDeviceEntry,
  parseGrant,
  parseRecoveryVaultEnvelope,
  prepareFirstDevice,
  recoveryAuthV1Digest,
  RecoveryHistory,
  restoreAccount,
  revokeEntry,
  runPairJoiner,
  verifyRecoveryKeys,
  WebSocketRendezvous,
  type AccountKeys,
  type Checkpoint,
  type CommittedKey,
  type DeviceEntry,
  type DeviceIdentity,
  type GrantEnvelope,
  type KeyEntry,
  type PairResult,
  type RecoveryVaultEnvelope,
  type RecoveryVaultSummary,
  type StoredDevice,
} from "@bosun/identity";
import { b64u, fromB64u, isRelayLoopback, ProtocolError, relayAuthResponse } from "@bosun/protocol";
import { browserDeviceProfile } from "./device-profile.ts";
import type { WebPushRegistrationPayload } from "./types.ts";
import { recoverySyncSlotFor, type RecoverySyncKeyStore } from "./web-device-keys.ts";

export interface AuthProviders {
  email: boolean;
  github: boolean;
  google: boolean;
  passkey: boolean;
}

export interface AccountLookupResult {
  accountId: string | null;
  email?: string;
  sponsorOnline: boolean;
  sponsorReachable: boolean;
  pairV1: boolean;
  vaults: readonly RecoveryVaultSummary[];
  hasPassphraseVault: boolean;
  emailResetV1: boolean;
  webPushPublicKey?: string;
}

export interface DirectEnrollmentResult {
  accountId: string;
  device: DeviceIdentity;
  list: DeviceList;
}

type FirstDeviceStageStep = "staged" | "bound" | "key_committed" | "granted";

interface FirstDeviceStageJournal {
  v: 1;
  relay: string;
  loginIdentity: string;
  accountId: string;
  step: FirstDeviceStageStep;
  genesis: string;
  device: StoredDevice;
  commit: KeyEntry;
  grants: GrantEnvelope[];
}

export function firstDeviceStageSlotFor(relaySocketUrl: string, loginIdentity: string): string {
  const normalized = `${relaySocketUrl.trim()}\0${loginIdentity.trim().toLowerCase()}`;
  const digest = b64u(sha256(new TextEncoder().encode("bosun/first-device-stage/v1"), new TextEncoder().encode(normalized)));
  return `first-device-stage-v1:${digest}`;
}

/** Browser-local slot tracking THIS browser's own client device IDs for `(relaySocketUrl, accountId)`. */
export function selfDevicesSlotFor(relaySocketUrl: string, accountId: string): string {
  const normalized = `${relaySocketUrl.trim()}\0${accountId.trim()}`;
  const digest = b64u(sha256(new TextEncoder().encode("bosun/self-devices/v1"), new TextEncoder().encode(normalized)));
  return `self-devices-v1:${digest}`;
}

export async function loadTrackedSelfDevices(
  recoverySync: RecoverySyncKeyStore,
  relaySocketUrl: string,
  accountId: string,
): Promise<string[]> {
  try {
    const raw = await recoverySync.get(selfDevicesSlotFor(relaySocketUrl, accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && isDeviceId(item) && !out.includes(item)) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function setTrackedSelfDevices(
  recoverySync: RecoverySyncKeyStore,
  relaySocketUrl: string,
  accountId: string,
  deviceIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(deviceIds.filter(id => isDeviceId(id)))];
  const slot = selfDevicesSlotFor(relaySocketUrl, accountId);
  if (unique.length === 0) {
    await recoverySync.delete(slot);
  } else {
    await recoverySync.set(slot, JSON.stringify(unique));
  }
}

export async function recordTrackedSelfDevice(
  recoverySync: RecoverySyncKeyStore,
  relaySocketUrl: string,
  accountId: string,
  deviceId: string,
): Promise<void> {
  if (!isDeviceId(deviceId) || !isAccountId(accountId)) return;
  const existing = await loadTrackedSelfDevices(recoverySync, relaySocketUrl, accountId);
  if (!existing.includes(deviceId)) {
    existing.push(deviceId);
    await setTrackedSelfDevices(recoverySync, relaySocketUrl, accountId, existing);
  }
}

function parseFirstDeviceStage(
  raw: string,
  expectedRelay: string,
  expectedLoginIdentity: string,
): FirstDeviceStageJournal | null {
  try {
    const parsed = JSON.parse(raw) as Partial<FirstDeviceStageJournal>;
    if (
      parsed.v !== 1 ||
      parsed.relay !== expectedRelay ||
      parsed.loginIdentity !== expectedLoginIdentity ||
      !isAccountId(parsed.accountId) ||
      (parsed.step !== "staged" && parsed.step !== "bound" && parsed.step !== "key_committed" && parsed.step !== "granted") ||
      typeof parsed.genesis !== "string" ||
      !parsed.device ||
      !parsed.commit ||
      !Array.isArray(parsed.grants) ||
      parsed.grants.length !== 2
    ) {
      return null;
    }
    return parsed as FirstDeviceStageJournal;
  } catch {
    return null;
  }
}

export interface FirstDevicePrepared {
  accountId: string;
  recoveryCode: string;
  confirmationGroup: number;
  device: DeviceIdentity;
  keys: AccountKeys;
  genesis: ReturnType<typeof prepareFirstDevice>["genesis"];
  confirmGroup(input: string): boolean;
}

export interface SecondaryPairingHandle {
  /** The digits that both sides show. Only an earlier version of the app asks its person to compare them. */
  readonly code: string;
  expiresAt: number;
  device: DeviceIdentity;
  /** Resolves once the account lists this device and its active account key can be read. */
  waitForCompletion(): Promise<PairResult>;
  cancel(): void;
}

/** Slot with the client keys that this browser uses in an account of a relay. */
function accountDeviceSlotFor(relaySocketUrl: string, accountId: string): string {
  const normalized = `${relaySocketUrl.trim()}\0${accountId.trim()}`;
  return `device-keys-v1:${b64u(sha256(new TextEncoder().encode("bosun/account-device/v1"), new TextEncoder().encode(normalized)))}`;
}

/**
 * The keys stay in this browser after a sign-out, so that signing in again does not add another
 * device to the account. They give access only while the account still lists the device.
 */
export async function loadAccountDevice(
  sync: RecoverySyncKeyStore, relaySocketUrl: string, accountId: string,
): Promise<DeviceIdentity | null> {
  try {
    const raw = await sync.get(accountDeviceSlotFor(relaySocketUrl, accountId));
    const device = raw ? importDevice(JSON.parse(raw)) : null;
    return device?.role === "client" ? device : null;
  } catch {
    return null;
  }
}

export async function saveAccountDevice(
  sync: RecoverySyncKeyStore, relaySocketUrl: string, accountId: string, device: DeviceIdentity,
): Promise<void> {
  await sync.set(accountDeviceSlotFor(relaySocketUrl, accountId), JSON.stringify(exportDevice(device)));
}

/** The keys this browser used in the account before, or new ones that it keeps from now on. */
export async function accountDeviceFor(
  sync: RecoverySyncKeyStore, relaySocketUrl: string, accountId: string,
): Promise<DeviceIdentity> {
  const known = await loadAccountDevice(sync, relaySocketUrl, accountId);
  if (known) return known;
  const device = createDevice("client");
  await saveAccountDevice(sync, relaySocketUrl, accountId, device);
  return device;
}

export async function forgetAccountDevice(sync: RecoverySyncKeyStore, relaySocketUrl: string, accountId: string): Promise<void> {
  await sync.delete(accountDeviceSlotFor(relaySocketUrl, accountId));
}

export interface WebPushEnvironment {
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  isIos: boolean;
  isStandalone: boolean;
  needsIosHomeScreenInstall: boolean;
}

export const DEFAULT_RELAY_URL = "wss://relay.bosun.sh";

export function validateRelayUrl(raw: string, allowInsecureLoopback = true): { socketUrl: string; httpOrigin: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ProtocolError("invalid_relay_url", "请输入有效的中继地址");
  }
  const normalized = /^wss?:\/\//i.test(trimmed)
    ? trimmed
    : /^https?:\/\//i.test(trimmed)
      ? trimmed.replace(/^http/i, "ws")
      : `wss://${trimmed}`;

  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new ProtocolError("invalid_relay_url", "中继地址格式无效");
  }

  const secure = url.protocol === "wss:";
  const loopbackDev = url.protocol === "ws:" && allowInsecureLoopback && isRelayLoopback(url.hostname);
  if (!secure && !loopbackDev) {
    throw new ProtocolError("insecure_relay_url", "生产环境仅允许 wss:// 中继地址（开发模式允许 ws://127.0.0.1 或 ws://localhost）");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ProtocolError("invalid_relay_url", "中继地址不能包含认证信息、查询参数或片段");
  }
  if (url.pathname === "/") url.pathname = "/ws";
  const socketUrl = url.toString();
  const httpOrigin = url.origin.replace(/^ws/i, "http");
  return { socketUrl, httpOrigin };
}

/** Converts a base64url VAPID public key into a Uint8Array for PushManager.subscribe. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

/** Builds the Bosun relay WebSocket frame for Web Push registration/unregistration (Track 0 wire shape). */
export function buildWebPushRegisterMessage(
  subscription: WebPushRegistrationPayload | null,
): Record<string, unknown> {
  if (!subscription) {
    return {
      v: 0,
      t: "push_register_web",
      subscription: null,
    };
  }
  return {
    v: 0,
    t: "push_register_web",
    subscription: {
      endpoint: subscription.endpoint,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    },
  };
}

export function detectWebPushEnvironment(
  ua = typeof navigator !== "undefined" ? navigator.userAgent : "",
  standaloneOverride?: boolean,
): WebPushEnvironment {
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
  const mediaStandalone = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(display-mode: standalone)").matches
    : false;
  const navStandalone = typeof navigator !== "undefined" && Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  const isStandalone = standaloneOverride ?? (mediaStandalone || navStandalone);

  const hasApis =
    typeof window !== "undefined" &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    "PushManager" in window;

  const permission: NotificationPermission | "unsupported" =
    typeof Notification !== "undefined" ? Notification.permission : "unsupported";

  return {
    supported: hasApis,
    permission,
    isIos,
    isStandalone,
    needsIosHomeScreenInstall: isIos && !isStandalone,
  };
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_RETRY_AFTER_SECONDS = 86_400;

function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (Number.isFinite(secs)) {
      return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, secs));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSecs = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, diffSecs));
  }
  return undefined;
}

function parseRetryAfterNumber(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(raw)));
}

export class AccountHttpError extends ProtocolError {
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(code: string, message: string, status: number, retryAfterSeconds?: number) {
    super(code, message);
    this.name = "AccountHttpError";
    this.status = status;
    if (retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
}

export interface WebAccountClientOptions {
  relayUrl: string;
  allowInsecureLoopback?: boolean;
  fetchImpl?: FetchLike;
  openSocket?: (url: string) => WebSocket;
}

export type OAuthProvider = "github" | "google";


export interface OAuthAttempt {
  provider: OAuthProvider;
  /** Base64url of 32 random bytes. Keep in memory only; never put it in a URL or storage. */
  pollSecret: string;
  startUrl: string;
}

const OAUTH_STATE_DOMAIN = new TextEncoder().encode("bosun/oauth-state/v1");

/** `state = b64u(sha256("bosun/oauth-state/v1" || pollSecret))`, matching `apps/api` exactly. */
export function oauthStateFromPollSecret(pollSecret: Uint8Array): string {
  if (pollSecret.length !== 32) throw new ProtocolError("invalid", "OAuth poll secret must be 32 bytes");
  return b64u(sha256(OAUTH_STATE_DOMAIN, pollSecret));
}

/**
 * Browser-native Account & Enrollment client using standard `fetch` (`credentials: "include"`)
 * and `WebSocket` for Email OTP, OAuth/Passkey links, first-device enrollment, secondary
 * CPace/SAS pairing, and VAPID Web Push key retrieval.
 */
export class WebAccountClient {
  readonly socketUrl: string;
  readonly httpOrigin: string;
  private readonly fetchImpl: FetchLike;
  private readonly openSocket: (url: string) => WebSocket;

  constructor(options: WebAccountClientOptions) {
    const validated = validateRelayUrl(options.relayUrl, options.allowInsecureLoopback ?? true);
    this.socketUrl = validated.socketUrl;
    this.httpOrigin = validated.httpOrigin;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.openSocket = options.openSocket ?? ((url: string) => new WebSocket(url));
  }

  private async jsonRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.httpOrigin}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      let message = `请求失败 (${response.status})`;
      let retryAfterSeconds = parseRetryAfterHeader(
        response.headers?.get?.("Retry-After") ?? response.headers?.get?.("X-Retry-After") ?? null,
      );
      try {
        const err = await response.json() as {
          message?: string;
          error?: string;
          code?: string;
          retryAfter?: unknown;
        };
        if (typeof err.message === "string" && err.message) message = err.message;
        else if (typeof err.error === "string" && err.error) message = err.error;
        else if (typeof err.code === "string" && err.code) message = err.code;
        if (retryAfterSeconds === undefined) {
          retryAfterSeconds = parseRetryAfterNumber(err.retryAfter);
        }
      } catch {
        // Ignore non-JSON error responses.
      }
      const code = response.status === 429 ? "rate_limit" : "http_error";
      throw new AccountHttpError(code, message, response.status, retryAfterSeconds);
    }
    if (response.status === 204 || response.status === 205) {
      return undefined as T;
    }
    const text = await response.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  async fetchProviders(signal?: AbortSignal): Promise<AuthProviders> {
    try {
      const data = await this.jsonRequest<Partial<AuthProviders>>("/v0/auth/providers", {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      return {
        email: data.email !== false,
        github: data.github === true,
        google: data.google === true,
        passkey: data.passkey === true,
      };
    } catch {
      return { email: true, github: false, google: false, passkey: false };
    }
  }

  /**
   * Starts a sign-in with Better Auth's own redirect and returns the provider's page. The browser
   * comes back to `callbackUrl` with the account session set, or to `errorUrl`.
   */
  async startOAuthRedirect(provider: OAuthProvider, callbackUrl: string, errorUrl: string): Promise<string> {
    const started = await this.jsonRequest<{ url?: unknown }>("/api/auth/sign-in/social", {
      method: "POST",
      body: JSON.stringify({ provider, callbackURL: callbackUrl, errorCallbackURL: errorUrl, disableRedirect: true }),
    });
    // The caller navigates to this, and a custom server chose it: a `javascript:` URL would run in this app's origin.
    if (typeof started?.url !== "string" || !/^https:\/\//i.test(started.url)) {
      throw new AccountHttpError("http_error", "oauth_failed", 502);
    }
    return started.url;
  }

  oauthStartUrl(provider: "github" | "google", state: string): string {
    return `${this.httpOrigin}/v0/auth/oauth/start?provider=${encodeURIComponent(provider)}&state=${encodeURIComponent(state)}`;
  }

  /**
   * Prepares one OAuth sign-in for the iOS app. The random `pollSecret` stays in memory; only its hash (`state`)
   * goes into the authorization URL. The browser ends on `bosun://auth/callback` with a one-time code, and
   * `redeemOAuthReturn` needs both the code and the secret.
   */
  createOAuthAttempt(provider: OAuthProvider): OAuthAttempt {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    try {
      return {
        provider,
        pollSecret: b64u(secret),
        startUrl: `${this.oauthStartUrl(provider, oauthStateFromPollSecret(secret))}&return=app`,
      };
    } finally {
      secret.fill(0);
    }
  }

  /**
   * Redeems the `bosun://auth/callback` link that ended an attempt. The server sets the session cookie on the
   * response. Its failures throw `AccountHttpError` (`oauth_failed`, `account_disabled`, `invalid_code`, 429).
   */
  async redeemOAuthReturn(attempt: OAuthAttempt, callbackUrl: string, signal?: AbortSignal): Promise<void> {
    const returned = new URL(callbackUrl).searchParams;
    const state = oauthStateFromPollSecret(fromB64u(attempt.pollSecret));
    const code = returned.get("code");
    if (returned.get("state") !== state || !code) {
      throw new AccountHttpError("http_error", returned.get("error") || "oauth_failed", 400);
    }
    const response = await this.fetchImpl(`${this.httpOrigin}/v0/auth/oauth/exchange`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, state, pollSecret: attempt.pollSecret }),
      ...(signal ? { signal } : {}),
    });
    if (response.ok) return;
    let failure = "";
    try {
      const err = (await response.json()) as { error?: unknown; code?: unknown };
      failure = typeof err.error === "string" ? err.error : typeof err.code === "string" ? err.code : "";
    } catch {
      // Ignore non-JSON error responses.
    }
    throw new AccountHttpError(
      response.status === 429 ? "rate_limit" : "http_error",
      failure || `请求失败 (${response.status})`,
      response.status,
      parseRetryAfterHeader(response.headers?.get?.("Retry-After") ?? null),
    );
  }

  passkeySignInUrl(): string {
    return `${this.httpOrigin}/api/auth/passkey/generate-authenticate-options`;
  }

  async sendEmailOtp(email: string, signal?: AbortSignal): Promise<void> {
    await this.jsonRequest("/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      body: JSON.stringify({ email: email.trim(), type: "sign-in" }),
      signal: signal ?? AbortSignal.timeout(30_000),
    });
  }

  async verifyEmailOtp(
    email: string,
    otp: string,
    signal?: AbortSignal,
    onOtpConsumed?: () => void,
  ): Promise<AccountLookupResult> {
    await this.jsonRequest("/api/auth/sign-in/email-otp", {
      method: "POST",
      body: JSON.stringify({ email: email.trim(), otp: otp.trim() }),
      ...(signal ? { signal } : {}),
    });
    onOtpConsumed?.();
    return this.lookupAccount(signal);
  }

  /** Reads the verified mailbox bound to the current browser session cookie (returns `null` when signed out). */
  async lookupSessionEmail(signal?: AbortSignal): Promise<string | null> {
    const data = await this.jsonRequest<{ user?: { email?: unknown } } | null>("/api/auth/get-session", {
      method: "GET",
      ...(signal ? { signal } : {}),
    });
    const email = typeof data?.user?.email === "string" ? data.user.email.trim() : "";
    return email || null;
  }

  async lookupAccount(signal?: AbortSignal): Promise<AccountLookupResult> {
    const data = await this.jsonRequest<Record<string, unknown> | null>("/v0/accounts", {
      method: "GET",
      ...(signal ? { signal } : {}),
    });
    const accountId = data && isAccountId(data.accountId) ? data.accountId : null;
    const email = data && typeof data.email === "string" ? data.email : undefined;
    const webPushPublicKey = data && typeof data.webPushPublicKey === "string" && data.webPushPublicKey
      ? data.webPushPublicKey
      : undefined;
    const vaults: RecoveryVaultSummary[] = Array.isArray(data?.vaults)
      ? (data.vaults as unknown[]).filter((item): item is RecoveryVaultSummary =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as RecoveryVaultSummary).slot === "string" &&
          typeof (item as RecoveryVaultSummary).generation === "number" &&
          typeof (item as RecoveryVaultSummary).updatedAt === "number",
        )
      : [];
    return {
      accountId,
      ...(email ? { email } : {}),
      ...(webPushPublicKey ? { webPushPublicKey } : {}),
      sponsorOnline: data?.sponsorOnline === true,
      sponsorReachable: typeof data?.sponsorReachable === "boolean" ? data.sponsorReachable : data?.sponsorOnline === true,
      pairV1: data?.pairV1 === true,
      vaults,
      hasPassphraseVault: vaults.some(v => v.slot === "passphrase"),
      emailResetV1: data?.emailResetV1 === true,
    };
  }

  /**
   * Seamless, crash-resumable first-device enrollment without any mandatory recovery-code screen
   * or word/group confirmation, matching `apps/client/src/enrollment/first-device.ts`.
   *
   * Durability & safety invariants:
   * - Requires protected `recoverySync` storage scoped to `(relay, loginIdentity)`.
   * - Persists BOTH the resumable stage journal AND the recovery-sync slot BEFORE any remote
   *   mutation (`POST /v0/accounts`). Storage errors fail closed BEFORE creating a server account.
   * - On retry after interruption (whether `POST /v0/accounts` landed or not), resumes the exact
   *   staged `(accountId, device, genesis, commit, grants)` instead of stranding or duplicating.
   * - Verifies same account, active `k1` publication, and readable recipient grant BEFORE clearing
   *   the staged journal (and after calling optional `onDeviceReady` to persist device keys).
   */
  async completeFirstDeviceDirectly(options: {
    recoverySync: RecoverySyncKeyStore;
    loginIdentity: string;
    expectedAccountId?: string | null;
    onDeviceReady?: (device: DeviceIdentity, accountId: string) => Promise<void>;
    signal?: AbortSignal;
    now?: () => number;
  }): Promise<DirectEnrollmentResult> {
    const now = options.now ?? Date.now;
    const signal = options.signal ?? AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    const loginIdentity = options.loginIdentity.trim().toLowerCase();
    if (!loginIdentity) {
      throw new ProtocolError("invalid_login_identity", "缺少登录账号标识，无法安全完成首台设备初始化");
    }
    const stageSlot = firstDeviceStageSlotFor(this.socketUrl, loginIdentity);

    // 1. Inspect existing staged enrollment journal first (fail closed on storage read error).
    let rawStage: string | null;
    try {
      rawStage = await options.recoverySync.get(stageSlot);
    } catch {
      throw new ProtocolError("storage_error", "无法读取本机加密暂存状态，已中止注册以防账号孤立");
    }

    let stage: FirstDeviceStageJournal | null = rawStage
      ? parseFirstDeviceStage(rawStage, this.socketUrl, loginIdentity)
      : null;

    if (stage && options.expectedAccountId && options.expectedAccountId !== stage.accountId) {
      // Another device won the race before this stage bound on the server.
      await options.recoverySync.delete(stageSlot).catch(() => {});
      stage = null;
    }

    if (!stage) {
      if (options.expectedAccountId) {
        throw new ProtocolError("no_staged_enrollment", "当前账号未在本机找到未完成的首台设备暂存记录");
      }
      const first = prepareFirstDevice(now());
      const accountId = first.keys.account;
      first.keys.root.seed.fill(0);
      first.keys.rbox.secretKey.fill(0);
      const recoveryCode = first.recoveryCode;
      first.recoveryCode = "";
      try {
        const stagedList = DeviceList.verify([first.genesis], { account: accountId });
        const { material, entry: commitEntry, grants } = accountKey({
          list: stagedList,
          author: first.device,
          at: now(),
        });
        material.secret.fill(0);
        const nextStage: FirstDeviceStageJournal = {
          v: 1,
          relay: this.socketUrl,
          loginIdentity,
          accountId,
          step: "staged",
          genesis: JSON.stringify(first.genesis),
          device: exportDevice(first.device),
          commit: commitEntry,
          grants,
        };
        // Persist BOTH recovery-sync slot and resumable stage BEFORE any remote mutation.
        // Any storage failure MUST abort before `POST /v0/accounts`.
        try {
          await options.recoverySync.set(recoverySyncSlotFor(accountId), recoveryCode);
          await options.recoverySync.set(stageSlot, JSON.stringify(nextStage));
        } catch {
          await options.recoverySync.delete(stageSlot).catch(() => {});
          await options.recoverySync.delete(recoverySyncSlotFor(accountId)).catch(() => {});
          throw new ProtocolError("storage_error", "无法保存本机加密凭据，已取消账号创建以保护账号可恢复性");
        }
        stage = nextStage;
      } finally {
        first.device.sign.seed.fill(0);
        first.device.box.secretKey.fill(0);
      }
    } else {
      // Ensure recovery-sync slot is still present for a resumed stage.
      let existingRecovery: string | null = null;
      try {
        existingRecovery = await options.recoverySync.get(recoverySyncSlotFor(stage.accountId));
      } catch {
        throw new ProtocolError("storage_error", "无法验证本机恢复同步凭据，请重试");
      }
      if (!existingRecovery) {
        throw new ProtocolError("storage_error", "本机恢复同步凭据缺失，无法安全继续未完成的初始化");
      }
    }

    const genesisEntry = parseDeviceEntry(JSON.parse(stage.genesis));
    if (genesisEntry.account !== stage.accountId) {
      throw new ProtocolError("enrollment_failed", "暂存创世条目与账号不匹配");
    }
    const stagedList = DeviceList.verify([genesisEntry, stage.commit], { account: stage.accountId });
    const device = importDevice(stage.device);
    let keepDevice = false;

    const saveStageStep = async (step: FirstDeviceStageStep) => {
      stage!.step = step;
      await options.recoverySync.set(stageSlot, JSON.stringify(stage!));
    };

    try {
      const member = stagedList.requireActive(device.device, "client");
      if (
        device.role !== "client" ||
        b64u(member.box) !== b64u(device.box.publicKey) ||
        stage.commit.author !== device.device ||
        stage.commit.key !== "k1"
      ) {
        throw new ProtocolError("enrollment_failed", "暂存设备密钥校验失败");
      }
      const parsedGrants = stage.grants.map(parseGrant);
      const localGrant = parsedGrants.find(g => g.to === device.device);
      const escrowGrant = parsedGrants.find(g => g.to === stage!.accountId);
      if (
        !localGrant ||
        !escrowGrant ||
        parsedGrants.some(
          g =>
            g.account !== stage!.accountId ||
            g.scope !== stage!.accountId ||
            g.key !== "k1" ||
            g.author !== device.device ||
            g.commit !== stage!.commit.commit,
        )
      ) {
        throw new ProtocolError("enrollment_failed", "暂存密钥授权校验失败");
      }
      openGrant(localGrant, { list: stagedList, reader: device }).secret.fill(0);

      // 2. Bind genesis on the account service if not already confirmed bound.
      if (stage.step === "staged" && options.expectedAccountId !== stage.accountId) {
        await this.jsonRequest("/v0/accounts", {
          method: "POST",
          body: stage.genesis,
          signal,
        });
        await saveStageStep("bound");
      } else if (stage.step === "staged" && options.expectedAccountId === stage.accountId) {
        await saveStageStep("bound");
      }

      const genesisCheckpoint: Checkpoint = {
        account: genesisEntry.account,
        seq: genesisEntry.seq,
        hash: b64u(entryHash(genesisEntry)),
      };

      // 3. Connect authenticated device WS, reconcile committed k1 + grants + key_active, and verify readback.
      const socket = await this.openProvisioningSocket(stage.accountId, device, signal);
      let committedList: DeviceList;
      try {
        const remote = await socket.devices();
        const list = DeviceList.verify(remote.entries, { account: stage.accountId, trusted: genesisCheckpoint });
        if (list.checkRemoteHead(remote.head)) {
          throw new ProtocolError("enrollment_failed", "中继设备列表状态校验失败");
        }
        list.requireActive(device.device, "client");
        let committed = list.entries.find((e): e is KeyEntry => e.op === "key" && e.key === "k1");
        if (committed && (committed.commit !== stage.commit.commit || list.currentAccountKey !== "k1")) {
          throw new ProtocolError("enrollment_failed", "账号密钥承诺冲突");
        }
        if (!committed) {
          committed = list.entries.length === 1
            ? stage.commit
            : keyEntry(list, deviceSigner(device), "k1", stage.commit.commit, stage.commit.at);
          await socket.append(committed);
          list.append(committed);
        }
        if (stage.step === "bound") {
          await saveStageStep("key_committed");
        }
        if (list.activeAccountKey === undefined) {
          if (stage.step === "key_committed") {
            await socket.grant(localGrant);
            await socket.grant(escrowGrant);
          }
          const additional = list.active().filter(peer => peer.device !== device.device);
          if (additional.length > 0) {
            const opened = openGrant(localGrant, { list: stagedList, reader: device });
            try {
              for (const peer of additional) {
                await socket.grant(buildGrant(opened, { id: peer.device, box: peer.box }, device, list));
              }
            } finally {
              opened.secret.fill(0);
            }
          }
          if (stage.step === "key_committed") {
            await saveStageStep("granted");
          }
          const active = keyActiveEntry(list, deviceSigner(device), "k1", now());
          list.append(active);
          await socket.append(active);
        }
        if (list.activeAccountKey !== "k1" || list.accountKeyPublicationSuspended) {
          throw new ProtocolError("enrollment_failed", "账号密钥未成功激活");
        }

        // Verify recipient grant durability on the relay before clearing staged state.
        const readBackGrants = await socket.grants();
        let hasReadableK1 = false;
        for (const rawGrant of readBackGrants) {
          try {
            const opened = openGrant(rawGrant, { list, reader: device });
            const matches = opened.scope === stage.accountId && opened.key === "k1";
            opened.secret.fill(0);
            if (matches) {
              hasReadableK1 = true;
              break;
            }
          } catch {
            // Skip unrelated grants.
          }
        }
        if (!hasReadableK1) {
          throw new ProtocolError("missing_key", "未能读回已发布的账号密钥授权，已保留暂存状态以便重试");
        }
        committedList = list;
      } finally {
        socket.close();
      }

      // 4. Persist active device keys (if caller provided hook) BEFORE clearing stage.
      if (options.onDeviceReady) {
        await options.onDeviceReady(device, stage.accountId);
      }
      // Track this browser's own active client device ID so future same-browser re-logins
      // cleanly retire the prior self-enrollment via protocol revocation without ghost devices.
      await setTrackedSelfDevices(options.recoverySync, this.socketUrl, stage.accountId, [device.device]).catch(() => {});
      // 5. All remote & local invariants verified -> clear staged journal cleanly.
      await options.recoverySync.delete(stageSlot);
      keepDevice = true;
      return { accountId: stage.accountId, device, list: committedList };
    } finally {
      if (!keepDevice) {
        device.sign.seed.fill(0);
        device.box.secretKey.fill(0);
      }
    }
  }

  /** Inspects whether a resumable first-device stage exists for `(this.socketUrl, loginIdentity)`. */
  async hasStagedFirstDevice(recoverySync: RecoverySyncKeyStore, loginIdentity: string, accountId?: string | null): Promise<boolean> {
    const normalized = loginIdentity.trim().toLowerCase();
    if (!normalized) return false;
    const raw = await recoverySync.get(firstDeviceStageSlotFor(this.socketUrl, normalized));
    if (!raw) return false;
    const parsed = parseFirstDeviceStage(raw, this.socketUrl, normalized);
    if (!parsed) return false;
    if (accountId && parsed.accountId !== accountId) return false;
    return true;
  }

  /**
   * Fetches a client-encrypted recovery vault envelope (`GET /v0/accounts/vault/:slot`) using
   * the active Better Auth HTTP session. The server never sees the plaintext recovery code.
   */
  async getRecoveryVault(accountId: string, slot: "passphrase", signal?: AbortSignal): Promise<RecoveryVaultEnvelope> {
    const body = await this.jsonRequest<{ envelope?: unknown } | null>(
      `/v0/accounts/vault/${encodeURIComponent(slot)}`,
      { method: "GET", ...(signal ? { signal } : {}) },
    );
    if (!body?.envelope) {
      throw new ProtocolError("not_found", "未找到恢复保险库");
    }
    const envelope = parseRecoveryVaultEnvelope(body.envelope);
    if (envelope.account !== accountId || envelope.slot !== slot) {
      throw new ProtocolError("wrong_account", "恢复保险库与当前账号不匹配");
    }
    return envelope;
  }

  /**
   * Joins a fresh client device to an existing Bosun account using a verified recovery code
   * (either from client-side `WebRecoverySyncStore` for automatic re-login after sign-out, or
   * unlocked from a passphrase vault / manual legacy recovery). Exact protocol equivalent of
   * `apps/client/src/enrollment/joined-device.ts` (`recoverJoinedDevice`).
   */
  async recoverDeviceWithRecoveryCode(input: {
    accountId: string;
    recoveryCode: string;
    device?: DeviceIdentity;
    recoverySync?: RecoverySyncKeyStore;
    /** Optional prior self-enrollment device IDs owned by THIS browser to retire after the new device is active. */
    retireSelfDevices?: readonly string[];
    signal?: AbortSignal;
  }): Promise<DirectEnrollmentResult> {
    const signal = input.signal ?? AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    let root: AccountKeys;
    try {
      root = restoreAccount(input.recoveryCode, input.accountId);
    } catch (err) {
      if (err instanceof ProtocolError && (err.code === "recovery_upgrade_required" || err.code === "wrong_account")) {
        throw err;
      }
      throw new ProtocolError("invalid_recovery", "恢复密钥无效，无法恢复当前账号");
    }
    const device = input.device ?? createDevice("client");
    let keepDevice = false;
    try {
      if (root.account !== input.accountId) {
        throw new ProtocolError("wrong_account", "恢复密钥不属于当前账号");
      }
      let checkpoint: Checkpoint | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        const recoverySocket = await this.openProvisioningSocket(input.accountId, root, signal);
        const escrow: CommittedKey[] = [];
        let history: RecoveryHistory | undefined;
        try {
          const remote = await recoverySocket.devices();
          const list = DeviceList.verify(remote.entries, { account: input.accountId, trusted: checkpoint ?? null });
          if (!list.head || list.checkRemoteHead(remote.head)) {
            throw new ProtocolError("enrollment_failed", "设备列表头校验失败");
          }
          verifyRecoveryKeys(list, root, recoverySocket.recoveryGeneration ?? 0);
          if (root.recoveryVersion === 1) {
            history = new RecoveryHistory(list, root, recoverySocket.recoveryGeneration);
          }
          const needsInitialKey = list.activeAccountKey === undefined;
          const rawGrants = await recoverySocket.grants();
          const openedMap = new Map<string, CommittedKey>();
          for (const rawGrant of rawGrants) {
            let opened: CommittedKey;
            try {
              opened = openGrant(rawGrant, { list, reader: root, ...(history ? { recoveryHistory: history } : {}) });
            } catch (err) {
              if (!(err instanceof ProtocolError) || list.frozen || err.code === "list_behind" || err.code === "recovery_integrity") {
                throw err;
              }
              continue;
            }
            const id = `${opened.scope}:${opened.key}`;
            const prior = openedMap.get(id);
            if (prior) {
              opened.secret.fill(0);
              if (prior.commit !== opened.commit || prior.fromEpoch !== opened.fromEpoch) {
                throw new ProtocolError("key_conflict", "恢复密钥授权冲突");
              }
            } else {
              openedMap.set(id, opened);
            }
          }
          escrow.push(...openedMap.values());
          if (!needsInitialKey || list.entries.some(e => e.op === "key")) {
            const active = list.activeAccountKey;
            if (!active || !escrow.some(m => m.scope === list.account && m.key === active)) {
              throw new ProtocolError("missing_key", "未找到可用的账号密钥授权");
            }
          }

          if (!list.get(device.device)) {
            const entry = addEntry(list, accountSigner(root), joinRequest(device, input.accountId), Date.now());
            signal.throwIfAborted();
            try {
              await recoverySocket.append(entry);
            } catch (err) {
              if (err instanceof ProtocolError && err.code === "seq_conflict") {
                checkpoint = list.checkpoint();
                continue;
              }
              throw err;
            }
            list.append(entry);
          }
          const member = list.requireActive(device.device, "client");
          if (b64u(member.sign) !== b64u(device.sign.publicKey) || b64u(member.box) !== b64u(device.box.publicKey)) {
            throw new ProtocolError("wrong_device_key", "已登记设备密钥与本机不一致");
          }

          const enrolledSocket = await this.openProvisioningSocket(input.accountId, device, signal);
          try {
            const currRemote = await enrolledSocket.devices();
            const current = DeviceList.verify(currRemote.entries, { account: input.accountId, trusted: list.checkpoint() });
            if (!current.head || current.checkRemoteHead(currRemote.head)) {
              throw new ProtocolError("enrollment_failed", "新设备列表校验失败");
            }
            current.requireActive(device.device, "client");
            if (current.activeAccountKey === undefined) {
              const committedK1 = current.entries.find(e => e.op === "key" && e.key === "k1");
              const existingK1 = escrow.find(m => m.scope === current.account && m.key === "k1");
              if (committedK1 && existingK1) {
                for (const peer of current.active()) {
                  await enrolledSocket.grant(buildGrant(existingK1, { id: peer.device, box: peer.box }, device, current));
                }
                const active = keyActiveEntry(current, deviceSigner(device), "k1", Date.now());
                await enrolledSocket.append(active);
                current.append(active);
              } else if (!current.entries.some(e => e.op === "key")) {
                const initial = accountKey({ list: current, author: device, at: Date.now() });
                try {
                  await enrolledSocket.append(initial.entry);
                  current.append(initial.entry);
                  for (const g of initial.grants) {
                    await enrolledSocket.grant(g);
                  }
                  const active = keyActiveEntry(current, deviceSigner(device), initial.material.key, Date.now());
                  await enrolledSocket.append(active);
                  current.append(active);
                } finally {
                  initial.material.secret.fill(0);
                }
              } else {
                throw new ProtocolError("missing_key", "账号密钥尚未就绪");
              }
            } else {
              for (const material of escrow) {
                await enrolledSocket.grant(buildGrant(material, { id: device.device, box: device.box.publicKey }, device, current));
              }
            }
            // Verify durable recipient grants by reading them back on the new device.
            const verifyGrants = await enrolledSocket.grants();
            let hasActiveAccountKey = false;
            for (const g of verifyGrants) {
              try {
                const opened = openGrant(g, { list: current, reader: device });
                const matches = opened.scope === current.account && opened.key === current.activeAccountKey;
                opened.secret.fill(0);
                if (matches) hasActiveAccountKey = true;
              } catch {
                // Skip grants sealed by other/unverifiable sealers.
              }
            }
            if (!hasActiveAccountKey) {
              throw new ProtocolError("missing_key", "设备未能读回已验证的账号密钥授权");
            }

            // Collect prior self-enrollments owned strictly by THIS browser for this (relay, account).
            const trackedPrior = input.recoverySync
              ? await loadTrackedSelfDevices(input.recoverySync, this.socketUrl, input.accountId)
              : [];
            const staleCandidates = [
              ...new Set([
                ...(input.retireSelfDevices ?? []),
                ...trackedPrior,
              ]),
            ].filter(id => isDeviceId(id) && id !== device.device);

            // Persist both prior IDs and the new active device BEFORE retiring stale self-enrollments
            // so an interruption mid-cleanup can still complete cleanly on a subsequent login.
            if (input.recoverySync) {
              await setTrackedSelfDevices(input.recoverySync, this.socketUrl, input.accountId, [
                ...staleCandidates,
                device.device,
              ]).catch(() => {});
            }

            // Retire stale self-enrollments of THIS browser via signed protocol `revoke` + account key
            // rotation (`key` -> recipient+escrow grants -> `key_active`). Never touches unrelated
            // devices or machines, and strictly refuses to revoke if no other active client remains.
            let finalList = current;
            if (staleCandidates.length > 0 || finalList.accountKeyPublicationSuspended) {
              finalList = await this.retireStaleSelfDevicesAndRotate({
                socket: enrolledSocket,
                accountId: input.accountId,
                device,
                initialList: finalList,
                staleCandidates,
                signal,
              });
            }

            keepDevice = true;
            if (input.recoverySync) {
              try {
                await input.recoverySync.set(recoverySyncSlotFor(input.accountId), input.recoveryCode.trim());
              } catch {
                // Best-effort client-side recovery sync update.
              }
              const stillActiveStale = staleCandidates.filter(id => finalList.isActive(id));
              await setTrackedSelfDevices(input.recoverySync, this.socketUrl, input.accountId, [
                ...stillActiveStale,
                device.device,
              ]).catch(() => {});
            }
            return { accountId: input.accountId, device, list: finalList };
          } finally {
            enrolledSocket.close();
          }
        } finally {
          history?.close();
          for (const m of escrow) m.secret.fill(0);
          recoverySocket.close();
        }
      }
      throw new ProtocolError("enrollment_failed", "加入已有账号失败，请重试");
    } finally {
      root.root.seed.fill(0);
      root.rbox.secretKey.fill(0);
      if (!keepDevice) {
        device.sign.seed.fill(0);
        device.box.secretKey.fill(0);
      }
    }
  }

  /**
   * Takes a device out of the account that the person chose, and rotates the account key (§11.9), so that
   * the device can read nothing that is written from now on.
   */
  async removeDevice(input: {
    accountId: string;
    device: DeviceIdentity;
    trusted: Checkpoint | null;
    remove: string;
    signal: AbortSignal;
  }): Promise<DeviceList> {
    const { accountId, device, signal } = input;
    const socket = await this.openProvisioningSocket(accountId, device, signal);
    try {
      const remote = await socket.devices();
      const list = DeviceList.verify(remote.entries, { account: accountId, trusted: input.trusted });
      if (!list.head || list.checkRemoteHead(remote.head)) {
        throw new ProtocolError("list_behind", "设备列表还没有同步好，请重试。");
      }
      return await this.retireStaleSelfDevicesAndRotate({
        socket, accountId, device, initialList: list, staleCandidates: [input.remove], chosen: true, signal,
      });
    } finally {
      socket.close();
    }
  }

  /**
   * Retires stale self-enrollment client devices owned strictly by this browser via signed protocol
   * `revoke` entries, then completes standard account key rotation (`k{N+1}` commitment, recipient +
   * machine + recovery escrow grants, and `key_active`) so account key publication stays open.
   *
   * Safety invariants:
   * - Runs ONLY AFTER the replacement `device` is verified active with readable grants.
   * - Strictly targets ONLY `staleCandidates` (never unrelated clients or machines).
   * - Never revokes `device.device` and never revokes the sole remaining active client.
   */
  private async retireStaleSelfDevicesAndRotate(input: {
    socket: Awaited<ReturnType<WebAccountClient["openProvisioningSocket"]>>;
    accountId: string;
    device: DeviceIdentity;
    initialList: DeviceList;
    staleCandidates: readonly string[];
    /** The person chose the devices, so a machine may be among them. */
    chosen?: boolean;
    signal: AbortSignal;
  }): Promise<DeviceList> {
    const { socket, accountId, device, staleCandidates, chosen = false, signal } = input;
    let list = input.initialList;
    const signer = deviceSigner(device);

    for (let attempt = 0; attempt < 6; attempt++) {
      signal.throwIfAborted();
      try {
        if (attempt > 0) {
          const remote = await socket.devices();
          list = DeviceList.verify(remote.entries, { account: accountId, trusted: list.checkpoint() });
          if (!list.head || list.checkRemoteHead(remote.head)) {
            throw new ProtocolError("list_behind", "设备列表同步落后");
          }
        }
        list.requireActive(device.device, "client");

        // 1. Revoke each stale self-enrollment client while guaranteeing another active client remains.
        for (const staleId of staleCandidates) {
          if (staleId === device.device) continue;
          const info = list.get(staleId);
          if (!info || (info.role !== "client" && !chosen) || info.revokedSeq !== undefined) continue;
          const otherActiveClients = list.active("client").filter(m => m.device !== staleId);
          if (otherActiveClients.length === 0) continue;
          const rev = revokeEntry(list, signer, staleId, Date.now(), []);
          await socket.append(rev);
          list.append(rev);
        }

        // 2. Complete account key rotation whenever a revocation suspended publication.
        if (list.accountKeyPublicationSuspended) {
          const nextNum = list.currentAccountKey ? keyNumber(list.currentAccountKey) + 1 : 1;
          const nextKey = keyIdOf(nextNum);
          const material = newKey(accountId, { key: nextKey });
          try {
            const committed = committedAccountKey(accountId, material);
            const commitEntry = keyEntry(list, signer, nextKey, committed.commit, Date.now());
            await socket.append(commitEntry);
            list.append(commitEntry);

            const machines = list.active("machine").map(m => m.device);
            for (const recipient of list.recipients({ machines })) {
              await socket.grant(buildGrant(committed, recipient, device, list));
            }

            const activeEntry = keyActiveEntry(list, signer, nextKey, Date.now());
            await socket.append(activeEntry);
            list.append(activeEntry);
          } finally {
            material.secret.fill(0);
          }

          // Verify the newly rotated key is active and readable back from the relay.
          if (list.accountKeyPublicationSuspended || list.activeAccountKey !== nextKey) {
            throw new ProtocolError("enrollment_failed", "密钥轮换未成功激活");
          }
          const verifyGrants = await socket.grants();
          let readableNewKey = false;
          for (const g of verifyGrants) {
            try {
              const opened = openGrant(g, { list, reader: device });
              const matches = opened.scope === accountId && opened.key === nextKey;
              opened.secret.fill(0);
              if (matches) {
                readableNewKey = true;
                break;
              }
            } catch {
              // Skip unrelated grants.
            }
          }
          if (!readableNewKey) {
            throw new ProtocolError("missing_key", "未能读回轮换后的账号密钥授权");
          }
        }

        return list;
      } catch (err) {
        const retryable =
          err instanceof ProtocolError &&
          (err.code === "seq_conflict" ||
            err.code === "prev_mismatch" ||
            err.code === "superseded" ||
            err.code === "list_behind");
        if (!retryable || attempt === 5) {
          throw err;
        }
      }
    }
    return list;
  }

  /**
   * Unlocks the zero-knowledge Argon2id passphrase recovery vault client-side and joins this
   * browser as an enrolled client device on the same account.
   */
  async recoverDeviceWithPassphrase(input: {
    accountId: string;
    passphrase: string;
    recoverySync?: RecoverySyncKeyStore;
    signal?: AbortSignal;
  }): Promise<DirectEnrollmentResult> {
    const signal = input.signal ?? AbortSignal.timeout(30_000);
    const envelope = await this.getRecoveryVault(input.accountId, "passphrase", signal);
    let recoveryCode: string;
    try {
      recoveryCode = await openPassphraseRecoveryVault(envelope, input.passphrase);
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "wrong_passphrase") {
        throw new ProtocolError("wrong_passphrase", "恢复口令不正确，请重新输入");
      }
      throw new ProtocolError("invalid_recovery", "无法解锁恢复保险库");
    }
    return this.recoverDeviceWithRecoveryCode({
      accountId: input.accountId,
      recoveryCode,
      ...(input.recoverySync ? { recoverySync: input.recoverySync } : {}),
      signal,
    });
  }

  /** Prepares a new first-device E2EE account + recovery code entirely in browser memory. */
  prepareFirstDeviceEnrollment(now = Date.now()): FirstDevicePrepared {
    const prepared = prepareFirstDevice(now);
    return {
      accountId: prepared.keys.account,
      recoveryCode: prepared.recoveryCode,
      confirmationGroup: prepared.confirmationGroup,
      device: prepared.device,
      keys: prepared.keys,
      genesis: prepared.genesis,
      confirmGroup: prepared.confirmGroup,
    };
  }

  /** Binds the prepared genesis entry on the account service after user confirms their recovery code. */
  async bindFirstDevice(prepared: FirstDevicePrepared, signal?: AbortSignal): Promise<DeviceList> {
    await this.jsonRequest("/v0/accounts", {
      method: "POST",
      body: JSON.stringify(prepared.genesis),
      ...(signal ? { signal } : {}),
    });
    return DeviceList.verify([prepared.genesis], { account: prepared.accountId });
  }

  /** Verifies a user-supplied recovery code against a known account ID and verified device list. */
  verifyRecoveryCodeForAccount(recoveryCode: string, accountId: string, list: DeviceList): boolean {
    let restored: ReturnType<typeof restoreAccount>;
    try {
      restored = restoreAccount(recoveryCode, accountId);
    } catch {
      return false;
    }
    try {
      verifyRecoveryKeys(list, restored);
      return true;
    } catch {
      return false;
    } finally {
      restored.root.seed.fill(0);
      restored.rbox.secretKey.fill(0);
    }
  }

  /** Whether the account lists this device, never did, or removed it. Throws when the relay cannot tell. */
  async accountDeviceState(accountId: string, device: DeviceIdentity, signal: AbortSignal): Promise<"active" | "unknown" | "removed"> {
    try {
      (await this.openProvisioningSocket(accountId, device, signal)).close();
      return "active";
    } catch (err) {
      if (err instanceof ProtocolError && err.code === "revoked_device") return "removed";
      if (err instanceof ProtocolError && err.code === "unauthorized") return "unknown";
      throw err;
    }
  }

  /**
   * Joins an account that has devices already (§11.8.1). The account service announces this sign-in to
   * the account's devices, and one that is online hands over the keys. Resolves once one of them answers.
   */
  async startSecondaryPairing(input: {
    accountId: string;
    device?: DeviceIdentity;
    deviceName?: string;
    platform?: string;
    recoverySync?: RecoverySyncKeyStore;
    signal?: AbortSignal;
  }): Promise<SecondaryPairingHandle> {
    const device = input.device ?? createDevice("client");
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const controller = new AbortController();
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal, AbortSignal.timeout(PAIR_TTL_MS)])
      : AbortSignal.any([controller.signal, AbortSignal.timeout(PAIR_TTL_MS)]);

    const rendezvous = new WebSocketRendezvous(this.socketUrl, this.openSocket);
    const link = await rendezvous.open(b64u(rv), signal, { proto: 1 });
    const expiresAt = Math.min(link.expiresAt, Date.now() + PAIR_TTL_MS);

    try {
      await this.jsonRequest<void>("/v0/join-announcements", {
        method: "POST",
        body: JSON.stringify({
          v: 0,
          t: "join_announce",
          rv: b64u(rv),
          device: device.device,
          role: "client",
          expiresAt,
        }),
        signal,
      });
    } catch (err) {
      link.close();
      throw err;
    }

    let answered!: (code: string) => void;
    const answer = new Promise<string>(resolve => {
      answered = resolve;
    });

    const profile = browserDeviceProfile();
    const claimed = new Set<string>();
    const done: Promise<PairResult> = runPairJoiner({
      mode: {
        kind: "sas",
        rv,
        relay: this.socketUrl,
        account: input.accountId,
        joiner: device.device,
        expiresAt,
      },
      link,
      signal,
      device,
      name: input.deviceName ?? profile.name,
      platform: input.platform ?? profile.platform,
      claimInvitation: id => {
        if (claimed.has(id)) return false;
        claimed.add(id);
        return true;
      },
      onSas: code => answered(code),
      // A device from before the one-step exchange waits for this side to agree.
      compareSas: code => {
        answered(code);
        return true;
      },
      fetchList: async (expectedAccount, abortSignal, endpoint) => {
        const sock = await this.openDeviceProvisioningSocket(expectedAccount, device, abortSignal, endpoint);
        try {
          const { entries } = await sock.devices();
          return entries;
        } finally {
          sock.close();
        }
      },
      persist: async result => {
        // Verify the newly enrolled device can actually read back the active account key grant.
        const sock = await this.openDeviceProvisioningSocket(result.account, device, signal, result.relay);
        try {
          const activeKey = result.list.activeAccountKey ?? result.list.currentAccountKey;
          if (!activeKey) {
            throw new ProtocolError("missing_key", "账号尚未发布有效密钥，无法完成加入");
          }
          const grants = await sock.grants();
          let readable = false;
          for (const g of grants) {
            try {
              const opened = openGrant(g, { list: result.list, reader: device });
              const matches = opened.scope === result.account && opened.key === activeKey;
              opened.secret.fill(0);
              if (matches) {
                readable = true;
                break;
              }
            } catch {
              // Skip unrelated grants.
            }
          }
          if (!readable) {
            throw new ProtocolError("missing_key", "新设备尚未收到有效的账号密钥授权");
          }
        } finally {
          sock.close();
        }
        if (input.recoverySync) {
          await recordTrackedSelfDevice(input.recoverySync, this.socketUrl, result.account, device.device).catch(
            () => {},
          );
        }
      },
    }).finally(() => {
      link.close();
    });
    done.catch(() => {});

    const code = await Promise.race([
      answer,
      done.then((): never => {
        throw new ProtocolError("pairing_failed", "配对流程提前结束");
      }),
    ]);

    return {
      expiresAt,
      device,
      code,
      waitForCompletion: () => done,
      cancel() {
        controller.abort();
        link.close();
      },
    };
  }

  /** Opens a short-lived authenticated device provisioning socket (`devs`, `grants`, `append`, `grant`). */
  openDeviceProvisioningSocket(
    accountId: string,
    device: DeviceIdentity,
    signal: AbortSignal,
    endpointOverride?: string,
  ) {
    return this.openProvisioningSocket(accountId, device, signal, endpointOverride);
  }

  private async openProvisioningSocket(
    accountId: string,
    identity: DeviceIdentity | AccountKeys,
    signal: AbortSignal,
    endpointOverride?: string,
  ): Promise<{
    readonly recoveryGeneration?: number;
    devices(): Promise<{ entries: unknown[]; head: { seq: number; hash: string } | null }>;
    grants(): Promise<unknown[]>;
    append(entry: DeviceEntry): Promise<void>;
    grant(envelope: GrantEnvelope): Promise<void>;
    /** Sends all of them before it waits for the answers. */
    grantAll(envelopes: readonly GrantEnvelope[]): Promise<void>;
    close(): void;
  }> {
    const isRecovery = "root" in identity;
    const replacement = isRecovery && identity.recoveryVersion === 1;
    const mode = isRecovery ? "recovery" : "device";
    const member = isRecovery ? identity.account : identity.device;
    const targetSocketUrl = endpointOverride ?? this.socketUrl;
    const seed = isRecovery ? identity.root.seed : identity.sign.seed;
    const wsUrl = new URL(targetSocketUrl);
    signal.throwIfAborted();

    const ws = this.openSocket(targetSocketUrl);
    let closed = false;
    let ended: unknown;
    let opened: (() => void) | undefined;
    let receive: ((msg: Record<string, unknown>) => void) | undefined;
    let fail: ((err?: unknown) => void) | undefined;
    let recoveryGeneration: number | undefined;

    const close = (reason?: unknown) => {
      if (closed) return;
      closed = true;
      ended = reason;
      signal.removeEventListener("abort", onAbort);
      fail?.(reason);
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    };
    const onAbort = () => close(signal.reason ?? new ProtocolError("cancelled", "操作已取消"));
    signal.addEventListener("abort", onAbort, { once: true });

    ws.onopen = () => {
      try {
        opened?.();
      } catch (err) {
        close(err);
      }
    };
    ws.onclose = event => {
      const code = event?.code ?? 1006;
      const reason = event?.reason ?? "";
      if (code === 4401) {
        close(new ProtocolError("unauthorized", "中继身份认证被拒绝"));
      } else if (code === 4403) {
        close(new ProtocolError(reason === "revoked" ? "revoked_device" : "unauthorized", "此设备无权访问账号"));
      } else {
        close(new ProtocolError("network", "中继连接已断开"));
      }
    };
    ws.onerror = () => {
      setTimeout(() => close(new ProtocolError("network", "无法连接中继服务")), 150);
    };
    ws.onmessage = event => {
      if (!receive) return;
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        receive(msg);
      } catch (err) {
        close(err);
      }
    };

    const exchange = <T>(
      run: () => void,
      match: (msg: Record<string, unknown>) => T | undefined,
      waitMs = 15_000,
    ): Promise<T> => {
      signal.throwIfAborted();
      if (closed) return Promise.reject(ended ?? new ProtocolError("network", "连接已关闭"));
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => close(new ProtocolError("network", "中继响应超时")), waitMs);
        const reset = () => {
          clearTimeout(timer);
          receive = undefined;
          fail = undefined;
          opened = undefined;
        };
        fail = err => {
          reset();
          reject(err ?? new ProtocolError("enrollment_failed", "中继操作失败"));
        };
        receive = msg => {
          if (msg.t === "error" || msg.t === "rejected") {
            const code = typeof msg.code === "string" && msg.code ? msg.code : "rejected";
            fail?.(new ProtocolError(code, `中继拒绝了操作 (${code})`));
            return;
          }
          const matched = match(msg);
          if (matched === undefined) return;
          reset();
          resolve(matched);
        };
        try {
          run();
        } catch (err) {
          close(err);
        }
      });
    };

    const send = (payload: object) => ws.send(JSON.stringify(payload));
    try {
      const challenge = await exchange(
        () => {
          const sendHello = () => send({
            v: 0,
            t: "hello",
            mode,
            account: accountId,
            device: member,
            ...(replacement ? { recoveryRotationV1: true } : {}),
          });
          if (ws.readyState === 1) sendHello();
          else opened = sendHello;
        },
        msg => (msg.t === "challenge" ? msg : undefined),
      );
      let authFrame: Record<string, unknown>;
      if (replacement) {
        const generation = challenge.generation;
        const nonce = challenge.nonce;
        const at = challenge.at;
        if (
          typeof generation !== "number" ||
          !Number.isInteger(generation) ||
          generation < 1 ||
          typeof nonce !== "string" ||
          typeof at !== "number"
        ) {
          throw new ProtocolError("recovery_upgrade_required", "需要更新中继版本以使用新恢复码");
        }
        recoveryGeneration = generation;
        const digest = recoveryAuthV1Digest({ relay: wsUrl.origin, account: accountId, nonce, at, generation });
        authFrame = { v: 0, t: "auth", sig: b64u(ed25519Sign(seed, digest)), generation };
      } else {
        authFrame = relayAuthResponse(challenge, targetSocketUrl, accountId, member, seed, mode);
      }
      await exchange(
        () => send(authFrame),
        msg => (msg.t === "welcome" && msg.device === member ? true : undefined),
      );
    } catch (err) {
      close(err);
      throw err;
    }

    return {
      ...(recoveryGeneration !== undefined ? { recoveryGeneration } : {}),
      close: () => close(),
      async devices() {
        let after = 0;
        const entries: unknown[] = [];
        for (let page = 0; page < 1000; page++) {
          const end = await exchange(
            () => send({ v: 0, t: "devs", account: accountId, after }),
            msg => {
              if (msg.t === "dev") {
                entries.push(msg);
                return undefined;
              }
              if (msg.t === "devs_end" && msg.account === accountId) {
                const rawHead = msg.head as { seq?: unknown; hash?: unknown } | null | undefined;
                const head = rawHead && typeof rawHead.seq === "number" && typeof rawHead.hash === "string"
                  ? { seq: rawHead.seq, hash: rawHead.hash }
                  : null;
                return {
                  next: typeof msg.next === "number" ? msg.next : after,
                  more: msg.more === true,
                  head,
                };
              }
              return undefined;
            },
          );
          if (!end.more) return { entries, head: end.head };
          after = end.next;
        }
        throw new ProtocolError("enrollment_failed", "设备列表分页超限");
      },
      async grants() {
        let after = 0;
        const entries: unknown[] = [];
        for (let page = 0; page < 1000; page++) {
          const end = await exchange(
            () => send({ v: 0, t: "grants", to: member, after }),
            msg => {
              if (msg.t === "grant" && msg.to === member && msg.account === accountId) {
                entries.push(msg);
                return undefined;
              }
              if (msg.t === "grants_end" && msg.to === member) {
                return {
                  next: typeof msg.next === "number" ? msg.next : after,
                  more: msg.more === true,
                };
              }
              return undefined;
            },
          );
          if (!end.more) return entries;
          after = end.next;
        }
        throw new ProtocolError("enrollment_failed", "密钥授权分页超限");
      },
      async append(entry) {
        await exchange(
          () => send(entry),
          msg => (msg.t === "dev_appended" && msg.account === accountId && msg.seq === entry.seq ? true : undefined),
        );
      },
      async grantAll(envelopes) {
        const left = new Set(envelopes.map(({ scope, key, to }) => JSON.stringify([scope, key, to])));
        if (left.size === 0) return;
        await exchange(
          () => envelopes.forEach(send),
          msg => (msg.t === "granted" && left.delete(JSON.stringify([msg.scope, msg.key, msg.to])) && left.size === 0 ? true : undefined),
        );
      },
      async grant(envelope) {
        await exchange(
          () => send(envelope),
          msg => (
            msg.t === "granted" &&
            msg.scope === envelope.scope &&
            msg.key === envelope.key &&
            msg.to === envelope.to
              ? true
              : undefined
          ),
        );
      },
    };
  }

  private fetchDeviceEntriesOverRelay(
    endpoint: string,
    accountId: string,
    device: DeviceIdentity,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const ws = this.openSocket(endpoint);
      const entries: unknown[] = [];
      const onAbort = () => {
        ws.close();
        reject(new ProtocolError("cancelled", "配对已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      ws.onopen = () => {
        ws.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: accountId, device: device.device }));
      };
      ws.onmessage = event => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.t === "challenge") {
            const auth = relayAuthResponse(msg, endpoint, accountId, device.device, device.sign.seed);
            ws.send(JSON.stringify(auth));
          } else if (msg.t === "welcome") {
            ws.send(JSON.stringify({ v: 0, t: "devs", account: accountId, after: 0 }));
          } else if (msg.t === "dev") {
            entries.push(msg);
          } else if (msg.t === "devs_end") {
            signal.removeEventListener("abort", onAbort);
            ws.close();
            resolve(entries);
          }
        } catch (err) {
          signal.removeEventListener("abort", onAbort);
          ws.close();
          reject(err);
        }
      };
      ws.onerror = () => {
        signal.removeEventListener("abort", onAbort);
        reject(new ProtocolError("network", "无法连接中继获取设备列表"));
      };
    });
  }

  /** Signs out the Better Auth HTTP session on the account service (best-effort). */
  async signOut(signal?: AbortSignal): Promise<void> {
    await this.fetchImpl(`${this.httpOrigin}/api/auth/sign-out`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      ...(signal ? { signal } : {}),
    });
  }

  /** Fetches the server's VAPID public key (`GET /v1/push/vapid-public-key`). */
  async fetchVapidPublicKey(signal?: AbortSignal): Promise<string> {
    const data = await this.jsonRequest<{ publicKey?: string; vapidPublicKey?: string }>(
      "/v1/push/vapid-public-key",
      {
        method: "GET",
        ...(signal ? { signal } : {}),
      },
    );
    const key = data.publicKey ?? data.vapidPublicKey;
    if (typeof key !== "string" || !key) {
      throw new ProtocolError("push_unavailable", "服务端未返回 VAPID 公钥");
    }
    return key;
  }
}
