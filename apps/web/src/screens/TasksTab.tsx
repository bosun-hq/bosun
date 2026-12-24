import React, { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ListTodo, Plus, Server } from "lucide-react";
import {
  formatRelativeTime,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
} from "@bosun/client-core";
import {
  BrowserSharePanel,
  GlobalInboxPanel,
  PlanAndDeliveryPanel,
  WakeAndWebhookPanel,
} from "../components/AutomationPanels.tsx";
import {
  dotBgColor,
  OrchestrationMapView,
  SharedTaskActions,
  subtaskDotTone,
  subtaskStateLabel,
  TaskViewSwitch,
  type TaskBoardViewMode,
} from "../components/OrchestrationMapView.tsx";
import { EmptyState, SegmentedControl, StatusDot } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { orchestratableMachines, TaskOrchestratorModal } from "../components/TaskOrchestratorModal.tsx";
import { isSubtaskAttention, SubtaskCard } from "../components/TimelineCards.tsx";

const ENDED_PAGE = 20;

type TaskFilter = "all" | "attention" | "running" | "finished";
export type TaskCenterTab = TaskBoardViewMode | "inbox" | "plans" | "schedules" | "browser";
type MobileTaskCenterTab = Exclude<TaskCenterTab, "map">;

interface ParentTaskGroup {
  parentThreadId: ThreadId;
  parentThreadTitle: string;
  latestUpdatedAt: number;
  attention: SubtaskItem[];
  running: SubtaskItem[];
  finished: SubtaskItem[];
  all: SubtaskItem[];
}

function DesktopTaskGroup({
  testId,
  title,
  tasks,
  totalCount,
  source,
  threadMachineById,
  onOpenThread,
  onOpenSubtask,
  children,
}: {
  testId: string;
  title: string;
  tasks: readonly SubtaskItem[];
  totalCount?: number;
  source: BosunDataSource;
  threadMachineById: ReadonlyMap<ThreadId, string>;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  children?: React.ReactNode;
}) {
  const count = totalCount ?? tasks.length;
  return (
    <section data-testid={testId} className="bosun-task-group">
      <div className="bosun-task-group__head">
        <span className="bosun-task-group__title">{title}</span>
        <span data-testid={`${testId}-count`} className="bosun-task-group__count tabular">
          {count}
        </span>
      </div>

      {count === 0 ? (
        <div data-testid={`${testId}-empty`} className="bosun-task-group__empty">
          没有任务。
        </div>
      ) : (
        <div className="bosun-task-group__card">
          {tasks.map((task, idx) => {
            const srcMachine = threadMachineById.get(task.parentThreadId);
            const routeText =
              srcMachine && srcMachine !== task.machine
                ? `${srcMachine} → ${task.machine}`
                : task.machine;
            const metaText = [task.runtime, `来自 ${task.parentThreadTitle}`].filter(Boolean).join(" · ");
            const latest = task.currentAction || task.summary;
            const dotTone = subtaskDotTone(task.state);
            const statusText = subtaskStateLabel(task.state);

            return (
              <div
                key={task.id}
                data-testid={`task-row:${task.id}`}
                className={`bosun-task-row${idx > 0 ? " bosun-task-row--sep" : ""}`}
              >
                <div
                  role="link"
                  tabIndex={0}
                  data-testid={`task-open:${task.id}`}
                  className="bosun-task-row__link"
                  onClick={() => onOpenThread(task.parentThreadId)}
                  onKeyDown={e => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpenThread(task.parentThreadId);
                    }
                  }}
                >
                  <div className="bosun-task-row__top">
                    <RuntimeLogo runtime={task.runtime} size={15} />
                    <span className="truncate bosun-task-row__title">{task.title}</span>
                    <span data-testid={`task-status:${task.id}`} className="bosun-task-row__status">
                      <span className="status-dot" style={{ background: dotBgColor(dotTone) }} />
                      <span>{statusText}</span>
                    </span>
                  </div>

                  <div className="bosun-task-row__meta-line">
                    {routeText && (
                      <span data-testid={`task-route:${task.id}`} className="bosun-task-route-pill">
                        {routeText}
                      </span>
                    )}
                    <span data-testid={`task-meta:${task.id}`} className="truncate bosun-task-row__meta">
                      {metaText}
                    </span>
                    <span className="tabular bosun-task-row__when">
                      {formatRelativeTime(task.updatedAt)}
                    </span>
                  </div>

                  {latest && (
                    <div data-testid={`task-latest:${task.id}`} className="truncate bosun-task-row__latest">
                      {latest}
                    </div>
                  )}
                </div>

                <SharedTaskActions
                  task={task}
                  source={source}
                  onOpenThread={onOpenThread}
                  {...(onOpenSubtask ? { onOpenSubtask } : {})}
                />
              </div>
            );
          })}
        </div>
      )}
      {children}
    </section>
  );
}

