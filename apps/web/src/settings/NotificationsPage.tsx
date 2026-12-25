import React from "react";
import type { BosunDataSource, detectWebPushEnvironment, ThreadId } from "@bosun/client-core";
import { Button, ErrorLine, Toggle } from "../components/kit.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { usePushNotifications } from "../state/useMobilePush.ts";
import { Row, Section } from "./parts.tsx";

type Push = ReturnType<typeof usePushNotifications>;

export const PERMISSIONS: Record<ReturnType<typeof detectWebPushEnvironment>["permission"], string> = {
  granted: "已允许", denied: "已拒绝", default: "未询问", unsupported: "当前环境不支持",
};

function pushDetail(push: Push, demo: boolean): string {
  if (!push.transportSupported) return "这个客户端用系统通知提醒，不需要另外开启推送。";
  if (!push.serverSupported) return "当前服务暂未开启推送通知。";
  if (!push.online) return "连接已断开，恢复连接后可修改。";
  if (push.env.permission === "denied") return "系统或浏览器设置里关闭了 Bosun 的通知，允许后点击「刷新状态」。";
  if (push.env.permission === "default" && !demo) return "还没有允许系统通知；在那之前提醒显示在窗口里。";
  return "推送只含固定的提醒，推送服务读不到对话和命令。";
}

/** 对话与通知 › 通知与锁屏 */
export function NotificationsPage({ source, accountKey, activeThreadId, pushEnv }: {
  source: BosunDataSource;
  accountKey: string;
  activeThreadId: ThreadId | null;
  pushEnv?: ReturnType<typeof detectWebPushEnvironment> | undefined;
}) {
  const { relayUrl, notifyShowContentForAccount, setNotifyShowContentForAccount, mutedThreadsForAccount, isThreadMuted, toggleThreadMuted } = usePreferences();
  const push = usePushNotifications(source, relayUrl, pushEnv);
  const demo = source.mode === "demo";
  const { permission, supported } = push.env;
  const threads = source.threads();
  const current = activeThreadId ? threads.find(thread => thread.id === activeThreadId) : undefined;
  const muted = mutedThreadsForAccount(accountKey).map(id => ({ id, title: threads.find(thread => thread.id === id)?.title ?? "已删除的线程" }));
  return (
    <div data-testid="settings-notifications-page" className="bosun-settings-body">
      {push.env.needsIosHomeScreenInstall && (
        <p className="set-info" data-testid="ios-pwa-guide">在 Safari 点击分享 → 添加到主屏幕即可接收审批推送</p>
      )}
      <Section title="通知" action={(
        <Button testId="web-push-refresh" label="刷新状态" variant="tertiary" compact busy={push.checking} disabled={push.pending}
          onClick={() => void push.refresh()} />
      )}>
        <Row label="桌面通知" detail={pushDetail(push, demo)}>
          {permission === "default" && supported && push.transportSupported && !demo && (
            <Button testId="notify-permission-btn" label="允许系统通知" compact busy={push.pending} onClick={() => void push.requestPermission()} />
          )}
          <Toggle testId="web-push-toggle" label="审批通知推送" checked={push.enabled} onChange={() => void push.toggle()}
            disabled={push.pending || !push.transportSupported || !push.serverSupported || (!push.online && !push.enabled)
              || (!demo && (!supported || permission === "denied"))} />
        </Row>
        <Row label="系统通知权限"><span className="set-value" data-testid="web-push-permission">{PERMISSIONS[permission]}</span></Row>
        <Row label="通知中显示内容" detail="只影响窗口里的提醒。推送始终只发固定的提醒。" last>
          <Toggle testId="notify-content-toggle" label="窗口内提醒显示内容" checked={notifyShowContentForAccount(accountKey)}
            onChange={show => setNotifyShowContentForAccount(accountKey, show)} />
        </Row>
        {push.errorMessage ? (
          <div className="set-push-note">
            <ErrorLine testId="web-push-error">{push.errorMessage}</ErrorLine>
            {push.failedAction && <Button testId="web-push-retry" label="重试" compact busy={push.pending} onClick={() => void push.retry()} />}
          </div>
        ) : push.statusMessage && <p className="set-note" data-testid="web-push-status">{push.statusMessage}</p>}
      </Section>

      {(current || muted.length > 0) && (
        <Section title="静音">
          {current && (
            <Row label="静音这个线程" detail={current.title} last={muted.length === 0}>
              <Toggle testId="notify-mute-current" label={`静音「${current.title}」`} checked={isThreadMuted(accountKey, current.id)}
                onChange={() => toggleThreadMuted(accountKey, current.id)} />
            </Row>
          )}
          {muted.map((thread, index) => (
            <Row key={thread.id} label={thread.title} last={index === muted.length - 1}>
              <Button testId={`unmute:${thread.id}`} label="取消静音" onClick={() => toggleThreadMuted(accountKey, thread.id)} />
            </Row>
          ))}
        </Section>
      )}
      <p className="set-note" data-testid="notify-lockscreen-note">锁屏预览与勿扰模式由系统通知设置管理。</p>
    </div>
  );
}
