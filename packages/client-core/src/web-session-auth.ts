import { isAccountId, isDeviceId } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { IndexedDbLocalStore, type WebLocalStore } from "./indexeddb-local-store.ts";
import { WebLiveSession } from "./live-session.ts";
import { validateRelayUrl, type FetchLike } from "./web-account.ts";
import {
  ENCRYPTION_KEY_SLOT,
  loadDeviceKeys,
  SIGNING_KEY_SLOT,
  type DeviceKeyStore,
} from "./web-device-keys.ts";

export const WEB_AUTH_SESSION_KEY = "web.auth.session.v1";
export const WEB_STORE_OWNER_ACCOUNT_KEY = "web.store.owner_account.v1";
const WEB_LEFT_ACCOUNT_KEY = "web.auth.left_account.v1";
const WEB_LEFT_NOTICE_KEY = "web.auth.left_notice.v1";
export const WEB_SESSION_HINT_KEY = "bosun.web.hasSessionHint.v1";

/**
 * Synchronous non-secret boolean hint indicating whether this browser previously completed a
 * standalone Web sign-in. Used ONLY to choose the layout-matched boot skeleton shape
 * (workspace vs sign-in card) before IndexedDB + relay validation finishes; never grants access.
 */
export function hasPersistedSessionHint(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(WEB_SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function setPersistedSessionHint(active: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (active) window.localStorage.setItem(WEB_SESSION_HINT_KEY, "1");
    else window.localStorage.removeItem(WEB_SESSION_HINT_KEY);
  } catch {
    // Restricted storage environment: ignore hint updates cleanly.
  }
}

export interface PersistedWebSession {
  v: 1;
  accountId: string;
  deviceId: string;
  relayUrl: string;
  email?: string;
  savedAt: number;
}

/** Per-account IndexedDB database name so cached history & outbox are isolated across accounts. */
export function accountLocalStoreName(accountId: string): string {
  return `bosun-web-cache-v1:${accountId}`;
}

export function createAccountLocalStore(accountId: string): WebLocalStore {
  return new IndexedDbLocalStore(accountLocalStoreName(accountId));
}

export function parsePersistedWebSession(
  raw: unknown,
  allowInsecureLoopback = true,
): PersistedWebSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (!isAccountId(obj.accountId) || !isDeviceId(obj.deviceId)) return null;
  if (typeof obj.relayUrl !== "string" || !obj.relayUrl.trim()) return null;
  let validated: { socketUrl: string; httpOrigin: string };
  try {
    validated = validateRelayUrl(obj.relayUrl, allowInsecureLoopback);
  } catch {
    return null;
  }
  const savedAt = typeof obj.savedAt === "number" && Number.isFinite(obj.savedAt) ? obj.savedAt : Date.now();
  const email = typeof obj.email === "string" && obj.email.trim() ? obj.email.trim() : undefined;
  return {
    v: 1,
    accountId: obj.accountId,
    deviceId: obj.deviceId,
    relayUrl: validated.socketUrl,
    ...(email ? { email } : {}),
    savedAt,
  };
}

/**
 * Ensures a `WebLocalStore` only ever holds data belonging to `accountId`.
 * When switching from a different previous account on a shared store instance, clears
 * the previous account's threads/records/outbox before recording the new owner.
 * Never wipes data when re-entering the SAME account.
 */
export async function prepareAccountLocalStore(
  dataStore: WebLocalStore,
  accountId: string,
): Promise<void> {
  if (!isAccountId(accountId)) {
    throw new ProtocolError("invalid_account", "无效的账号标识");
  }
  const owner = await dataStore.getSetting(null, WEB_STORE_OWNER_ACCOUNT_KEY);
  if (typeof owner === "string" && owner.length > 0 && owner !== accountId) {
    await dataStore.clearAll();
  }
  await dataStore.setSetting(null, WEB_STORE_OWNER_ACCOUNT_KEY, accountId);
}

export async function savePersistedWebSession(
  authStore: WebLocalStore,
  session: Omit<PersistedWebSession, "v" | "savedAt"> & { savedAt?: number },
  allowInsecureLoopback = true,
): Promise<PersistedWebSession> {
  const validated = validateRelayUrl(session.relayUrl, allowInsecureLoopback);
  if (!isAccountId(session.accountId) || !isDeviceId(session.deviceId)) {
    throw new ProtocolError("invalid_session", "无效的账号或设备会话标识");
  }
  const record: PersistedWebSession = {
    v: 1,
    accountId: session.accountId,
    deviceId: session.deviceId,
    relayUrl: validated.socketUrl,
    ...(session.email?.trim() ? { email: session.email.trim() } : {}),
    savedAt: session.savedAt ?? Date.now(),
  };
  await authStore.setSetting(null, WEB_AUTH_SESSION_KEY, record);
  if (await authStore.getSetting(null, WEB_LEFT_ACCOUNT_KEY) === record.accountId) {
    await authStore.setSetting(null, WEB_LEFT_ACCOUNT_KEY, null);
  }
  await authStore.setSetting(null, WEB_LEFT_NOTICE_KEY, null);
  setPersistedSessionHint(true);
  return record;
}

