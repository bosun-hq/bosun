import {
  createDevice,
  DeviceList,
  isAccountId,
  PAIR_TTL_MS,
  prepareFirstDevice,
  restoreAccount,
  runPairJoiner,
  verifyRecoveryKeys,
  WebSocketRendezvous,
  type AccountKeys,
  type DeviceIdentity,
  type PairResult,
} from "@bosun/identity";
import { b64u, isRelayLoopback, ProtocolError, relayAuthResponse } from "@bosun/protocol";
import type { WebPushRegistrationPayload } from "./types.ts";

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
  webPushPublicKey?: string;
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
  sas: string;
  expiresAt: number;
  device: DeviceIdentity;
  confirm(matches: boolean): Promise<PairResult | undefined>;
  cancel(): void;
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

export interface WebAccountClientOptions {
  relayUrl: string;
  allowInsecureLoopback?: boolean;
  fetchImpl?: FetchLike;
  openSocket?: (url: string) => WebSocket;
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
      try {
        const err = await response.json() as { message?: string; error?: string; code?: string };
        if (typeof err.message === "string" && err.message) message = err.message;
        else if (typeof err.error === "string" && err.error) message = err.error;
        else if (typeof err.code === "string" && err.code) message = err.code;
      } catch {
        // Ignore non-JSON error responses.
      }
      throw new ProtocolError("http_error", message);
    }
    return response.json() as Promise<T>;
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

  oauthStartUrl(provider: "github" | "google", state: string): string {
    return `${this.httpOrigin}/v0/auth/oauth/start?provider=${encodeURIComponent(provider)}&state=${encodeURIComponent(state)}`;
  }

  passkeySignInUrl(): string {
    return `${this.httpOrigin}/api/auth/passkey/generate-authenticate-options`;
  }

  async sendEmailOtp(email: string, signal?: AbortSignal): Promise<void> {
    await this.jsonRequest("/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      body: JSON.stringify({ email: email.trim(), type: "sign-in" }),
      ...(signal ? { signal } : {}),
    });
  }

  async verifyEmailOtp(email: string, otp: string, signal?: AbortSignal): Promise<AccountLookupResult> {
    await this.jsonRequest("/api/auth/sign-in/email-otp", {
      method: "POST",
      body: JSON.stringify({ email: email.trim(), otp: otp.trim() }),
      ...(signal ? { signal } : {}),
    });
    return this.lookupAccount(signal);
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
    return {
      accountId,
      ...(email ? { email } : {}),
      ...(webPushPublicKey ? { webPushPublicKey } : {}),
      sponsorOnline: data?.sponsorOnline === true,
      sponsorReachable: typeof data?.sponsorReachable === "boolean" ? data.sponsorReachable : data?.sponsorOnline === true,
      pairV1: data?.pairV1 === true,
    };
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

  /**
   * Starts secondary-device CPace/SAS pairing to join an existing Bosun account.
   * Announces the joiner on the account service, negotiates the 6-digit SAS over
   * `WebSocketRendezvous`, and resolves once the desktop sponsor approves.
   */
  async startSecondaryPairing(input: {
    accountId: string;
    device?: DeviceIdentity;
    deviceName?: string;
    platform?: string;
    signal?: AbortSignal;
  }): Promise<SecondaryPairingHandle> {
    const device = input.device ?? createDevice("client");
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const controller = new AbortController();
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal, AbortSignal.timeout(PAIR_TTL_MS)])
      : AbortSignal.any([controller.signal, AbortSignal.timeout(PAIR_TTL_MS)]);

    const rendezvous = new WebSocketRendezvous(this.socketUrl);
    const link = await rendezvous.open(b64u(rv), signal);
    const expiresAt = Math.min(link.expiresAt, Date.now() + PAIR_TTL_MS);

    await this.jsonRequest("/v0/pair/announce", {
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

    let resolveSas!: (digits: string) => void;
    const sasPromise = new Promise<string>(resolve => {
      resolveSas = resolve;
    });
    let resolveCompare!: (ok: boolean) => void;
    const comparePromise = new Promise<boolean>(resolve => {
      resolveCompare = resolve;
    });

    const claimed = new Set<string>();
    const done = runPairJoiner({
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
      name: input.deviceName ?? "Bosun Web",
      platform: input.platform ?? "web",
      claimInvitation: id => {
        if (claimed.has(id)) return false;
        claimed.add(id);
        return true;
      },
      compareSas: digits => {
        resolveSas(digits);
        return comparePromise;
      },
      fetchList: async (expectedAccount, abortSignal, endpoint) => {
        return this.fetchDeviceEntriesOverRelay(endpoint, expectedAccount, device, abortSignal);
      },
      persist: () => {},
    }).finally(() => {
      link.close();
    });
    done.catch(() => {});

    const sas = await Promise.race([
      sasPromise,
      done.then(() => {
        throw new ProtocolError("pairing_failed", "配对流程提前结束");
      }),
    ]);

    return {
      sas,
      expiresAt,
      device,
      async confirm(matches: boolean): Promise<PairResult | undefined> {
        resolveCompare(matches);
        if (!matches) {
          controller.abort();
          return undefined;
        }
        return done;
      },
      cancel() {
        controller.abort();
        link.close();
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
        ws.send(JSON.stringify({ v: 0, t: "hello", account: accountId, device: device.device }));
      };
      ws.onmessage = event => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.t === "challenge") {
            const auth = relayAuthResponse(msg, endpoint, accountId, device.device, device.sign.seed);
            ws.send(JSON.stringify(auth));
          } else if (msg.t === "welcome") {
            ws.send(JSON.stringify({ v: 0, t: "devs_get", account: accountId, after: 0 }));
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