export function TasksTab({
  source,
  desktop = false,
  requestedTab,
  onOpenThread,
  onOpenSubtask,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  requestedTab?: { tab: TaskCenterTab; seq: number } | null;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const subtasks = source.subtasks();
  const machines = source.machines();
  const threads = source.threads();

  const [taskView, setTaskView] = useState<TaskCenterTab>(() => requestedTab?.tab ?? "list");
  const [showAllEnded, setShowAllEnded] = useState(false);
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);

  useEffect(() => {
    if (requestedTab?.tab) {
      setTaskView(requestedTab.tab);
    }
  }, [requestedTab?.seq, requestedTab?.tab]);

  // Mobile filter state
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const offline = source.connection() !== "connected";
  const hasMachines = machines.length > 0;
  const eligibleMachineCount = orchestratableMachines(machines).length;
  const canOrchestrate = !offline && eligibleMachineCount > 0;
  const orchestrateDisabledReason = offline
    ? "当前已离线，重新连接后可发起编排。"
    : !hasMachines
      ? "还没有已连接的机器，请先连接至少一台机器后再编排任务。"
      : eligibleMachineCount === 0
        ? "当前没有在线且已登记项目的机器，请在机器设置中确认。"
        : undefined;

  const threadMachineById = useMemo(
    () => new Map(threads.map(t => [t.id, t.location.machineName])),
    [threads],
  );

  // Desktop 3-group partitioning (`TaskBoard.tsx`: 待处理 / 执行中 / 已结束)
  const boardGroups = useMemo(() => {
    const pending: SubtaskItem[] = [];
    const active: SubtaskItem[] = [];
    const ended: SubtaskItem[] = [];
    for (const st of subtasks) {
      if (isSubtaskAttention(st)) pending.push(st);
      else if (st.state === "running" || st.state === "queued" || st.state === "paused") active.push(st);
      else ended.push(st);
    }
    return { pending, active, ended };
  }, [subtasks]);

  // Mobile parent-grouped state (preserved intact for `< 900px`)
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
      if (isSubtaskAttention(task)) group.attention.push(task);
      else if (task.state === "running" || task.state === "queued") group.running.push(task);
      else group.finished.push(task);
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

  // ---- DESKTOP `TaskBoard` + `OrchestrationMapView` + P0/P1 Automation Center ----
  if (desktop) {
    const visibleEnded = showAllEnded ? boardGroups.ended : boardGroups.ended.slice(0, ENDED_PAGE);
    const total = boardGroups.pending.length + boardGroups.active.length + boardGroups.ended.length;
    const desktopTabBar = (
      <div className="bosun-task-center-tabs" data-testid="task-center-tabs">
        <SegmentedControl<TaskCenterTab>
          size="sm"
          scrollable
          label="任务中心视图"
          testId="task-center-tab"
          value={taskView}
          onChange={setTaskView}
          items={[
            { id: "list", label: "子任务列表", testId: "task-center-tab:list" },
            { id: "map", label: "编排图", testId: "task-center-tab:map" },
            { id: "inbox", label: "全局收件箱", testId: "task-center-tab:inbox" },
            { id: "plans", label: "计划与交付", testId: "task-center-tab:plans" },
            { id: "schedules", label: "定时与钩子", testId: "task-center-tab:schedules" },
            { id: "browser", label: "浏览器共享", testId: "task-center-tab:browser" },
          ]}
        />
      </div>
    );

    return (
      <div className="bosun-task-shell" data-testid="tasks-desktop-root">
        {taskView === "map" ? (
          <OrchestrationMapView
            source={source}
            view="map"
            onViewChange={v => setTaskView(v)}
            canOrchestrate={canOrchestrate}
            {...(orchestrateDisabledReason ? { orchestrateDisabledReason } : {})}
            onOrchestrate={() => setOrchestratorOpen(true)}
            onOpenThread={onOpenThread}
            {...(onOpenSubtask ? { onOpenSubtask } : {})}
            {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
            {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
          />
        ) : taskView !== "list" ? (
          <div className="bosun-task-board" data-testid="task-board">
            <div className="scroll-body bosun-task-board__scroll" data-testid="task-board-scroll">
              <div className="bosun-task-board__inner">
                <div className="bosun-task-board__header">
                  <div className="bosun-task-page-title-row">
                    <h1 className="bosun-task-page-title">任务中心</h1>
                    <button
                      type="button"
                      data-testid="task-board-orchestrate"
                      className="btn btn--primary btn--sm"
                      style={{ minHeight: 32, padding: "0 12px" }}
                      disabled={!canOrchestrate}
                      title={orchestrateDisabledReason}
                      onClick={() => setOrchestratorOpen(true)}
                    >
                      <Plus size={14} strokeWidth={2} />
                      <span>编排任务</span>
                    </button>
                  </div>
                  {desktopTabBar}
                </div>

                {taskView === "inbox" && <GlobalInboxPanel source={source} onOpenThread={onOpenThread} />}
                {taskView === "plans" && <PlanAndDeliveryPanel source={source} onOpenThread={onOpenThread} />}
                {taskView === "schedules" && <WakeAndWebhookPanel source={source} onOpenThread={onOpenThread} />}
                {taskView === "browser" && <BrowserSharePanel source={source} onOpenThread={onOpenThread} />}
              </div>
            </div>
          </div>
        ) : (
          <div className="bosun-task-board" data-testid="task-board">
            <div className="scroll-body bosun-task-board__scroll" data-testid="task-board-scroll">
              <div className="bosun-task-board__inner">
                <div className="bosun-task-board__header">
                  <div className="bosun-task-page-title-row">
                    <h1 className="bosun-task-page-title">任务</h1>
                    <button
                      type="button"
                      data-testid="task-board-orchestrate"
                      className="btn btn--primary btn--sm"
                      style={{ minHeight: 32, padding: "0 12px" }}
                      disabled={!canOrchestrate}
                      title={orchestrateDisabledReason}
                      onClick={() => setOrchestratorOpen(true)}
                    >
                      <Plus size={14} strokeWidth={2} />
                      <span>编排任务</span>
                    </button>
                    <TaskViewSwitch view="list" onChange={v => setTaskView(v)} />
                  </div>
                  {desktopTabBar}
                  {total > 0 && (
                    <div data-testid="task-board-lead" className="bosun-task-board__lead tabular">
                      {boardGroups.pending.length} 个待处理，{boardGroups.active.length} 个执行中，
                      {boardGroups.ended.length} 个已结束。
                    </div>
                  )}
                </div>

                {offline && (
                  <div data-testid="task-board-offline" style={{ fontSize: 13.5, color: "var(--description)" }}>
                    已离线。显示的是上次同步的任务，重新连接后更新。
                  </div>
                )}

                {total === 0 ? (
                  <div data-testid="task-board-empty" className="bosun-task-empty">
                    <div>
                      {!hasMachines
                        ? "还没有已连接的机器，连接机器后即可发起跨机器任务编排。"
                        : !offline && eligibleMachineCount === 0
                          ? "当前没有在线且已登记项目的机器，暂无法发起编排。"
                          : "还没有跨机器任务。"}
                    </div>
                    {!canOrchestrate && !offline && (!hasMachines ? (onOpenConnectMachine ?? onOpenMachineSettings) : onOpenMachineSettings) && (
                      <button
                        type="button"
                        data-testid="tasks-connect-machine-btn"
                        className="btn btn--secondary btn--sm"
                        style={{ marginTop: 12, minHeight: 32, padding: "0 14px" }}
                        onClick={!hasMachines ? (onOpenConnectMachine ?? onOpenMachineSettings) : onOpenMachineSettings}
                      >
                        {!hasMachines ? "连接机器" : "查看机器设置"}
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <DesktopTaskGroup
                      testId="task-group-pending"
                      title="待处理"
                      tasks={boardGroups.pending}
                      source={source}
                      threadMachineById={threadMachineById}
                      onOpenThread={onOpenThread}
                      {...(onOpenSubtask ? { onOpenSubtask } : {})}
                    />
                    <DesktopTaskGroup
                      testId="task-group-active"
                      title="执行中"
                      tasks={boardGroups.active}
                      source={source}
                      threadMachineById={threadMachineById}
                      onOpenThread={onOpenThread}
                      {...(onOpenSubtask ? { onOpenSubtask } : {})}
                    />
                    <DesktopTaskGroup
                      testId="task-group-ended"
                      title="已结束"
                      tasks={visibleEnded}
                      totalCount={boardGroups.ended.length}
                      source={source}
                      threadMachineById={threadMachineById}
                      onOpenThread={onOpenThread}
                      {...(onOpenSubtask ? { onOpenSubtask } : {})}
                    >
                      {!showAllEnded && boardGroups.ended.length > ENDED_PAGE && (
                        <div style={{ paddingTop: 6 }}>
                          <button
                            type="button"
                            data-testid="task-group-ended-more"
                            className="btn btn--ghost btn--sm"
                            onClick={() => setShowAllEnded(true)}
                          >
                            显示更多（还有 {boardGroups.ended.length - ENDED_PAGE} 个）
                          </button>
                        </div>
                      )}
                    </DesktopTaskGroup>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {orchestratorOpen && (
          <TaskOrchestratorModal
            source={source}
            onClose={() => setOrchestratorOpen(false)}
            onCreated={onOpenThread}
          />
        )}
      </div>
    );
  }

  // ---- MOBILE `TasksTab` (`< 900px`) ----
  const mobileTaskView: MobileTaskCenterTab = taskView === "map" ? "list" : taskView;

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
          <div className="bosun-task-center-tabs" data-testid="mobile-task-center-tabs">
            <SegmentedControl<MobileTaskCenterTab>
              size="sm"
              scrollable
              touch
              label="任务中心视图"
              testId="task-center-tab"
              value={mobileTaskView}
              onChange={setTaskView}
              items={[
                { id: "list", label: "子任务", testId: "task-center-tab:list" },
                { id: "inbox", label: "收件箱", testId: "task-center-tab:inbox" },
                { id: "plans", label: "计划与交付", testId: "task-center-tab:plans" },
                { id: "schedules", label: "定时与钩子", testId: "task-center-tab:schedules" },
                { id: "browser", label: "浏览器共享", testId: "task-center-tab:browser" },
              ]}
            />
          </div>

          {mobileTaskView === "inbox" ? (
            <GlobalInboxPanel source={source} onOpenThread={onOpenThread} />
          ) : mobileTaskView === "plans" ? (
            <PlanAndDeliveryPanel source={source} onOpenThread={onOpenThread} />
          ) : mobileTaskView === "schedules" ? (
            <WakeAndWebhookPanel source={source} onOpenThread={onOpenThread} />
          ) : mobileTaskView === "browser" ? (
            <BrowserSharePanel source={source} onOpenThread={onOpenThread} />
          ) : (
            <>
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

          <SegmentedControl
            label="任务筛选"
            scrollable
            touch
            testId="tasks-filter-segments"
            value={filter}
            onChange={setFilter}
            items={[
              { id: "all", label: "全部", count: counts.all },
              { id: "attention", label: "需处理", count: counts.attention },
              { id: "running", label: "执行中", count: counts.running },
              { id: "finished", label: "已结束", count: counts.finished },
            ]}
          />

          {visibleGroups.length === 0 ? (
            <EmptyState
              icon={<ListTodo size={24} strokeWidth={1.8} />}
              message={
                !hasMachines
                  ? "还没有已连接的机器，连接机器后即可查看或发起跨机器任务。"
                  : subtasks.length === 0
                    ? "当前没有跨线程派发的子任务。"
                    : "当前筛选条件下没有匹配的子任务。"
              }
              {...(!hasMachines && (onOpenConnectMachine || onOpenMachineSettings)
                ? {
                    actionLabel: "连接机器",
                    actionTestId: "tasks-connect-machine-btn",
                    onAction: onOpenConnectMachine ?? onOpenMachineSettings,
                  }
                : {})}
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

                  <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
                    {shownDirect.map(task => (
                      <SubtaskCard
                        key={task.id}
                        item={task}
                        onOpenThread={onOpenThread}
                        {...(onOpenSubtask ? { onOpenSubtask } : {})}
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
                              {...(onOpenSubtask ? { onOpenSubtask } : {})}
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
