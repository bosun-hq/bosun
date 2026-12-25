import { useCallback, useEffect, useState } from "react";
import type { BosunDataSource, WebPushEnvironment } from "@bosun/client-core";
import { mobilePushFor, mobileShell } from "../mobile/shell.ts";
import { useWebPush, type WebPushController } from "./useWebPush.ts";

const DENIED = "通知权限已被拒绝，请在系统设置中允许 Bosun 发送通知。";

/** The same switches as `useWebPush`, for the installed iOS app. */
function useMobilePush(source: BosunDataSource): WebPushController {
  const push = mobilePushFor(source);
  const [, setVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ status: string | null; error: string | null; failed: "enable" | "disable" | null }>(
    { status: null, error: null, failed: null },
  );

  useEffect(() => push?.onChange(() => setVersion(v => v + 1)), [push]);

  const change = useCallback(async (on: boolean) => {
    if (!push) return;
    setPending(true);
    setMessage({ status: on ? "正在开启推送通知…" : "正在关闭推送通知…", error: null, failed: null });
    try {
      const confirmed = await push.setEnabled(on);
      if (confirmed) {
        setMessage({
          status: on ? "已开启审批通知推送（仅发送固定提醒，不含对话内容）。" : "已关闭审批通知推送。", error: null, failed: null,
        });
      } else if (on && push.permission !== "granted") {
        setMessage({ status: null, error: push.permission === "denied" ? DENIED : "尚未授予通知权限，未能开启推送。", failed: null });
      } else {
        const error = on && push.outcome === "token_in_use"
          ? "这台手机的推送仍登记在你之前的一台设备上。请先在设备列表里移除它，再重试。"
          : "没有完成登记，请检查连接后重试。";
        setMessage({ status: null, error, failed: on ? "enable" : "disable" });
      }
    } catch {
      setMessage({ status: null, error: "修改推送设置失败，请重试。", failed: on ? "enable" : "disable" });
    } finally {
      setPending(false);
    }
  }, [push]);

  const enable = useCallback(() => change(true), [change]);
  const disable = useCallback(() => change(false), [change]);
  const env: WebPushEnvironment = {
    supported: true,
    permission: push?.permission ?? "default",
    isIos: true,
    isStandalone: true,
    needsIosHomeScreenInstall: false,
  };
  return {
    env,
    transportSupported: push !== undefined,
    serverSupported: push?.supported ?? false,
    online: source.connection() === "connected",
    enabled: push?.enabled ?? false,
    pending,
    checking: false,
    statusMessage: message.status,
    errorMessage: message.error,
    failedAction: message.failed,
    toggle: () => change(!push?.enabled),
    enable,
    disable,
    retry: () => change(message.failed !== "disable"),
    requestPermission: async () => {
      const permission = await push?.requestPermission();
      setMessage({ status: permission === "granted" ? "已允许通知权限。" : null, error: permission === "denied" ? DENIED : null, failed: null });
    },
    refresh: async () => void (await push?.refresh()),
  };
}

/** Push notifications of whatever this page runs in. The shell is known before the first render and never changes. */
export function usePushNotifications(
  source: BosunDataSource,
  relayUrl: string,
  pushEnvOverride?: WebPushEnvironment,
): WebPushController {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return mobileShell() ? useMobilePush(source) : useWebPush(source, relayUrl, pushEnvOverride);
}
