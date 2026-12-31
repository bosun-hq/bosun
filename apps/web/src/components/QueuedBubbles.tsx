import React, { useState } from "react";
import { ArrowUp, Check, Pencil, X } from "lucide-react";
import type { QueuedMessage } from "@bosun/client-core";
import { ActionButton } from "./kit.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";

/**
 * Exact faithful port of `apps/client/src/ui/QueuedBubbles.tsx`:
 * - Right-aligned dashed-border bubbles (`border-dashed border-hairline`, `rounded-2xl`, `max-w-[80%]`)
 *   sitting at the end of the conversation timeline so they read as "not part of the conversation yet".
 * - When `items.length > 1`, shows right-aligned summary `排队 N 条，这一轮结束后依次发送`.
 * - Quiet footer actions underneath (`height: 24px`): `↑ 立即发送` (when running), `编辑` (inline dashed
 *   editor with cancel/save), and `取消`.
 */
export function QueuedBubbles({
  items,
  running,
  onPromote,
  onEdit,
  onRemove,
}: {
  items: readonly QueuedMessage[];
  running: boolean;
  onPromote?: (item: QueuedMessage) => Promise<void>;
  onEdit?: (id: string, text: string) => Promise<void>;
  onRemove?: (id: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  if (items.length === 0) return null;

  const runAction = async (id: string, fn: () => Promise<void>, fallbackErr: string) => {
    if (busyId === id) return;
    setBusyId(id);
    setErrorById(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      await fn();
    } catch (err) {
      setErrorById(prev => ({ ...prev, [id]: err instanceof Error ? err.message : fallbackErr }));
    } finally {
      setBusyId(prev => (prev === id ? null : prev));
    }
  };

  return (
    <div className="bosun-queued-bubbles" data-testid="queued">
      {items.length > 1 && (
        <div className="bosun-queued-bubbles__summary" data-testid="queued-summary">
          排队 {items.length} 条，这一轮结束后依次发送
        </div>
      )}

      {items.map((item, idx) => {
        const isEditing = editing?.id === item.id;
        const isBusy = busyId === item.id;
        const err = errorById[item.id];

        if (isEditing) {
          return (
            <div key={item.id} className="bosun-queued-bubble-row" data-testid={`queued-row:${idx}`}>
              <div className="bosun-queued-bubble-col bosun-queued-bubble-col--editing">
                <div className="bosun-queued-bubble">
                  <textarea
                    data-testid={`queued-input:${idx}`}
                    aria-label="编辑排队消息"
                    className="bosun-queued-bubble__textarea"
                    rows={2}
                    disabled={isBusy}
                    value={editing.text}
                    onChange={e => setEditing({ id: item.id, text: e.target.value })}
                  />
                </div>
                <div className="bosun-queued-bubble__actions">
                  <button
                    type="button"
                    data-testid={`queued-cancel:${idx}`}
                    className="bosun-queued-icon-btn"
                    aria-label="取消"
                    disabled={isBusy}
                    onClick={() => setEditing(null)}
                  >
                    <X size={13} strokeWidth={1.8} />
                  </button>
                  <ActionButton
                    type="button"
                    data-testid={`queued-save:${idx}`}
                    className="bosun-queued-icon-btn"
                    aria-label="保存"
                    disabled={isBusy}
                    onClick={() => {
                      const trimmed = editing.text.trim();
                      return runAction(
                        item.id,
                        async () => {
                          if (trimmed && onEdit) {
                            await onEdit(item.id, trimmed);
                          } else if (!trimmed && onRemove) {
                            await onRemove(item.id);
                          }
                          setEditing(null);
                        },
                        "保存排队消息失败",
                      );
                    }}
                  >
                    <Check size={13} strokeWidth={2} />
                  </ActionButton>
                </div>
                {err && <div className="bosun-queued-bubble__error">{err}</div>}
              </div>
            </div>
          );
        }

        return (
          <div key={item.id} className="bosun-queued-bubble-row" data-testid={`queued-row:${idx}`}>
            <div className="bosun-queued-bubble-col">
              <div className="bosun-queued-bubble" data-testid={`queued-bubble:${idx}`}>
                <div className="bosun-queued-bubble__text" data-testid={`queued-text:${idx}`}>
                  <MarkdownBody markdown={item.text} typed />
                </div>
              </div>
              <div className="bosun-queued-bubble__actions">
                {running && onPromote && (
                  <ActionButton
                    type="button"
                    data-testid={`queued-promote:${idx}`}
                    className="bosun-queued-promote"
                    aria-label="立即发送"
                    disabled={isBusy}
                    onClick={() => runAction(item.id, () => onPromote(item), "立即发送失败")}
                  >
                    <ArrowUp size={12} strokeWidth={1.8} />
                    <span>立即发送</span>
                  </ActionButton>
                )}
                {onEdit && (
                  <button
                    type="button"
                    data-testid={`queued-edit:${idx}`}
                    className="bosun-queued-icon-btn"
                    aria-label="编辑"
                    title="编辑"
                    disabled={isBusy}
                    onClick={() => setEditing({ id: item.id, text: item.text })}
                  >
                    <Pencil size={12} strokeWidth={1.8} />
                  </button>
                )}
                {onRemove && (
                  <ActionButton
                    type="button"
                    data-testid={`queued-remove:${idx}`}
                    className="bosun-queued-icon-btn"
                    aria-label="取消"
                    title="取消"
                    disabled={isBusy}
                    onClick={() => runAction(item.id, () => onRemove(item.id), "取消排队失败")}
                  >
                    <X size={13} strokeWidth={1.8} />
                  </ActionButton>
                )}
              </div>
              {err && <div className="bosun-queued-bubble__error">{err}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
