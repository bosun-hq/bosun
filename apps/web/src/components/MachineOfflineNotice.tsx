import React from "react";
import { ArrowLeftRight, X } from "lucide-react";
import {
  formatRelativeTime,
  isMachineOffline,
  type BosunDataSource,
  type ThreadId,
  type ThreadSummary,
  type WaitingMessage,
} from "@bosun/client-core";
import { canMoveThread, isThreadMovedOrMoving } from "./MoveThread.tsx";
import { ActionButton } from "./kit.tsx";

interface Waiting {
  /** The thread the message was sent to. It can be an earlier part of the conversation, on another machine. */
  owner: ThreadId;
  message: WaitingMessage;
  state: string;
  /** Nothing more happens to it by itself. */
  over: boolean;
}

function waitingOf(source: BosunDataSource, { id, location }: ThreadSummary): Waiting[] {
  const machine = source.machines().find(m => m.id === location.machineId);
  const away = isMachineOffline(machine, source.connection() === "connected");
  return (source.waitingMessages?.(id) ?? []).map(message => {
    const unknown = Boolean((message as { unknown?: boolean }).unknown);
    const lost = message.failed || location.machineRemoved;
    return {
      owner: id,
      message,
      state: unknown
        ? "可能已经送到，请先看看对话再决定要不要重发"
        : lost
          ? "没有送达"
          : away
            ? `等 ${machine?.name ?? location.machineName} 上线`
            : "正在送达",
      over: Boolean(unknown || lost),
    };
  });
}

/** Says what still works while the machine of a session is away, and shows the messages that wait for it. */
export function MachineOfflineNotice({ source, threadId, onMove }: { source: BosunDataSource; threadId: ThreadId; onMove?: () => void }) {
  const summary = source.thread(threadId)?.summary;
  if (!summary) return null;
  const machine = source.machines().find(m => m.id === summary.location.machineId);
  // A thread that moved takes no new messages, wherever its old machine is.
  const offline =
    !summary.location.machineRemoved &&
    !isThreadMovedOrMoving(source, summary) &&
    isMachineOffline(machine, source.connection() === "connected");
  const earlier = source.threads().find(t => t.id === threadId)?.earlier ?? [];
  const waiting = [...earlier, summary].flatMap(thread => waitingOf(source, thread));
  if (!offline && waiting.length === 0) return null;
  const name = machine?.name ?? summary.location.machineName;

  return (
    <div className="bosun-offline" data-testid="machine-offline">
      {waiting.length > 0 && (
        <ul>
          {waiting.map(({ owner, message, state, over }) => (
            <li key={`${owner}:${message.id}`} data-testid="waiting-message">
              <span className="bosun-offline__message">
                <span className="truncate">{message.text || `${message.files} 个文件`}</span>
                <small>{state}</small>
              </span>
              {over && source.dismissWaitingMessage && (
                <ActionButton type="button" aria-label="移除" onClick={() => source.dismissWaitingMessage!(owner, message.id)}>
                  <X size={16} strokeWidth={1.8} aria-hidden="true" />
                </ActionButton>
              )}
            </li>
          ))}
        </ul>
      )}
      {offline && (
        <div className="bosun-offline__row">
          <p role="status">
            <strong>机器离线</strong>
            {machine?.lastSeenAt ? ` · 最后同步 ${formatRelativeTime(machine.lastSeenAt)}` : ""}
            <span>
              {summary.localChanges ? "改动还在那台机器上。" : ""}新消息会等 {name} 上线后处理。
            </span>
          </p>
          {onMove && canMoveThread(source, summary) && (
            <button type="button" className="btn btn--secondary btn--sm" data-testid="offline-move-btn" onClick={onMove}>
              <ArrowLeftRight size={16} strokeWidth={1.8} aria-hidden="true" />
              换台机器继续
            </button>
          )}
        </div>
      )}
    </div>
  );
}
