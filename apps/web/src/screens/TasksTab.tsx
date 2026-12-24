import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Clock,
  GitMerge,
  GitPullRequest,
  Globe,
  ListTodo,
  Network,
  Plus,
} from "lucide-react";
import {
  buildWorkTasks,
  formatRelativeTime,
  PULL_REQUEST_STATE_LABEL,
  pullRequestsOpenedIn,
  WORK_TASK_STATUS_LABEL,
  WORK_TASK_STATUS_ORDER,
  workTaskInput,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
  type WorkTask,
  type WorkTaskPullRequest,
  type WorkTaskStatus,
  type WorkTaskTarget,
} from "@bosun/client-core";
import {
  BrowserSharePanel,
  PlanAndDeliveryPanel,
  useWakeListReconciler,
  WakeAndWebhookPanel,
} from "../components/AutomationPanels.tsx";
import { OrchestrationMapView, SharedTaskActions } from "../components/OrchestrationMapView.tsx";
import { EmptyState, SegmentedControl } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { TaskStatusIcon } from "../components/TaskStatusIcon.tsx";
import { orchestratableMachines, TaskOrchestratorModal } from "../components/TaskOrchestratorModal.tsx";

const DONE_PAGE = 20;

/** The overview is the task center. The other views are tools opened from it. */
export type TaskCenterTab = "overview" | "map" | "plans" | "schedules" | "browser";
type StatusFilter = "all" | WorkTaskStatus;

const TOOL_TITLE: Readonly<Record<Exclude<TaskCenterTab, "overview" | "map">, string>> = {
  plans: "计划与交付",
  schedules: "定时与钩子",
  browser: "浏览器共享",
};

const STATUS_DOT: Readonly<Record<WorkTaskStatus, string>> = {
  needs_you: "var(--warning)",
  review: "var(--info-fg)",
  running: "var(--success)",
  todo: "var(--description)",
  done: "var(--fill-strong)",
};

function PullRequestRow({ pr, rowsBelow, active }: { pr: WorkTaskPullRequest; rowsBelow: number; active: boolean }) {
  return (
    <>
      <span
        className={`bosun-pr-connector${active ? " bosun-pr-connector--active" : ""}`}
        style={{ "--rows-below": rowsBelow } as React.CSSProperties}
        aria-hidden="true"
      />
      <a
        href={pr.url}
        target="_blank"
        rel="noreferrer"
        data-testid={`task-pr:${pr.number}`}
        className="bosun-pr-row"
        title={`${pr.repo} #${pr.number}`}
      >
        <span className={`bosun-pr-row__icon${pr.state ? ` bosun-pr-row__icon--${pr.state}` : ""}`}>
          {pr.state === "merged" ? <GitMerge size={14} strokeWidth={2} /> : <GitPullRequest size={14} strokeWidth={2} />}
        </span>
        <span className="tabular bosun-pr-row__number">#{pr.number}</span>
        {pr.state && <span className="truncate">{PULL_REQUEST_STATE_LABEL[pr.state]}</span>}
      </a>
    </>
  );
}

function TaskRow({
  task,
  showProject,
  source,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
}: {
  task: WorkTask;
  showProject: boolean;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}) {
  const { subtask } = task;
  const open = () => {
    if (subtask?.childThreadId && onOpenSubtask) onOpenSubtask(subtask.parentThreadId, subtask);
    else onOpenThread(task.threadId);
  };
  const meta = [showProject ? task.project.name : null, task.machineName, task.parentTitle ? `来自 ${task.parentTitle}` : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div data-testid={`task-row:${task.id}`} className="bosun-task-row">
      <div className="bosun-task-row__thread">
        <TaskStatusIcon status={task.status} />
        <button type="button" data-testid={`task-open:${task.id}`} className="bosun-task-row__link" onClick={open}>
          <span className="bosun-task-row__top">
            <span className="truncate bosun-task-row__title">{task.title}</span>
            {task.note && (
              <span data-testid={`task-status:${task.id}`} className="truncate bosun-task-row__status">
                {task.note}
              </span>
            )}
          </span>
          {task.latest && (
            <span data-testid={`task-latest:${task.id}`} className="truncate bosun-task-row__latest">
              {task.latest}
            </span>
          )}
          <span className="bosun-task-row__meta-line">
            <RuntimeLogo runtime={task.runtime} size={13} />
            <span data-testid={`task-meta:${task.id}`} className="truncate bosun-task-row__meta">
              {meta}
            </span>
            <span className="tabular bosun-task-row__when">{formatRelativeTime(task.updatedAt)}</span>
          </span>
        </button>
        {task.pullRequests.map((pr, index) => (
          <PullRequestRow
            key={pr.url}
            pr={pr}
            rowsBelow={task.pullRequests.length - 1 - index}
            active={task.status === "running" || pr.state === "checks_running"}
          />
        ))}
      </div>

      {task.requests.length > 0 && (
        <div className="bosun-task-requests">
          {task.requests.map(request => (
            <button
              key={request.id}
              type="button"
              data-testid={`task-request:${request.id}`}
              className="bosun-task-request"
              onClick={() => onOpenTarget(request.target)}
            >
              <span className="badge badge--warning">{request.label}</span>
              <span className="truncate bosun-task-request__title">{request.title}</span>
              <ChevronRight size={14} strokeWidth={1.8} />
            </button>
          ))}
        </div>
      )}

      {subtask && (
        <SharedTaskActions
          task={subtask}
          source={source}
          answeredInChild={task.requests.length > 0}
          onOpenThread={onOpenThread}
          {...(onOpenSubtask ? { onOpenSubtask } : {})}
        />
      )}
    </div>
  );
}

