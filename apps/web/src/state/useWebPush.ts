import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectWebPushEnvironment,
  urlBase64ToUint8Array,
  WebAccountClient,
  type BosunDataSource,
  type WebPushEnvironment,
} from "@bosun/client-core";

export const DEFAULT_SW_READY_TIMEOUT_MS = 4_000;

export interface WebPushControllerState {
  env: WebPushEnvironment;
  /** True when the active data source supports registering a push subscription. */
  transportSupported: boolean;
  /** True when the server advertised push support (or unknown). */
  serverSupported: boolean;
  /** True when the source is online (or demo mode). */
  online: boolean;
  enabled: boolean;
  pending: boolean;
  checking: boolean;
  statusMessage: string | null;
  errorMessage: string | null;
  failedAction: "enable" | "disable" | null;
}

interface CachedPushState {
  enabled: boolean;
  pending: boolean;
  statusMessage: string | null;
  errorMessage: string | null;
  failedAction: "enable" | "disable" | null;
  mutationGen: number;
  listeners: Set<() => void>;
}

const sourcePushCache = new WeakMap<BosunDataSource, CachedPushState>();

function getOrCreateCache(source: BosunDataSource): CachedPushState {
  let entry = sourcePushCache.get(source);
  if (!entry) {
    const initialRegistered = Boolean(source.getRegisteredWebPush?.());
    entry = {
      enabled: initialRegistered,
      pending: false,
      statusMessage: null,
      errorMessage: null,
      failedAction: null,
      mutationGen: 0,
      listeners: new Set(),
    };
    sourcePushCache.set(source, entry);
  }
  return entry;
}

function notifyCache(cache: CachedPushState): void {
  for (const listener of cache.listeners) listener();
}

function readBrowserEnv(override?: WebPushEnvironment): WebPushEnvironment {
  return override ?? detectWebPushEnvironment();
}

async function waitForServiceWorkerReady(timeoutMs: number): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const sw = navigator.serviceWorker;
  if (!sw || !sw.ready) return null;
  return new Promise<ServiceWorkerRegistration | null>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("浏览器后台服务未就绪，请刷新页面后重试。"));
    }, timeoutMs);
    Promise.resolve(sw.ready).then(
      reg => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reg ?? null);
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error("浏览器后台服务初始化失败。"));
      },
    );
  });
}

async function readExistingBrowserSubscription(
  env: WebPushEnvironment,
  timeoutMs: number,
): Promise<PushSubscription | null> {
  if (!env.supported || env.permission !== "granted") return null;
  const reg = await waitForServiceWorkerReady(timeoutMs);
  if (!reg?.pushManager || typeof reg.pushManager.getSubscription !== "function") return null;
  return await reg.pushManager.getSubscription();
}

