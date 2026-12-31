import React, { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, ListChecks, X } from "lucide-react";
import {
  approvalSummary,
  batchGroups,
  foldCommand,
  reviewableApprovals,
  shortId,
  type ApprovalDecision,
  type ApprovalItem,
  type BatchGroup,
} from "@bosun/client-core";
import { DiffView } from "./DiffView.tsx";
import { ActionButton } from "./kit.tsx";

/**
 * Exact faithful port of `apps/client/src/ui/cards/ApprovalBatchBar.tsx`.
 *
 * - Renders ONLY for eligible matching-scope groups of `>= 2` pending approvals.
 * - Understated neutral surface (`bg-fill-weak`, `border-hairline`), placed immediately above composer.
 * - Requires inline review/confirmation listing every individual item + short request/bind IDs,
 *   and signs each entry independently with `approve_once`.
 */
export function ApprovalBatchBar({
  pendingItems,
  busy,
  onInspect,
  onApproveGroup,
}: {
  pendingItems: readonly ApprovalItem[];
  busy: boolean;
  onInspect?: (itemId: string) => void;
  onApproveGroup: (items: ApprovalItem[]) => Promise<void>;
}) {
  const groups = useMemo(() => batchGroups(pendingItems), [pendingItems]);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const confirmingGroup: BatchGroup | null = useMemo(
    () => (confirmingKey ? groups.find(g => g.key === confirmingKey) ?? null : null),
    [groups, confirmingKey],
  );

  if (groups.length === 0) return null;

  return (
    <div className="bosun-batch-stack" data-testid="approval-batch-bar">
      {confirmingGroup ? (
        <div className="bosun-batch-confirm" data-testid="approval-batch-confirm">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>
              逐项批准一次，共 {confirmingGroup.entries.length} 项
            </span>
            <span style={{ fontSize: 12, color: "var(--description)" }}>
              每条独立签名 · 不记住规则
            </span>
          </div>

          <div className="bosun-batch-confirm__list">
            {confirmingGroup.entries.map(entry => {
              const folded = foldCommand(entry.command);
              const isOpen = Boolean(expandedItems[entry.id]);
              return (
                <div key={entry.id} className="bosun-batch-confirm__item">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span className="mono" style={{ fontSize: 12, color: "var(--title)", wordBreak: "break-all" }}>
                      {isOpen ? entry.command : folded.text}
                    </span>
                    <span className="mono tabular" style={{ fontSize: 11, color: "var(--helper)", flexShrink: 0 }}>
                      {shortId(entry.requestId)} · {shortId(entry.bindDigest)}
                    </span>
                  </div>
                  {folded.folded && (
                    <button
                      type="button"
                      style={{ fontSize: 11.5, color: "var(--subtitle)", alignSelf: "flex-start" }}
                      onClick={() => setExpandedItems(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                    >
                      {isOpen ? "收起命令" : "展开完整命令"}
                    </button>
                  )}
                  {entry.diffs?.map(diff => (
                    <DiffView key={diff.path} diff={diff} />
                  ))}
                </div>
              );
            })}
          </div>

          {error && <div style={{ fontSize: 12, color: "var(--danger)" }}>{error}</div>}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              data-testid="approval-batch-cancel"
              onClick={() => {
                setConfirmingKey(null);
                setError(null);
              }}
            >
              取消
            </button>
            <ActionButton
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              data-testid="approval-batch-confirm-btn"
              onClick={async () => {
                setError(null);
                try {
                  await onApproveGroup(confirmingGroup.entries);
                  setConfirmingKey(null);
                } catch {
                  setError("部分或全部批准失败，请检查各卡片状态。");
                }
              }}
            >
              {busy ? "正在逐项签名…" : `确认批准 ${confirmingGroup.entries.length} 项`}
            </ActionButton>
          </div>
        </div>
      ) : (
        groups.map(group => (
          <div key={group.key} className="bosun-batch-row" data-testid={`approval-batch-group:${group.kind}`}>
            <span className="bosun-batch-row__label truncate" title={group.label}>
              {group.label}
            </span>
            <div className="bosun-batch-row__actions">
              {onInspect && group.entries[0] && (
                <button
                  type="button"
                  className="bosun-batch-quiet-btn"
                  onClick={() => onInspect(group.entries[0]!.id)}
                >
                  查看
                </button>
              )}
              <button
                type="button"
                className="bosun-batch-pill-btn"
                disabled={busy}
                data-testid="approval-batch-open-confirm"
                onClick={() => {
                  setError(null);
                  setConfirmingKey(group.key);
                }}
              >
                全部批准
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

/**
 * Exact faithful port of `apps/client/src/ui/cards/ApprovalReviewModal.tsx`.
 *
 * - Understated bar immediately above composer when `>= 2` pending approvals exist.
 * - Opens a review modal where each item can be inspected (full command/diff), checked/unchecked,
 *   and signed individually (`approve_once` or `decline`).
 */
export function ApprovalReviewControl({
  pendingItems,
  busy,
  onApproveSelected,
  onDeclineAll,
}: {
  pendingItems: readonly ApprovalItem[];
  busy: boolean;
  onApproveSelected: (items: ApprovalItem[], decision: ApprovalDecision) => Promise<void>;
  onDeclineAll: (items: ApprovalItem[]) => Promise<void>;
}) {
  const items = useMemo(() => reviewableApprovals(pendingItems), [pendingItems]);
  const [open, setOpen] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  if (items.length < 2) return null;

  const isSelected = (id: string) => checkedIds[id] !== false;
  const selectedItems = items.filter(i => isSelected(i.id));

  const toggleItem = (id: string) =>
    setCheckedIds(prev => ({ ...prev, [id]: !isSelected(id) }));

  return (
    <>
      <div className="bosun-review-bar" data-testid="approval-review-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <ListChecks size={16} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
          <span className="truncate" style={{ fontSize: 12.5, fontWeight: 500, color: "var(--title)" }}>
            当前共有 {items.length} 条待审批请求（含子任务）
          </span>
        </div>
        <button
          type="button"
          className="bosun-review-bar__btn"
          disabled={busy}
          data-testid="approval-review-open"
          onClick={() => setOpen(true)}
        >
          审阅全部（{items.length}）
        </button>
      </div>

      {open && (
        <div
          className="bosun-dialog-backdrop"
          onClick={() => { if (!busy) setOpen(false); }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="审阅待审批请求"
            data-testid="approval-review-modal"
            className="bosun-dialog bosun-dialog--wide"
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>
                  审阅全部待审批（{items.length}）
                </h3>
                <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                  每条请求都将使用本设备密钥逐项独立签名批准一次
                </div>
              </div>
              <button
                type="button"
                className="bosun-icon-btn"
                aria-label="关闭"
                onClick={() => { if (!busy) setOpen(false); }}
              >
                <X size={16} strokeWidth={1.8} />
              </button>
            </div>

            <div className="bosun-review-modal__list">
              {items.map(item => {
                const checked = isSelected(item.id);
                const expanded = Boolean(expandedIds[item.id]);
                const summary = approvalSummary(item);
                return (
                  <div key={item.id} className="bosun-review-modal__item" data-testid={`review-item:${item.id}`}>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        aria-label={`选择 ${summary}`}
                        className={`bosun-fast-check__box${checked ? " bosun-fast-check__box--on" : ""}`}
                        style={{ marginTop: 3, width: 16, height: 16 }}
                        onClick={() => toggleItem(item.id)}
                      >
                        {checked && <Check size={12} strokeWidth={2.4} style={{ color: "var(--primary-foreground)" }} />}
                      </button>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <span className="mono" style={{ fontSize: 12.5, fontWeight: 500, color: "var(--title)", wordBreak: "break-all" }}>
                            {summary}
                          </span>
                          <span className="mono tabular" style={{ fontSize: 11, color: "var(--helper)", flexShrink: 0 }}>
                            {shortId(item.requestId)}
                          </span>
                        </div>
                        {item.reason && (
                          <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                            {item.reason}
                          </div>
                        )}
                        <button
                          type="button"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 11.5,
                            color: "var(--subtitle)",
                            marginTop: 4,
                          }}
                          onClick={() => setExpandedIds(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                        >
                          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <span>{expanded ? "收起详情" : "查看完整内容与 Diff"}</span>
                        </button>
                        {expanded && (
                          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                            <div className="mono" style={{ fontSize: 12, padding: "6px 8px", borderRadius: 8, background: "var(--bg-medium)", wordBreak: "break-all" }}>
                              {item.command}
                            </div>
                            {item.cwd && (
                              <div className="mono" style={{ fontSize: 11.5, color: "var(--description)" }}>
                                目录：{item.cwd}
                              </div>
                            )}
                            {item.diffs?.map(diff => (
                              <DiffView key={diff.path} diff={diff} />
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                type="button"
                className="btn btn--danger btn--sm"
                disabled={busy}
                data-testid="review-decline-all-btn"
                onClick={async () => {
                  await onDeclineAll(items);
                  setOpen(false);
                }}
              >
                拒绝全部
              </ActionButton>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => setOpen(false)}
                >
                  取消
                </button>
                <ActionButton
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={busy || selectedItems.length === 0}
                  data-testid="approve-all-btn"
                  onClick={async () => {
                    await onApproveSelected(selectedItems, "approve_once");
                    setOpen(false);
                  }}
                >
                  {busy ? "正在逐项签名…" : `批准选中的 ${selectedItems.length} 条`}
                </ActionButton>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
