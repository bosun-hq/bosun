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
import { replacedBy } from "../state/machine-roster.ts";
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
  const replaced = replacedBy(source, location.machineId) !== undefined;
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
          : replaced
            ? "没有送达，原来的注册已经归档"
          : away
            ? `等 ${machine?.name ?? location.machineName} 上线`
            : "正在送达",
      over: Boolean(unknown || lost || replaced),
    };
  });
}

/** Says what still works while the machine of a session is away, and shows the messages that wait for it. */
export function MachineOfflineNotice({ source, threadId, onMove }: { source: BosunDataSource; threadId: ThreadId; onMove?: () => void }) {
  const summary = source.thread(threadId)?.summary;
  if (!summary) return null;
  const machine = source.machines().find(m => m.id === summary.location.machineId);
  const current = !summary.location.machineRemoved && !isThreadMovedOrMoving(source, summary) ? replacedBy(source, summary.location.machineId) : undefined;
  // A thread that moved takes no new messages, wherever its old machine is.
  const offline =
    !current &&
    !summary.location.machineRemoved &&
    !isThreadMovedOrMoving(source, summary) &&
    isMachineOffline(machine, source.connection() === "connected");
  const earlier = source.threads().find(t => t.id === threadId)?.earlier ?? [];
  const waiting = [...earlier, summary].flatMap(thread => waitingOf(source, thread));
  if (!offline && !current && waiting.length === 0) return null;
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
      {current && (
        <div className="bosun-offline__row" data-testid="replaced-enrollment">
          <p role="status">
            <strong>历史会话</strong> · 来自 {current.name} 重装前的注册
            <span>
              内容可以继续查看，新消息不会再发到旧注册。
              {canMoveThread(source, summary)
                ? "要接着做，可以把对话搬到现在的机器；没有推送的改动、临时文件和排队的消息不会带过去。"
                : "旧注册上的 Bosun 版本不支持搬移，要接着做请新建会话。"}
            </span>
          </p>
          {onMove && canMoveThread(source, summary) && (
            <button type="button" className="btn btn--secondary btn--sm" data-testid="offline-move-btn" onClick={onMove}>
              <ArrowLeftRight size={16} strokeWidth={1.8} aria-hidden="true" />
              搬到现在的机器
            </button>
          )}
        </div>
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