export interface WebPushController extends WebPushControllerState {
  toggle: () => Promise<void>;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
  retry: () => Promise<void>;
  requestPermission: () => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * Shared real push notification controller used across DesktopSettingsPage and mobile SettingsTab.
 * - Bounds `navigator.serviceWorker.ready` so absent/failed SW registrations never hang forever.
 * - Guards concurrent mutations across shared mounts via `cache.pending`.
 * - After a push ACK timeout, establishes a fresh session via `reconnectForWebPush` (or reports clear guidance) on Retry.
 */
export function useWebPush(
  source: BosunDataSource,
  relayUrl: string,
  pushEnvOverride?: WebPushEnvironment,
  swReadyTimeoutMs = DEFAULT_SW_READY_TIMEOUT_MS,
): WebPushController {
  const cache = getOrCreateCache(source);
  const [env, setEnv] = useState<WebPushEnvironment>(() => readBrowserEnv(pushEnvOverride));
  const [checking, setChecking] = useState(false);
  const [, setVersion] = useState(0);
  const mountedRef = useRef(true);
  const refreshInFlightRef = useRef(false);

  const transportSupported = typeof source.registerWebPush === "function";
  const cap = source.getWebPushCapability?.();
  const serverSupported = cap ? cap.supported : true;
  const online = source.mode === "demo" || source.connection() === "connected";

  useEffect(() => {
    mountedRef.current = true;
    const listener = () => {
      if (mountedRef.current) setVersion(v => v + 1);
    };
    cache.listeners.add(listener);
    return () => {
      mountedRef.current = false;
      cache.listeners.delete(listener);
    };
  }, [cache]);

  const refresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const startGen = cache.mutationGen;
    const nextEnv = readBrowserEnv(pushEnvOverride);
    if (mountedRef.current) setEnv(nextEnv);

    const registeredOnSource = source.getRegisteredWebPush?.();
    if (registeredOnSource !== undefined) {
      if (registeredOnSource !== null) {
        cache.enabled = true;
      } else if (source.mode === "demo") {
        cache.enabled = false;
      }
      notifyCache(cache);
    }

    if (source.mode === "demo" || !transportSupported) {
      refreshInFlightRef.current = false;
      return;
    }

    if (mountedRef.current) setChecking(true);
    try {
      if (nextEnv.permission === "denied") {
        if (cache.mutationGen !== startGen) return;
        cache.enabled = false;
        notifyCache(cache);
        return;
      }
      const existing = await readExistingBrowserSubscription(nextEnv, swReadyTimeoutMs);
      if (!mountedRef.current || cache.mutationGen !== startGen) return;
      if (existing && (registeredOnSource === undefined || registeredOnSource !== null)) {
        cache.enabled = true;
        if (!cache.failedAction) {
          cache.errorMessage = null;
        }
        notifyCache(cache);
      } else if (!existing && registeredOnSource === null) {
        cache.enabled = false;
        notifyCache(cache);
      }
    } catch (err) {
      if (!mountedRef.current || cache.mutationGen !== startGen) return;
      if (!cache.failedAction) {
        cache.errorMessage = err instanceof Error ? err.message : "未能检查推送订阅状态，请点击刷新重试。";
        notifyCache(cache);
      }
    } finally {
      refreshInFlightRef.current = false;
      if (mountedRef.current) setChecking(false);
    }
  }, [source, cache, pushEnvOverride, transportSupported, swReadyTimeoutMs]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refresh();
    };
    window.addEventListener("focus", onFocusOrVisible);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onFocusOrVisible);
    }
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onFocusOrVisible);
      }
    };
  }, [refresh]);

  const requestPermission = useCallback(async () => {
    if (cache.pending) return;
    const liveEnv = readBrowserEnv(pushEnvOverride);
    if (mountedRef.current) setEnv(liveEnv);
    if (!liveEnv.supported || typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
      cache.errorMessage = "当前浏览器环境不支持系统通知权限请求。";
      cache.statusMessage = null;
      notifyCache(cache);
      return;
    }
    cache.pending = true;
    notifyCache(cache);
    try {
      const result = await Notification.requestPermission();
      const updatedEnv = pushEnvOverride
        ? { ...pushEnvOverride, permission: result }
        : detectWebPushEnvironment();
      if (mountedRef.current) setEnv(updatedEnv);
      if (result === "granted") {
        cache.errorMessage = null;
        cache.statusMessage = "已允许浏览器通知权限。";
      } else if (result === "denied") {
        cache.enabled = false;
        cache.errorMessage = "通知权限已被拒绝，请在浏览器或系统设置中允许通知后刷新状态。";
        cache.statusMessage = null;
      } else {
        cache.errorMessage = null;
        cache.statusMessage = "尚未授予通知权限。";
      }
      notifyCache(cache);
    } catch (err) {
      cache.errorMessage = err instanceof Error ? err.message : "请求通知权限失败。";
      cache.statusMessage = null;
      notifyCache(cache);
    } finally {
      cache.pending = false;
      notifyCache(cache);
    }
  }, [cache, pushEnvOverride]);

  const ensureFreshSessionIfStale = useCallback(async (): Promise<boolean> => {
    if (!source.isWebPushSessionStale?.()) return true;
    if (typeof source.reconnectForWebPush !== "function") {
      cache.statusMessage = null;
      cache.errorMessage = "推送连接已过期，请刷新页面重新连接后再试。";
      notifyCache(cache);
      return false;
    }
    cache.statusMessage = "正在重新建立连接…";
    notifyCache(cache);
    const reconnected = await source.reconnectForWebPush();
    if (!reconnected) {
      cache.statusMessage = null;
      cache.errorMessage = "重新连接失败，请检查网络或刷新页面后再试。";
      notifyCache(cache);
      return false;
    }
    return true;
  }, [source, cache]);

  const enable = useCallback(async () => {
    if (cache.pending) return;
    cache.mutationGen += 1;
    const liveEnv = readBrowserEnv(pushEnvOverride);
    if (mountedRef.current) setEnv(liveEnv);

    if (typeof source.registerWebPush !== "function") {
      cache.errorMessage = "当前客户端暂不支持开启网页推送。";
      cache.statusMessage = null;
      cache.failedAction = null;
      notifyCache(cache);
      return;
    }

    if (source.mode !== "demo" && source.connection() !== "connected" && !source.isWebPushSessionStale?.()) {
      cache.errorMessage = "连接已断开，请恢复连接后重试。";
      cache.statusMessage = null;
      cache.failedAction = "enable";
      notifyCache(cache);
      return;
    }

    if (source.mode !== "demo" && cap && !cap.supported) {
      cache.errorMessage = "当前服务暂未开启推送通知。";
      cache.statusMessage = null;
      cache.failedAction = null;
      notifyCache(cache);
      return;
    }

    cache.pending = true;
    cache.errorMessage = null;
    cache.statusMessage = "正在开启推送通知…";
    cache.failedAction = null;
    notifyCache(cache);

    try {
      if (source.mode === "demo") {
        const ok = await source.registerWebPush({
          endpoint: "https://push.demo.bosun.sh/sub/demo",
          p256dh: "demo_p256dh",
          auth: "demo_auth",
        });
        if (ok !== true) {
          cache.enabled = false;
          cache.statusMessage = null;
          cache.errorMessage = "推送订阅未获确认，请重试。";
          cache.failedAction = "enable";
        } else {
          cache.enabled = true;
          cache.errorMessage = null;
          cache.failedAction = null;
          cache.statusMessage = "已开启审批通知推送（仅发送固定提醒，不含对话内容）。";
        }
        notifyCache(cache);
        return;
      }

      if (!liveEnv.supported) {
        cache.enabled = false;
        cache.statusMessage = null;
        cache.errorMessage = liveEnv.needsIosHomeScreenInstall
          ? "请先在 Safari 点击分享 → 添加到主屏幕，再开启审批推送。"
          : "当前浏览器环境不支持推送通知。";
        cache.failedAction = null;
        notifyCache(cache);
        return;
      }

      if (liveEnv.permission === "denied") {
        cache.enabled = false;
        cache.statusMessage = null;
        cache.errorMessage = "通知权限已被拒绝，请在浏览器或系统设置中允许通知后刷新再试。";
        cache.failedAction = null;
        notifyCache(cache);
        return;
      }

      if (!(await ensureFreshSessionIfStale())) {
        cache.failedAction = "enable";
        notifyCache(cache);
        return;
      }

      let permission: NotificationPermission | "unsupported" = liveEnv.permission;
      if (permission !== "granted") {
        if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
          cache.enabled = false;
          cache.statusMessage = null;
          cache.errorMessage = "当前环境无法请求通知权限。";
          notifyCache(cache);
          return;
        }
        permission = await Notification.requestPermission();
        const afterPermEnv = pushEnvOverride
          ? { ...pushEnvOverride, permission }
          : detectWebPushEnvironment();
        if (mountedRef.current) setEnv(afterPermEnv);
      }

      if (permission !== "granted") {
        cache.enabled = false;
        cache.statusMessage = null;
        cache.errorMessage =
          permission === "denied"
            ? "通知权限已被拒绝，请在浏览器或系统设置中允许通知后刷新再试。"
            : "尚未授予通知权限，未能开启推送。";
        cache.failedAction = permission === "default" ? "enable" : null;
        notifyCache(cache);
        return;
      }

      const reg = await waitForServiceWorkerReady(swReadyTimeoutMs);
      if (!reg?.pushManager) {
        throw new Error("浏览器后台服务未就绪，请刷新页面后重试。");
      }
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const vapidKey =
          source.getWebPushCapability?.()?.vapidPublicKey ??
          (await new WebAccountClient({ relayUrl }).fetchVapidPublicKey());
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey),
        });
      }

      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error("浏览器未返回完整的推送订阅信息。");
      }

      const ok = await source.registerWebPush({
        endpoint: json.endpoint,
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      });

      if (ok !== true) {
        cache.enabled = false;
        cache.statusMessage = null;
        cache.errorMessage = source.isWebPushSessionStale?.()
          ? "推送确认超时，点击重试将重新建立连接后再提交。"
          : "服务未确认推送订阅，请检查连接后重试。";
        cache.failedAction = "enable";
      } else {
        cache.enabled = true;
        cache.errorMessage = null;
        cache.failedAction = null;
        cache.statusMessage = "已开启审批通知推送（仅发送固定提醒，不含对话内容）。";
      }
      notifyCache(cache);
    } catch (err) {
      cache.enabled = false;
      cache.statusMessage = null;
      cache.errorMessage = err instanceof Error ? err.message : "开启推送通知失败，请重试。";
      cache.failedAction = "enable";
      notifyCache(cache);
    } finally {
      cache.pending = false;
      notifyCache(cache);
    }
  }, [source, relayUrl, cache, pushEnvOverride, cap, swReadyTimeoutMs, ensureFreshSessionIfStale]);

  const disable = useCallback(async () => {
    if (cache.pending) return;
    cache.mutationGen += 1;
    if (typeof source.registerWebPush !== "function") {
      cache.errorMessage = "当前客户端暂不支持管理网页推送。";
      cache.statusMessage = null;
      notifyCache(cache);
      return;
    }

    if (source.mode !== "demo" && source.connection() !== "connected" && !source.isWebPushSessionStale?.()) {
      cache.errorMessage = "连接已断开，请恢复连接后再关闭推送。";
      cache.statusMessage = null;
      cache.failedAction = "disable";
      notifyCache(cache);
      return;
    }

    cache.pending = true;
    cache.errorMessage = null;
    cache.statusMessage = "正在关闭推送通知…";
    cache.failedAction = null;
    notifyCache(cache);

    try {
      if (!(await ensureFreshSessionIfStale())) {
        cache.failedAction = "disable";
        notifyCache(cache);
        return;
      }

      const ok = await source.registerWebPush(null);
      if (ok !== true) {
        cache.statusMessage = null;
        cache.errorMessage = source.isWebPushSessionStale?.()
          ? "取消推送超时，点击重试将重新建立连接后再关闭。"
          : "服务未确认取消推送，请重试。";
        cache.failedAction = "disable";
        notifyCache(cache);
        return;
      }

      if (source.mode !== "demo") {
        try {
          const existing = await readExistingBrowserSubscription(readBrowserEnv(pushEnvOverride), swReadyTimeoutMs);
          if (existing && typeof existing.unsubscribe === "function") {
            await existing.unsubscribe().catch(() => {
              // Server-side registration already cleared; ignore local browser cleanup failure.
            });
          }
        } catch {
          // Server-side registration already cleared; ignore bounded SW timeout during cleanup.
        }
      }

      cache.enabled = false;
      cache.errorMessage = null;
      cache.failedAction = null;
      cache.statusMessage = "已关闭审批通知推送。";
      notifyCache(cache);
    } catch (err) {
      cache.statusMessage = null;
      cache.errorMessage = err instanceof Error ? err.message : "关闭推送通知失败，请重试。";
      cache.failedAction = "disable";
      notifyCache(cache);
    } finally {
      cache.pending = false;
      notifyCache(cache);
    }
  }, [source, cache, pushEnvOverride, swReadyTimeoutMs, ensureFreshSessionIfStale]);

  const toggle = useCallback(async () => {
    if (cache.enabled) {
      await disable();
    } else {
      await enable();
    }
  }, [cache, enable, disable]);

  const retry = useCallback(async () => {
    if (cache.failedAction === "disable") {
      await disable();
    } else {
      await enable();
    }
  }, [cache, enable, disable]);

  return {
    env,
    transportSupported,
    serverSupported,
    online,
    enabled: cache.enabled,
    pending: cache.pending,
    checking,
    statusMessage: cache.statusMessage,
    errorMessage: cache.errorMessage,
    failedAction: cache.failedAction,
    toggle,
    enable,
    disable,
    retry,
    requestPermission,
    refresh,
  };
}