export async function loadPersistedWebSession(
  authStore: WebLocalStore,
  allowInsecureLoopback = true,
): Promise<{ record: PersistedWebSession | null; hadRaw: boolean; storageError?: Error }> {
  try {
    const raw = await authStore.getSetting(null, WEB_AUTH_SESSION_KEY);
    if (raw === null || raw === undefined) return { record: null, hadRaw: false };
    return {
      record: parsePersistedWebSession(raw, allowInsecureLoopback),
      hadRaw: true,
    };
  } catch (err) {
    return {
      record: null,
      hadRaw: false,
      storageError: err instanceof Error ? err : new Error("本地会话存储读取失败"),
    };
  }
}

/** Clears ONLY the persisted session pointer without touching cached history, outbox, or device keys. */
export async function clearPersistedSessionPointer(authStore: WebLocalStore): Promise<void> {
  setPersistedSessionHint(false);
  await authStore.setSetting(null, WEB_AUTH_SESSION_KEY, null).catch(() => {});
}

/** What this device still keeps of an account that it can no longer use. */
export interface LeftCopies {
  threads: number;
  remove: () => Promise<void>;
}

/** After the server refused this device: signs it out, and remembers whose conversations are still stored here. */
export async function leaveRefusedAccount(authStore: WebLocalStore, accountId: string | undefined, notice?: string): Promise<void> {
  if (notice) await authStore.setSetting(null, WEB_LEFT_NOTICE_KEY, notice).catch(() => {});
  if (accountId) await authStore.setSetting(null, WEB_LEFT_ACCOUNT_KEY, accountId).catch(() => {});
  await clearPersistedSessionPointer(authStore);
}

/** Why the server refused this device, until somebody signs in or out here. */
export async function loadLeftNotice(authStore: WebLocalStore): Promise<string | null> {
  const notice = await authStore.getSetting(null, WEB_LEFT_NOTICE_KEY);
  return typeof notice === "string" && notice ? notice : null;
}

export async function loadLeftCopies(
  authStore: WebLocalStore,
  resolveAccountStore: (accountId: string) => WebLocalStore = createAccountLocalStore,
): Promise<LeftCopies | null> {
  const accountId = await authStore.getSetting(null, WEB_LEFT_ACCOUNT_KEY);
  if (!isAccountId(accountId)) return null;
  const dataStore = resolveAccountStore(accountId);
  const threads = (await dataStore.listThreads()).length;
  if (threads === 0) return null;
  return {
    threads,
    remove: async () => {
      await dataStore.clearAll();
      await authStore.setSetting(null, WEB_LEFT_ACCOUNT_KEY, null);
    },
  };
}

/**
 * Explicit user sign-out: deletes the persisted session pointer, active device credentials,
 * and the signed-out account's cached local store. Throws if the active session pointer or
 * device keys cannot be cleared so logout can never silently retain an active session.
 */
export async function clearPersistedWebSession(
  authStore: WebLocalStore,
  keyStore: DeviceKeyStore,
  dataStore?: WebLocalStore,
): Promise<void> {
  setPersistedSessionHint(false);
  const errors: unknown[] = [];
  try {
    await authStore.setSetting(null, WEB_AUTH_SESSION_KEY, null);
    await authStore.setSetting(null, WEB_LEFT_NOTICE_KEY, null);
  } catch (err) {
    errors.push(err);
  }
  try {
    if (keyStore.clear) {
      await keyStore.clear();
    } else {
      await keyStore.delete(SIGNING_KEY_SLOT);
      await keyStore.delete(ENCRYPTION_KEY_SLOT);
    }
  } catch (err) {
    errors.push(err);
  }
  try {
    const targetDataStore = dataStore && dataStore !== authStore ? dataStore : authStore;
    await targetDataStore.clearAll();
  } catch (err) {
    errors.push(err);
  }
  // Verify neither the session pointer nor device signing/encryption keys remain readable.
  try {
    const remainingSession = await authStore.getSetting(null, WEB_AUTH_SESSION_KEY);
    if (remainingSession !== null && remainingSession !== undefined) {
      errors.push(new ProtocolError("signout_failed", "未能清除本地登录会话记录"));
    }
  } catch (err) {
    errors.push(err);
  }
  try {
    const [remSign, remBox] = await Promise.all([
      keyStore.get(SIGNING_KEY_SLOT),
      keyStore.get(ENCRYPTION_KEY_SLOT),
    ]);
    if (remSign !== null || remBox !== null) {
      errors.push(new ProtocolError("signout_failed", "未能清除本机设备密钥"));
    }
  } catch (err) {
    errors.push(err);
  }
  if (errors.length > 0) {
    const first = errors[0];
    throw first instanceof Error ? first : new ProtocolError("signout_failed", "退出登录清理未完成");
  }
}