/** Reads each session's opened pull requests, again only once that session has changed. */
function useOpenedPullRequests(source: BosunDataSource, threads: readonly ThreadSummary[]) {
  const cache = useRef(new Map<ThreadId, { source: BosunDataSource; updatedAt: number; prs: WorkTaskPullRequest[] }>());
  return useMemo(() => {
    const opened = new Map<ThreadId, WorkTaskPullRequest[]>();
    for (const thread of threads) {
      let entry = cache.current.get(thread.id);
      if (!entry || entry.source !== source || entry.updatedAt !== thread.updatedAt) {
        const snapshot = source.thread(thread.id);
        if (!snapshot) continue;
        entry = { source, updatedAt: thread.updatedAt, prs: pullRequestsOpenedIn(snapshot) };
        cache.current.set(thread.id, entry);
      }
      if (entry.prs.length > 0) opened.set(thread.id, entry.prs);
    }
    return opened;
  }, [source, threads]);
}

function StatusGroup({
  status,
  tasks,
  collapsible,
  children,
}: {
  status: WorkTaskStatus;
  tasks: readonly WorkTask[];
  collapsible: boolean;
  children: (task: WorkTask) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(DONE_PAGE);
  const open = !collapsible || expanded;
  const shown = status === "done" ? tasks.slice(0, limit) : tasks;
  const heading = (
    <>
      <span className="status-dot" style={{ background: STATUS_DOT[status] }} />
      <span className="bosun-task-group__title">{WORK_TASK_STATUS_LABEL[status]}</span>
      <span data-testid={`task-group-${status}-count`} className="bosun-task-group__count tabular">
        {tasks.length}
      </span>
    </>
  );

  return (
    <section data-testid={`task-group-${status}`} className="bosun-task-group">
      {collapsible ? (
        <button
          type="button"
          data-testid={`task-group-${status}-toggle`}
          className="bosun-task-group__head"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {heading}
          {expanded ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
        </button>
      ) : (
        <h2 className="bosun-task-group__head">{heading}</h2>
      )}
      {open && (
        <div className="bosun-task-group__card">
          {shown.map(task => (
            <React.Fragment key={task.id}>{children(task)}</React.Fragment>
          ))}
        </div>
      )}
      {open && shown.length < tasks.length && (
        <button
          type="button"
          data-testid={`task-group-${status}-more`}
          className="btn btn--ghost btn--sm"
          onClick={() => setLimit(n => n + DONE_PAGE)}
        >
          显示更多（还有 {tasks.length - shown.length} 个）
        </button>
      )}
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
  const input = workTaskInput(source);
  const { threads, subtasks, machines, attentionItems, plans, childDecisions, deliveryWatches, wakeJobs } = input;
  useWakeListReconciler(source, wakeJobs ?? []);

  const [view, setView] = useState<TaskCenterTab>(() => requestedTab?.tab ?? "overview");
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);

  useEffect(() => {
    if (requestedTab?.tab) setView(requestedTab.tab);
  }, [requestedTab?.seq, requestedTab?.tab]);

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

  const openedPullRequests = useOpenedPullRequests(source, threads);
  const tasks = useMemo(
    () => buildWorkTasks({ ...input, openedPullRequests }),
    [openedPullRequests, threads, subtasks, machines, attentionItems, plans, childDecisions, deliveryWatches, wakeJobs],
  );

  // Tasks arrive with the ones that need the user first, so projects do too.
  const projects = useMemo(() => {
    const byKey = new Map<string, { key: string; name: string; needsYou: number }>();
    for (const task of tasks) {
      const entry = byKey.get(task.project.key) ?? { key: task.project.key, name: task.project.name, needsYou: 0 };
      if (task.status === "needs_you") entry.needsYou += 1;
      byKey.set(entry.key, entry);
    }
    return [...byKey.values()];
  }, [tasks]);

  const activeProject = projects.find(p => p.key === projectKey) ?? null;
  const scoped = activeProject ? tasks.filter(t => t.project.key === activeProject.key) : tasks;
  const byStatus = new Map<WorkTaskStatus, WorkTask[]>(WORK_TASK_STATUS_ORDER.map(s => [s, []]));
  for (const task of scoped) byStatus.get(task.status)!.push(task);
  const count = (status: WorkTaskStatus) => byStatus.get(status)!.length;
  const visibleStatuses = WORK_TASK_STATUS_ORDER.filter(
    s => count(s) > 0 && (statusFilter === "all" || statusFilter === s),
  );
  const hasDependencies = subtasks.some(s => (s.dependsOn?.length ?? 0) > 0);

  const openTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") onOpenThread(target.threadId, target.itemId);
    else setView(target.type);
  };

  const orchestrator = orchestratorOpen && (
    <TaskOrchestratorModal source={source} onClose={() => setOrchestratorOpen(false)} onCreated={onOpenThread} />
  );

  if (desktop && view === "map") {
    return (
      <div className="bosun-task-shell" data-testid="tasks-desktop-root">
        <OrchestrationMapView
          source={source}
          view="map"
          onViewChange={next => setView(next === "map" ? "map" : "overview")}
          canOrchestrate={canOrchestrate}
          {...(orchestrateDisabledReason ? { orchestrateDisabledReason } : {})}
          onOrchestrate={() => setOrchestratorOpen(true)}
          onOpenThread={onOpenThread}
          {...(onOpenSubtask ? { onOpenSubtask } : {})}
          {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
          {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
        />
        {orchestrator}
      </div>
    );
  }

  const toolView = view === "overview" || view === "map" ? null : view;
  const backButton = (
    <button
      type="button"
      data-testid="task-center-back"
      className="btn btn--ghost btn--sm"
      onClick={() => setView("overview")}
    >
      <ArrowLeft size={14} strokeWidth={1.8} />
      <span>返回总览</span>
    </button>
  );
  const heading = toolView ? TOOL_TITLE[toolView] : "总览";
  const connectAction = hasMachines ? onOpenMachineSettings : (onOpenConnectMachine ?? onOpenMachineSettings);

  const tools = (
    <div className="bosun-overview-tools">
      {desktop && hasDependencies && (
        <button type="button" data-testid="task-center-tab:map" className="bosun-pill-btn" onClick={() => setView("map")}>
          <Network size={13} strokeWidth={1.8} />
          <span>编排图</span>
        </button>
      )}
      <button type="button" data-testid="task-center-tab:plans" className="bosun-pill-btn" onClick={() => setView("plans")}>
        <GitPullRequest size={13} strokeWidth={1.8} />
        <span>{TOOL_TITLE.plans}</span>
      </button>
      <button
        type="button"
        data-testid="task-center-tab:schedules"
        className="bosun-pill-btn"
        onClick={() => setView("schedules")}
      >
        <Clock size={13} strokeWidth={1.8} />
        <span>{TOOL_TITLE.schedules}</span>
      </button>
      <button type="button" data-testid="task-center-tab:browser" className="bosun-pill-btn" onClick={() => setView("browser")}>
        <Globe size={13} strokeWidth={1.8} />
        <span>{TOOL_TITLE.browser}</span>
      </button>
    </div>
  );

  const overview = (
    <>
      {desktop && tools}

      {offline && (
        <div data-testid="task-board-offline" className="bosun-task-board__lead">
          已离线。显示的是上次同步的任务，重新连接后更新。
        </div>
      )}

      {tasks.length === 0 ? (
        <EmptyState
          testId="task-board-empty"
          icon={<ListTodo size={24} strokeWidth={1.8} />}
          message={
            !hasMachines
              ? "还没有已连接的机器，连接机器后即可开始任务。"
              : !offline && eligibleMachineCount === 0
                ? "当前没有在线且已登记项目的机器。"
                : "还没有任务。"
          }
          {...(!canOrchestrate && !offline && connectAction
            ? {
                actionLabel: hasMachines ? "查看机器设置" : "连接机器",
                actionTestId: "tasks-connect-machine-btn",
                onAction: connectAction,
              }
            : {})}
        />
      ) : (
        <>
          {projects.length > 1 && (
            <div className="bosun-overview-projects" role="group" aria-label="项目" data-testid="overview-projects">
              <button
                type="button"
                data-testid="overview-project:all"
                aria-pressed={!activeProject}
                className={`bosun-pill-btn${activeProject ? "" : " bosun-pill-btn--active"}`}
                onClick={() => setProjectKey(null)}
              >
                全部项目
              </button>
              {projects.map(p => (
                <button
                  key={p.key}
                  type="button"
                  data-testid={`overview-project:${p.key}`}
                  aria-pressed={p === activeProject}
                  className={`bosun-pill-btn${p === activeProject ? " bosun-pill-btn--active" : ""}`}
                  onClick={() => setProjectKey(p.key)}
                >
                  <span>{p.name}</span>
                  {p.needsYou > 0 && (
                    <span className="badge badge--warning tabular" aria-label={`${p.needsYou} 个等你处理`}>
                      {p.needsYou}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          <SegmentedControl<StatusFilter>
            size={desktop ? "sm" : "md"}
            label="任务状态"
            scrollable
            touch={!desktop}
            testId="tasks-filter-segments"
            value={statusFilter}
            onChange={setStatusFilter}
            items={[
              { id: "all", label: "全部", count: scoped.length, testId: "tasks-filter:all" },
              ...WORK_TASK_STATUS_ORDER.map(s => ({
                id: s,
                label: WORK_TASK_STATUS_LABEL[s],
                count: count(s),
                testId: `tasks-filter:${s}`,
              })),
            ]}
          />

          {visibleStatuses.length === 0 && (
            <EmptyState compact icon={<ListTodo size={24} strokeWidth={1.8} />} message="没有这个状态的任务。" />
          )}
          {visibleStatuses.map(status => (
            <StatusGroup
              key={status}
              status={status}
              tasks={byStatus.get(status)!}
              collapsible={status === "done" && statusFilter === "all"}
            >
              {task => (
                <TaskRow
                  task={task}
                  showProject={!activeProject}
                  source={source}
                  onOpenTarget={openTarget}
                  onOpenThread={onOpenThread}
                  {...(onOpenSubtask ? { onOpenSubtask } : {})}
                />
              )}
            </StatusGroup>
          ))}
        </>
      )}

      {!desktop && tools}
    </>
  );

  const body = (
    <>
      {!toolView && overview}
      {toolView === "plans" && <PlanAndDeliveryPanel source={source} onOpenThread={onOpenThread} />}
      {toolView === "schedules" && <WakeAndWebhookPanel source={source} onOpenThread={onOpenThread} />}
      {toolView === "browser" && <BrowserSharePanel source={source} onOpenThread={onOpenThread} />}
    </>
  );

  if (desktop) {
    return (
      <div className="bosun-task-shell" data-testid="tasks-desktop-root">
        <div className="bosun-task-board" data-testid="task-board">
          <div className="scroll-body bosun-task-board__scroll" data-testid="task-board-scroll">
            <div className="bosun-task-board__inner">
              <div className="bosun-task-page-title-row">
                <h1 className="bosun-task-page-title">{heading}</h1>
                {toolView ? (
                  backButton
                ) : (
                  <button
                    type="button"
                    data-testid="task-board-orchestrate"
                    className="btn btn--primary btn--sm"
                    disabled={!canOrchestrate}
                    title={orchestrateDisabledReason}
                    onClick={() => setOrchestratorOpen(true)}
                  >
                    <Plus size={14} strokeWidth={2} />
                    <span>编排任务</span>
                  </button>
                )}
              </div>
              {body}
            </div>
          </div>
        </div>
        {orchestrator}
      </div>
    );
  }

  return (
    <div className="bosun-overview-mobile" data-testid="tasks-tab">
      <header className="top-header" style={{ justifyContent: "space-between" }}>
        <h1 className="top-header__title">{heading}</h1>
        {toolView && backButton}
      </header>
      <div className="scroll-body bosun-overview-mobile__scroll">
        <div className="bosun-task-board__inner">{body}</div>
      </div>
    </div>
  );
}
