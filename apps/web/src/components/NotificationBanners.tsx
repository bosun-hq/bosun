import React, { useEffect, useRef, useState } from "react";
import { Bell, X } from "lucide-react";
import type { ThreadId } from "@bosun/client-core";

export interface LocalNotificationBanner {
  id: string;
  threadId?: ThreadId;
  itemId?: string;
  /** The draft of a new conversation that has the text again. */
  draftKey?: string;
  title: string;
  body: string;
  /** Says what is asked for, without the command or the question itself. */
  ask: string;
  ts: number;
}

/** Long enough to read. What is asked for stays in the sidebar. */
export const BANNER_MS = 8_000;

const inBack = () => document.visibilityState === "hidden" || !document.hasFocus();

/**
 * Compact in-app notification banners matching `apps/client/src/ui/Notifications.tsx:73-127`.
 * Always names the thread. Its command or question shows only with `notifyShowContent`. Goes by itself, unless the pointer or the
 * focus is on it, or the window is not in front.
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
  const [held, setHeld] = useState(false);
  const [away, setAway] = useState(inBack);
  useEffect(() => {
    const look = () => setAway(inBack());
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    window.addEventListener("blur", look);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
      window.removeEventListener("blur", look);
    };
  }, []);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const ids = banners.map(banner => banner.id).join("\n");
  const paused = held || away;
  useEffect(() => {
    if (!ids) setHeld(false);
    if (!ids || paused) return;
    const timers = ids.split("\n").map(id => setTimeout(() => dismiss.current(id), BANNER_MS));
    return () => timers.forEach(clearTimeout);
  }, [ids, paused]);
  if (banners.length === 0) return null;

  return (
    <div
      className="bosun-notify-banners"
      role="region"
      aria-label="应用内提醒"
      aria-live="polite"
      data-testid="notification-banners"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      {banners.map(banner => {
        const displayBody = showContent ? banner.body : banner.ask;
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
                  {banner.title}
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
              {banner.itemId !== undefined && <button
                type="button"
                className="btn btn--ghost btn--sm"
                style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                data-testid={`notify-banner-mute:${banner.id}`}
                onClick={() => {
                  onMuteThread(banner.threadId!);
                  onDismiss(banner.id);
                }}
              >
                静音此对话
              </button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