export type RestoreWebSessionResult =
  | { ok: true; session: WebLiveSession; record: PersistedWebSession; dataStore: WebLocalStore }
  | {
      ok: false;
      reason: "missing" | "storage_error" | "invalid_record" | "invalid_keys" | "auth_rejected" | "unreachable";
      canRetry: boolean;
      message?: string;
    };

const FATAL_AUTH_CODES = new Set([
  "unauthorized",
  "revoked",
  "revoked_device",
  "disabled",
  "wrong_account",
  "stale_recovery_generation",
]);

/**
 * Restores and strictly validates a persisted standalone Web session against:
 * 1. Valid persisted session metadata (`WEB_AUTH_SESSION_KEY`),
 * 2. Matching non-extractable wrapped Ed25519/X25519 device keys in `WebDeviceKeys`,
 * 3. Account-isolated local cache store,
 * 4. Live relay challenge-response authentication (`hello` -> `challenge` -> signed `auth` -> `welcome`).
 *
 * Security & durability invariants:
 * - Never falls back to anonymous/demo access or unvalidated cached workspace state.
 * - NEVER wipes IndexedDB history, unsent outbox, or device keys on recoverable storage,
 *   metadata, or transient network errors; simply denies workspace access and preserves state.
 */
export async function restoreValidatedWebSession(options: {
  authStore: WebLocalStore;
  /** Optional account-scoped data store resolver; defaults to `createAccountLocalStore(accountId)`. */
  resolveAccountStore?: (accountId: string) => WebLocalStore;
  keyStore: DeviceKeyStore;
  allowInsecureLoopback?: boolean;
  openSocket?: (url: string) => WebSocket;
  fetchImpl?: FetchLike;
  authTimeoutMs?: number;
}): Promise<RestoreWebSessionResult> {
  const allowLoopback = options.allowInsecureLoopback ?? true;
  const { record, hadRaw, storageError } = await loadPersistedWebSession(options.authStore, allowLoopback);
  if (storageError) {
    // Recoverable storage error: deny workspace, preserve all stored data & keys, allow retry.
    return {
      ok: false,
      reason: "storage_error",
      canRetry: true,
      message: "读取本地登录状态失败，请重试或重新登录。",
    };
  }
  if (!record) {
    if (hadRaw) {
      // Malformed metadata pointer only: do NOT wipe thread history, outbox, or device keys.
      await clearPersistedSessionPointer(options.authStore);
      return {
        ok: false,
        reason: "invalid_record",
        canRetry: false,
        message: "本地会话元数据无效，请重新登录（已保留本地历史与设备密钥）。",
      };
    }
    return { ok: false, reason: "missing", canRetry: false };
  }

  let device;
  try {
    device = await loadDeviceKeys(options.keyStore, true);
  } catch {
    // Missing/unreadable keys: deny workspace, do NOT wipe cached history/outbox.
    return {
      ok: false,
      reason: "invalid_keys",
      canRetry: true,
      message: "未能验证本机设备密钥，请重试或重新登录。",
    };
  }

  if (device.device !== record.deviceId) {
    // Mismatched session pointer vs stored device identity: clear only the stale pointer, preserve data & keys.
    await clearPersistedSessionPointer(options.authStore);
    return {
      ok: false,
      reason: "invalid_keys",
      canRetry: false,
      message: "本机设备身份与会话记录不一致，请重新登录。",
    };
  }

  const dataStore = options.resolveAccountStore
    ? options.resolveAccountStore(record.accountId)
    : createAccountLocalStore(record.accountId);

  try {
    await prepareAccountLocalStore(dataStore, record.accountId);
  } catch {
    return {
      ok: false,
      reason: "storage_error",
      canRetry: true,
      message: "本地账号存储暂不可用，请重试或重新登录。",
    };
  }

  const session = new WebLiveSession({
    relayUrl: record.relayUrl,
    accountId: record.accountId,
    keyStore: options.keyStore,
    localStore: dataStore,
    allowInsecureLoopback: allowLoopback,
    requireExistingKeys: true,
    ...(options.openSocket ? { openSocket: options.openSocket } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  try {
    await session.start();
    await session.waitForAuth(options.authTimeoutMs ?? 10_000);
    return { ok: true, session, record, dataStore };
  } catch (err) {
    session.close();
    const code = err instanceof ProtocolError ? err.code : "";
    const message = err instanceof Error && err.message ? err.message : "会话验证失败，请重新登录。";
    if (FATAL_AUTH_CODES.has(code)) {
      // Explicit relay rejection (4401/4403/revoked/disabled): clear session pointer so reload stays at gate,
      // without destructively wiping unrelated offline cache/outbox.
      await leaveRefusedAccount(options.authStore, record.accountId, message);
      return { ok: false, reason: "auth_rejected", canRetry: false, message };
    }
    return { ok: false, reason: "unreachable", canRetry: true, message };
  }
}
