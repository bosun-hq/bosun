import React from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { formatRelativeTime, isMachineOffline, type BosunDataSource, type ThreadId } from "@bosun/client-core";
import { canMoveThread, isThreadMovedOrMoving } from "./MoveThread.tsx";

/** Says what still works while the machine of a session is away, and shows the messages that wait for it. */
export function MachineOfflineNotice({ source, threadId, onMove }: { source: BosunDataSource; threadId: ThreadId; onMove?: () => void }) {
  const summary = source.thread(threadId)?.summary;
  const machine = source.machines().find(m => m.id === summary?.location.machineId);
  // A thread that moved does not wait for its old machine any more.
  const offline = isMachineOffline(machine, source.connection() === "connected") && !(summary && isThreadMovedOrMoving(source, summary));
  const waiting = source.waitingMessages?.(threadId) ?? [];
  if (!summary || (!offline && waiting.length === 0)) return null;
  const name = machine?.name ?? summary.location.machineName;

  return (
    <div className="bosun-offline" data-testid="machine-offline">
      {waiting.length > 0 && (
        <ul>
          {waiting.map(message => (
            <li key={message.id} data-testid="waiting-message">
              <span className="truncate">{message.text || `${message.files} 个文件`}</span>
              <small>{message.failed ? "没有送达" : offline ? `等 ${name} 上线` : "正在送达"}</small>
              {message.failed && source.dismissWaitingMessage && (
                <button type="button" aria-label="移除" onClick={() => void source.dismissWaitingMessage!(threadId, message.id)}>
                  <X size={16} strokeWidth={1.8} aria-hidden="true" />
                </button>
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
