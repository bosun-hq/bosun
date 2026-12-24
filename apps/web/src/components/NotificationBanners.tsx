import React from "react";
import { Bell, X } from "lucide-react";
import type { ThreadId } from "@bosun/client-core";

export interface LocalNotificationBanner {
  id: string;
  threadId: ThreadId;
  itemId: string;
  title: string;
  body: string;
  ts: number;
}

/**
 * Compact in-app notification banners matching `apps/client/src/ui/Notifications.tsx:73-127`.
 * Respects `notifyShowContent` (generic non-sensitive copy when disabled) and per-account muted threads.
 */
export function NotificationBanners({
  banners,
  showContent,
  onOpen,
  onDismiss,
  onMuteThread,
}: {
  banners: readonly LocalNotificationBanner[];
  showContent: boolean;
  onOpen: (banner: LocalNotificationBanner) => void;
  onDismiss: (id: string) => void;
  onMuteThread: (threadId: ThreadId) => void;
}) {
  if (banners.length === 0) return null;

  return (
    <div
      className="bosun-notify-banners"
      role="region"
      aria-label="应用内提醒"
      aria-live="polite"
      data-testid="notification-banners"
    >
      {banners.map(banner => {
        const displayTitle = showContent ? banner.title : "有新的待处理提醒";
        const displayBody = showContent ? banner.body : "点击查看详情";
        return (
          <div
            key={banner.id}
            className="bosun-notify-banner"
            data-testid={`notify-banner:${banner.id}`}
          >
            <div className="bosun-notify-banner__head">
              <div className="bosun-notify-banner__icon">
                <Bell size={14} strokeWidth={1.8} />
              </div>
              <div className="bosun-notify-banner__copy">
                <div className="bosun-notify-banner__title truncate" data-testid={`notify-banner-title:${banner.id}`}>
                  {displayTitle}
                </div>
                <div className="bosun-notify-banner__body" data-testid={`notify-banner-body:${banner.id}`}>
                  {displayBody}
                </div>
              </div>
              <button
                type="button"
                className="bosun-icon-btn bosun-icon-btn--compact"
                aria-label="关闭提醒"
                data-testid={`notify-banner-close:${banner.id}`}
                onClick={() => onDismiss(banner.id)}
              >
                <X size={13} strokeWidth={1.8} />
              </button>
            </div>
            <div className="bosun-notify-banner__actions">
              <button
                type="button"
                className="btn btn--primary btn--sm"
                style={{ minHeight: 26, padding: "0 10px", fontSize: 12 }}
                data-testid={`notify-banner-open:${banner.id}`}
                onClick={() => onOpen(banner)}
              >
                查看
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                data-testid={`notify-banner-mute:${banner.id}`}
                onClick={() => {
                  onMuteThread(banner.threadId);
                  onDismiss(banner.id);
                }}
              >
                静音此对话
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
