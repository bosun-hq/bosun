import { useEffect, useRef } from "react";
import type { BosunDataSource, ThreadId } from "@bosun/client-core";
import { waitingOf } from "../components/sidebar-model.ts";
import { announcesStart, replyAnnouncement } from "./announce.ts";
import type { AnnouncePreference } from "./preferences.tsx";

const CONNECTION: Record<Exclude<ReturnType<BosunDataSource["connection"]>, "connected">, string> = {
  connecting: "正在连接",
  reconnecting: "重新连接中",
  needs_recovery: "需要恢复同步",
  offline: "离线",
};

/** The title of the window: the open thread, or what the agents are doing. */
export function windowTitle(source: BosunDataSource | null, threadId: ThreadId | null, showStatus: boolean): string {
  if (!source) return "Bosun";
  const title = threadId && source.thread(threadId)?.summary.title.trim();
  const quiet = title ? `${title} · Bosun` : "Bosun";
  if (!showStatus) return quiet;
  const connection = source.connection();
  if (connection !== "connected") return `Bosun · ${CONNECTION[connection]}`;
  // Only what is live can be trusted, so the rest is read once the connection is up.
  const waiting = waitingOf(source).length;
  if (waiting) return `Bosun · 等你处理 · ${waiting}`;
  return source.threads().some(thread => thread.running) ? "Bosun · 运行中" : quiet;
}

let region: HTMLElement | null = null;

/** Has a screen reader say something. */
function announce(text: string): void {
  if (!region?.isConnected) {
    region = document.createElement("div");
    region.className = "sr-only";
    region.setAttribute("role", "status");
    region.dataset.testid = "announcer";
    document.body.append(region);
  }
  // The same words twice are only read again when the node is new.
  const line = document.createElement("div");
  line.textContent = text;
  region.replaceChildren(line);
}

/** Keeps the window's title up to date and says what happens in the open thread. Runs after every render of the shell. */
export function useWindowStatus(source: BosunDataSource | null, threadId: ThreadId | null, { showStatus, announcing, quiet }: {
  showStatus: boolean;
  announcing: AnnouncePreference;
  /** Something covers the thread. */
  quiet: boolean;
}): void {
  const title = windowTitle(source, threadId, showStatus);
  useEffect(() => {
    document.title = title;
    // The desktop app's window doesn't follow the page's title by itself.
    window.webkit?.messageHandlers?.bosunWindow?.postMessage(`title:${title}`);
  }, [title]);

  const last = useRef<{ threadId: ThreadId | null; running: boolean; waiting: number } | null>(null);
  useEffect(() => {
    const snapshot = threadId ? source?.thread(threadId) : null;
    const now = { threadId, running: Boolean(snapshot?.summary.running), waiting: snapshot?.summary.waiting.length ?? 0 };
    const before = last.current;
    last.current = now;
    // Opening another thread is not something that happened in it.
    if (!snapshot || before?.threadId !== threadId || quiet || announcing === "off" || document.visibilityState !== "visible") return;
    const sentAt = snapshot.items.findLast(item => item.kind === "user")?.ts ?? 0;
    if (announcesStart({ working: now.running, wasWorking: before.running, sentAt, now: Date.now() })) announce("开始处理");
    if (now.waiting > before.waiting) announce("等你处理");
    if (before.running && !now.running) {
      const answer = announcing === "messages" ? snapshot.items.findLast(item => item.kind === "assistant") : undefined;
      const spoken = answer?.kind === "assistant" ? replyAnnouncement(answer.md) : "";
      announce(spoken ? `回复已完成：${spoken}` : "回复已完成");
    }
  });
}
