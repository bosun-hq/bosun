import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ListTodo, Server } from "lucide-react";
import type { BosunDataSource, SubtaskItem, ThreadId } from "@bosun/client-core";
import { EmptyState, SegmentedControl, StatusDot } from "../components/Primitives.tsx";
import { isSubtaskAttention, SubtaskCard } from "../components/TimelineCards.tsx";

type TaskFilter = "all" | "attention" | "running" | "finished";

interface ParentTaskGroup {
  parentThreadId: ThreadId;
  parentThreadTitle: string;
  latestUpdatedAt: number;
  attention: SubtaskItem[];
  running: SubtaskItem[];
  finished: SubtaskItem[];
  all: SubtaskItem[];
}

export function TasksTab({
  source,
  onOpenThread,
}: {
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const subtasks = source.subtasks();
  const machines = source.machines();
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const counts = useMemo(() => {
    let attention = 0;
    let running = 0;
    let finished = 0;
    for (const t of subtasks) {
      if (isSubtaskAttention(t)) attention++;
      else if (t.state === "running" || t.state === "queued") running++;
      else finished++;
    }
    return { all: subtasks.length, attention, running, finished };
  }, [subtasks]);

  const parentGroups = useMemo<ParentTaskGroup[]>(() => {
    const map = new Map<ThreadId, ParentTaskGroup>();
    for (const task of subtasks) {
      let group = map.get(task.parentThreadId);
      if (!group) {
        group = {
          parentThreadId: task.parentThreadId,
          parentThreadTitle: task.parentThreadTitle,
          latestUpdatedAt: task.updatedAt,
          attention: [],
          running: [],
          finished: [],
          all: [],
        };
        map.set(task.parentThreadId, group);
      }
      if (task.updatedAt > group.latestUpdatedAt) {
        group.latestUpdatedAt = task.updatedAt;
      }
      group.all.push(task);
      if (isSubtaskAttention(task)) {
        group.attention.push(task);
      } else if (task.state === "running" || task.state === "queued") {
        group.running.push(task);
      } else {
        group.finished.push(task);
      }
    }
    return [...map.values()].sort(
      (a, b) =>
        Number(b.attention.length > 0) - Number(a.attention.length > 0) ||
        b.latestUpdatedAt - a.latestUpdatedAt,
    );
  }, [subtasks]);

  const visibleGroups = useMemo(() => {
    return parentGroups.filter(group => {
      if (filter === "attention") return group.attention.length > 0;
      if (filter === "running") return group.running.length > 0;
      if (filter === "finished") return group.finished.length > 0;
      return group.all.length > 0;
    });
  }, [parentGroups, filter]);

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="tasks-tab">
      <header className="top-header" style={{ justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <h1 className="top-header__title">任务编排</h1>
          <span className="badge badge--neutral tabular">共 {subtasks.length} 项</span>
        </div>
        {counts.attention > 0 && (
          <span className="badge badge--warning tabular">{counts.attention} 项需处理</span>
        )}
      </header>

      <div className="scroll-body" style={{ padding: "14px 16px 28px" }}>
        <div style={{ maxWidth: 820, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
          {/* Cross-machine online status strip */}
          {machines.length > 0 && (
            <div
              data-testid="tasks-machines-strip"
              style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
            >
              {machines.map(m => (
                <span
                  key={m.id}
                  className={`badge ${m.online ? "badge--neutral" : "badge--danger"}`}
                  style={{ height: 26, padding: "0 10px" }}
                >
                  <Server size={12} strokeWidth={1.8} />
                  <StatusDot tone={m.online ? "success" : "danger"} />
                  <span>{m.name}</span>
                  <span>· {m.online ? "在线" : "离线"}</span>
                </span>
              ))}
            </div>
          )}

          {/* Filter control */}
          <SegmentedControl
            label="任务筛选"
            scrollable
            testId="tasks-filter-segments"
            value={filter}
            onChange={setFilter}
            items={[
              { id: "all", label: `全部 (${counts.all})` },
              { id: "attention", label: `需处理 (${counts.attention})` },
              { id: "running", label: `执行中 (${counts.running})` },
              { id: "finished", label: `已结束 (${counts.finished})` },
            ]}
          />

          {visibleGroups.length === 0 ? (
            <EmptyState
              icon={<ListTodo size={24} strokeWidth={1.8} />}
              message={subtasks.length === 0 ? "当前没有跨线程派发的子任务。" : "当前筛选条件下没有匹配的子任务。"}
            />
          ) : (
            visibleGroups.map(group => {
              const routineItems = [...group.running, ...group.finished];
              const expanded = Boolean(expandedGroups[group.parentThreadId]);
              const shownDirect =
                filter === "attention"
                  ? group.attention
                  : filter === "running"
                    ? group.running
                    : filter === "finished"
                      ? group.finished
                      : group.attention;

              return (
                <section
                  key={group.parentThreadId}
                  className="surface-card"
                  data-testid={`task-parent-group:${group.parentThreadId}`}
                  style={{
                    overflow: "hidden",
                    borderColor: group.attention.length > 0 ? "var(--warning-border)" : "var(--hairline)",
                  }}
                >
                  {/* Parent thread header */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "12px 14px",
                      background: "var(--bg-medium)",
                      borderBottom: "1px solid var(--hairline)",
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontSize: 14,
                          fontWeight: 600,
                          color: "var(--title)",
                          wordBreak: "break-word",
                          lineHeight: 1.35,
                        }}
                      >
                        {group.parentThreadTitle}
                      </div>
                      <div
                        className="tabular"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          flexWrap: "wrap",
                          marginTop: 5,
                          fontSize: 12,
                          color: "var(--description)",
                        }}
                      >
                        {group.attention.length > 0 && (
                          <span className="badge badge--warning">{group.attention.length} 需处理</span>
                        )}
                        {group.running.length > 0 && (
                          <span className="badge badge--info">{group.running.length} 执行中</span>
                        )}
                        {group.finished.length > 0 && (
                          <span className="badge badge--success">{group.finished.length} 已结束</span>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      style={{ minHeight: 34, flexShrink: 0 }}
                      data-testid={`open-parent-thread:${group.parentThreadId}`}
                      onClick={() => onOpenThread(group.parentThreadId)}
                    >
                      定位父会话
                    </button>
                  </div>

                  {/* Group body: attention expanded, routine/done collapsed by default */}
                  <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
                    {shownDirect.map(task => (
                      <SubtaskCard
                        key={task.id}
                        item={task}
                        onOpenThread={onOpenThread}
                        onReply={(id, text) => source.replyToSubtask(id, text)}
                        onApprove={(id, dec) => source.approveSubtask(id, dec)}
                        onCancel={id => source.cancelSubtask(id)}
                        {...(source.retrySubtask ? { onRetry: id => source.retrySubtask!(id) } : {})}
                      />
                    ))}

                    {filter === "all" && routineItems.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <button
                          type="button"
                          data-testid={`expand-routine:${group.parentThreadId}`}
                          aria-expanded={expanded}
                          onClick={() =>
                            setExpandedGroups(prev => ({
                              ...prev,
                              [group.parentThreadId]: !prev[group.parentThreadId],
                            }))
                          }
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            width: "100%",
                            minHeight: 44,
                            padding: "8px 12px",
                            borderRadius: 10,
                            background: "var(--fill-weak)",
                            color: "var(--subtitle)",
                            fontSize: 13,
                            fontWeight: 500,
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            {expanded ? <ChevronDown size={15} strokeWidth={1.8} /> : <ChevronRight size={15} strokeWidth={1.8} />}
                            <span>
                              {expanded ? "收起" : "展开"} {routineItems.length} 项常规/已完成子任务
                            </span>
                          </span>
                          <span className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                            {[
                              group.running.length > 0 ? `${group.running.length} 执行中` : null,
                              group.finished.length > 0 ? `${group.finished.length} 已结束` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </button>

                        {expanded &&
                          routineItems.map(task => (
                            <SubtaskCard
                              key={task.id}
                              item={task}
                              compact
                              onOpenThread={onOpenThread}
                              onReply={(id, text) => source.replyToSubtask(id, text)}
                              onApprove={(id, dec) => source.approveSubtask(id, dec)}
                              onCancel={id => source.cancelSubtask(id)}
                              {...(source.retrySubtask ? { onRetry: id => source.retrySubtask!(id) } : {})}
                            />
                          ))}
                      </div>
                    )}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
