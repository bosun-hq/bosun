import React, { useMemo, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Laptop,
  MessageSquare,
  Pin,
  Plus,
  Server,
  ShieldAlert,
} from "lucide-react";
import {
  formatRelativeTime,
  type AttentionItem,
  type BosunDataSource,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";
import { SearchInput } from "../components/FormControls.tsx";
import { EmptyState, SegmentedControl, StatusDot } from "../components/Primitives.tsx";
import { RuntimeLogo, RuntimeTile } from "../components/RuntimeLogo.tsx";

export function ThreadsTab({
  source,
  activeThreadId,
  onSelectThread,
  onNewThread,
  onOpenSearch,
}: {
  source: BosunDataSource;
  activeThreadId: ThreadId | null;
  onSelectThread: (threadId: ThreadId, focusItemId?: string) => void;
  onNewThread: () => void;
  onOpenSearch?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const machines = source.machines();
  const threads = useMemo(() => source.threads().filter(t => !t.parentThreadId), [source, source.threads()]);
  const attention = source.attentionItems();
  const connection = source.connection();
  const archivedCount = useMemo(() => threads.filter(t => t.archived).length, [threads]);

  const filteredThreads = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const scoped = threads.filter(t => (showArchived ? Boolean(t.archived) : !t.archived));
    const matched = !needle
      ? scoped
      : scoped.filter(t =>
          t.title.toLowerCase().includes(needle) ||
          t.location.project.toLowerCase().includes(needle) ||
          t.location.machineName.toLowerCase().includes(needle) ||
          t.location.branch.toLowerCase().includes(needle) ||
          (t.lastPreview ?? "").toLowerCase().includes(needle),
        );
    return [...matched].sort((a, b) => {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      if (pinDiff !== 0) return pinDiff;
      return b.updatedAt - a.updatedAt;
    });
  }, [threads, query, showArchived]);

  const groups = useMemo(() => {
    const map = new Map<string, { key: string; machineName: string; project: string; os: "macOS" | "Linux"; online: boolean; items: ThreadSummary[] }>();
    for (const thread of filteredThreads) {
      const key = `${thread.location.machineId}:${thread.location.project}`;
      const machine = machines.find(m => m.id === thread.location.machineId);
      const existing = map.get(key);
      if (existing) {
        existing.items.push(thread);
      } else {
        map.set(key, {
          key,
          machineName: thread.location.machineName,
          project: thread.location.project,
          os: machine?.os ?? "macOS",
          online: machine?.online ?? false,
          items: [thread],
        });
      }
    }
    return [...map.values()];
  }, [filteredThreads, machines]);

  const toggleGroup = (key: string) =>
    setCollapsedGroups(prev => ({ ...prev, [key]: !prev[key] }));

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="threads-tab">
      <header className="top-header" style={{ justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <h1 className="top-header__title">对话</h1>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--description)" }}>
            <StatusDot
              tone={connection === "connected" ? "success" : connection === "connecting" || connection === "reconnecting" ? "warning" : "neutral"}
              pulse={connection === "connecting" || connection === "reconnecting"}
            />
            <span>{connection === "connected" ? "已连接" : connection === "connecting" || connection === "reconnecting" ? "连接中" : "离线"}</span>
          </span>
        </div>

        <button
          type="button"
          className="btn--icon"
          data-testid="new-thread-btn"
          aria-label="新建对话"
          onClick={onNewThread}
        >
          <Plus size={20} strokeWidth={1.8} />
        </button>
      </header>

      <div className="scroll-body" style={{ padding: "12px 16px 24px", display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Unified Search Row: ONE shared SearchInput + aligned local/global SegmentedControl */}
        <div className="bosun-mobile-search-bar">
          <div className="bosun-mobile-search-bar__row">
            <SearchInput
              variant="mobile"
              className="bosun-mobile-search-input"
              testId="thread-search"
              clearTestId="thread-search-clear"
              clearLabel="清空搜索"
              ariaLabel={showArchived ? "筛选已归档对话" : "筛选当前对话"}
              placeholder={showArchived ? "筛选已归档" : "筛选当前对话"}
              value={query}
              onChange={setQuery}
            />
            {onOpenSearch && (
              <SegmentedControl<"local" | "global">
                role="tablist"
                size="sm"
                touch
                label="搜索范围"
                testId="mobile-search-scope"
                value="local"
                onChange={next => {
                  if (next === "global") onOpenSearch();
                }}
                items={[
                  { id: "local", label: "当前", testId: "mobile-search-local" },
                  { id: "global", label: "全局", testId: "mobile-search-btn", ariaLabel: "打开全局搜索与命令" },
                ]}
              />
            )}
          </div>
          {(archivedCount > 0 || showArchived) && (
            <div style={{ display: "flex", alignItems: "center" }}>
              <button
                type="button"
                className={showArchived ? "badge badge--info" : "badge badge--neutral"}
                data-testid="toggle-archived-threads"
                aria-pressed={showArchived}
                onClick={() => setShowArchived(prev => !prev)}
                style={{
                  minHeight: 34,
                  padding: "0 10px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  cursor: "pointer",
                }}
              >
                <Archive size={13} strokeWidth={1.8} />
                <span>{showArchived ? "返回活跃对话" : `查看已归档 (${archivedCount})`}</span>
              </button>
            </div>
          )}
        </div>

        {/* Attention Queue (等你处理) */}
        {attention.length > 0 && !query.trim() && !showArchived && (
          <section data-testid="attention-section">
            <div className="section-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--warning-fg)", fontWeight: 600 }}>
                <ShieldAlert size={14} strokeWidth={1.8} />
                <span>等你处理</span>
              </span>
              <span className="tabular" style={{ color: "var(--description)" }}>{attention.length}</span>
            </div>
            <div className="surface-card" style={{ overflow: "hidden" }}>
              {attention.map((item: AttentionItem) => {
                const kindLabel =
                  item.kind === "approval" ? "审批" :
                  item.kind === "question" ? "提问" :
                  item.kind === "plan" ? "计划" : "密钥";
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="attention-row"
                    data-testid={`attention-item:${item.itemId}`}
                    onClick={() => onSelectThread(item.threadId, item.itemId)}
                  >
                    <StatusDot tone="warning" pulse />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span className="truncate" style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)" }}>
                          {item.title}
                        </span>
                        <span className="badge badge--warning">{kindLabel}</span>
                      </div>
                      <div className="truncate" style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                        {item.threadTitle} · {item.machineName}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Grouped Thread List */}
        {groups.length === 0 ? (
          <EmptyState
            icon={<MessageSquare size={24} strokeWidth={1.8} />}
            message={
              showArchived
                ? "没有已归档的对话。"
                : query.trim()
                  ? "没有匹配的对话记录。"
                  : "还没有进行中的对话。"
            }
            {...(showArchived
              ? { actionLabel: "返回活跃对话", onAction: () => setShowArchived(false) }
              : { actionLabel: "新建对话", onAction: onNewThread })}
          />
        ) : (
          groups.map(group => {
            const collapsed = Boolean(collapsedGroups[group.key]);
            return (
              <section key={group.key} data-testid={`thread-group:${group.key}`}>
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(group.key)}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    minHeight: 36,
                    padding: "0 4px 6px",
                    color: "var(--description)",
                    fontSize: 12.5,
                    fontWeight: 500,
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {collapsed ? <ChevronRight size={14} strokeWidth={1.8} /> : <ChevronDown size={14} strokeWidth={1.8} />}
                    {group.os === "macOS" ? <Laptop size={13} strokeWidth={1.8} /> : <Server size={13} strokeWidth={1.8} />}
                    <span className="truncate" style={{ color: "var(--subtitle)" }}>{group.machineName}</span>
                    <span>/</span>
                    <span className="truncate" style={{ color: "var(--title)", fontWeight: 600 }}>{group.project}</span>
                  </span>
                  <span className="tabular">{group.items.length}</span>
                </button>

                {!collapsed && (
                  <div className="surface-card" style={{ overflow: "hidden" }}>
                    {group.items.map(thread => {
                      const active = activeThreadId === thread.id;
                      const dotTone =
                        thread.waiting.length > 0 ? "warning" :
                        thread.running ? "success" :
                        thread.unread > 0 ? "info" : "neutral";
                      return (
                        <button
                          key={thread.id}
                          type="button"
                          data-testid={`thread-row:${thread.id}`}
                          className={`thread-row${active ? " thread-row--active" : ""}`}
                          onClick={() => onSelectThread(thread.id)}
                        >
                          <div style={{ paddingTop: 2 }}>
                            <RuntimeTile
                              runtime={thread.location.runtime}
                              status={
                                thread.waiting.length > 0
                                  ? "waiting"
                                  : thread.running
                                    ? "running"
                                    : thread.unread > 0
                                      ? "new"
                                      : null
                              }
                              size={20}
                            />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                {thread.pinned && (
                                  <span
                                    data-testid={`thread-pinned:${thread.id}`}
                                    aria-label="已置顶"
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: 2,
                                      fontSize: 11,
                                      color: "var(--info-fg)",
                                      fontWeight: 600,
                                      flexShrink: 0,
                                    }}
                                  >
                                    <Pin size={11} strokeWidth={2} />
                                    <span>置顶</span>
                                  </span>
                                )}
                                <span className="truncate" style={{ fontSize: 14.5, fontWeight: 600, color: "var(--title)" }}>
                                  {thread.title}
                                </span>
                              </span>
                              <span className="tabular" style={{ fontSize: 11.5, color: "var(--helper)", flexShrink: 0 }}>
                                {formatRelativeTime(thread.updatedAt)}
                              </span>
                            </div>

                            {thread.lastPreview && (
                              <div className="truncate" style={{ fontSize: 12.5, color: "var(--description)", marginTop: 2 }}>
                                {thread.lastPreview}
                              </div>
                            )}

                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                marginTop: 6,
                                fontSize: 12,
                                color: "var(--description)",
                              }}
                            >
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                                  <RuntimeLogo runtime={thread.location.runtime} size={13} />
                                  <span>{thread.location.runtime}</span>
                                </span>
                                <span className="mono truncate" style={{ fontSize: 11.5, color: "var(--helper)" }}>
                                  {thread.location.branch}
                                </span>
                              </div>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                                {thread.waiting.length > 0 && (
                                  <span style={{ color: "var(--warning-fg)", fontWeight: 500 }}>
                                    待处理 {thread.waiting.length}
                                  </span>
                                )}
                                {thread.unread > 0 && (
                                  <span
                                    className="tabular"
                                    data-testid={`thread-unread:${thread.id}`}
                                    style={{ color: "var(--info-fg)", fontWeight: 600 }}
                                  >
                                    {thread.unread} 未读
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
