import React from "react";
import { X } from "lucide-react";
import { formatRelativeTime, isMachineOffline, type BosunDataSource, type ThreadId } from "@bosun/client-core";

/** Says what still works while the machine of a session is away, and shows the messages that wait for it. */
export function MachineOfflineNotice({ source, threadId }: { source: BosunDataSource; threadId: ThreadId }) {
  const summary = source.thread(threadId)?.summary;
  const machine = source.machines().find(m => m.id === summary?.location.machineId);
  const offline = isMachineOffline(machine, source.connection() === "connected");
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
        <p role="status">
          <strong>机器离线</strong>
          {machine?.lastSeenAt ? ` · 最后同步 ${formatRelativeTime(machine.lastSeenAt)}` : ""}
          <span>
            {summary.localChanges ? "改动还在那台机器上。" : ""}新消息会等 {name} 上线后处理。
          </span>
        </p>
      )}
    </div>
  );
}
