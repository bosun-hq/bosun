import React, { useState } from "react";
import { ChevronDown, ChevronRight, ListTodo } from "lucide-react";
import {
  WORK_TASK_STATUS_LABEL,
  WORK_TASK_STATUS_ORDER,
  type BosunDataSource,
  type ProjectHomes,
  type SubtaskItem,
  type ThreadId,
  type WorkTask,
  type WorkTaskStatus,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { ChoiceSelect } from "./FormControls.tsx";
import { EmptyState } from "./Primitives.tsx";
import { ChoiceSheet } from "./Sheets.tsx";
import { TaskRow, useWorkTasks } from "./TaskRow.tsx";
import { orchestratableMachines } from "./TaskOrchestratorModal.tsx";
import type { UnsentStart } from "../screens/NewThreadScreen.tsx";

const DONE_PAGE = 20;

type StatusFilter = "all" | WorkTaskStatus;

const STATUS_DOT: Readonly<Record<WorkTaskStatus, string>> = {
  needs_you: "var(--warning)",
  review: "var(--info-fg)",
  running: "var(--success)",
  todo: "var(--description)",
  done: "var(--fill-strong)",
};

/** Whether tasks can be dispatched now, and if not, why. */
export function orchestrationReadiness(source: BosunDataSource): { ready: boolean; reason?: string } {
  if (source.connection() !== "connected") return { ready: false, reason: "当前已离线，重新连接后可发起编排。" };
  const machines = source.machines();
  if (machines.length === 0) {
    return { ready: false, reason: "还没有已连接的机器，请先连接至少一台机器后再编排任务。" };
  }
  if (orchestratableMachines(machines).length === 0) {
    return { ready: false, reason: "当前没有在线且已登记项目的机器，请在机器设置中确认。" };
  }
  return { ready: true };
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

interface StatusOption {
  id: StatusFilter;
  label: string;
  count: number;
}

/** Narrows the list to one state: a menu with a mouse, a sheet on a phone. */
function StatusSelect({
  desktop,
  value,
  filters,
  onChange,
}: {
  desktop: boolean;
  value: StatusFilter;
  filters: readonly StatusOption[];
  onChange: (value: StatusFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = (
    <>
      <span>{filters.find(f => f.id === value)!.label}</span>
      <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
    </>
  );
  if (desktop) {
    return (
      <ChoiceSelect<StatusFilter>
        ariaLabel="线程状态"
        testId="tasks-filter"
        value={value}
        options={filters.map(f => ({ value: f.id, label: `${f.label} ${f.count}` }))}
        onChange={onChange}
        trigger={trigger}
        triggerClassName="bosun-ghost-select"
      />
    );
  }
  return (
    <>
      <button
        type="button"
        data-testid="tasks-filter-btn"
        className="bosun-ghost-select bosun-ghost-select--touch"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {trigger}
      </button>
      <ChoiceSheet<StatusFilter>
        open={open}
        title="线程状态"
        testId="tasks-filter"
        choices={filters.map(f => ({ id: f.id, label: f.label, subtitle: `${f.count} 个` }))}
        selected={value}
        onSelect={onChange}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** Tasks grouped by state. With `homes` it covers every project and can be narrowed to one. */
export function TaskList({
  source,
  desktop,
  homes,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
  onCreatedUnsent,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  desktop: boolean;
  homes?: ProjectHomes;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onCreatedUnsent?: (unsent: UnsentStart) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const tasks = useWorkTasks(source);

  const offline = source.connection() !== "connected";
  const machines = source.machines();
  const hasMachines = machines.length > 0;
  const { ready } = orchestrationReadiness(source);
  const connectAction = hasMachines ? onOpenMachineSettings : (onOpenConnectMachine ?? onOpenMachineSettings);

  const projectOf = (task: WorkTask) =>
    (task.incoming ? homes?.ofLocation(task.incoming.location) : undefined) ??
    homes?.ofThread(task.subtask?.parentThreadId ?? task.threadId) ?? task.project;
  // Tasks arrive with the ones that need the user first, so projects do too.
  const projects = new Map<string, { key: string; name: string; needsYou: number }>();
  if (homes) {
    for (const task of tasks) {
      const { key, name } = projectOf(task);
      const entry = projects.get(key) ?? { key, name, needsYou: 0 };
      if (task.status === "needs_you") entry.needsYou += 1;
      projects.set(key, entry);
    }
  }

  const activeProject = projectKey ? projects.get(projectKey) : undefined;
  const scoped = activeProject ? tasks.filter(t => projectOf(t).key === activeProject.key) : tasks;
  const byStatus = new Map<WorkTaskStatus, WorkTask[]>(WORK_TASK_STATUS_ORDER.map(s => [s, []]));
  for (const task of scoped) byStatus.get(task.status)!.push(task);
  const count = (status: WorkTaskStatus) => byStatus.get(status)!.length;
  const visibleStatuses = WORK_TASK_STATUS_ORDER.filter(
    s => count(s) > 0 && (statusFilter === "all" || statusFilter === s),
  );

  const filters: StatusOption[] = [
    { id: "all", label: "全部状态", count: scoped.length },
    ...WORK_TASK_STATUS_ORDER.map(s => ({ id: s, label: WORK_TASK_STATUS_LABEL[s], count: count(s) })),
  ];

  return (
    <>
      {offline && (
        <div data-testid="task-board-offline" className="bosun-task-board__lead">
          已离线。显示的是上次同步的内容，重新连接后更新。
        </div>
      )}

      {tasks.length === 0 ? (
        <EmptyState
          testId="task-board-empty"
          icon={<ListTodo size={24} strokeWidth={1.8} />}
          message={
            !hasMachines
              ? "还没有已连接的机器，连接机器后即可开始。"
              : !offline && !ready
                ? "当前没有在线且已登记项目的机器。"
                : "还没有线程。"
          }
          {...(!ready && !offline && connectAction
            ? {
                actionLabel: hasMachines ? "查看机器设置" : "连接机器",
                actionTestId: "tasks-connect-machine-btn",
                onAction: connectAction,
              }
            : {})}
        />
      ) : (
        <>
          {projects.size > 1 && (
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
              {[...projects.values()].map(p => (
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
                    <span className="bosun-attention-count tabular" aria-label={`${p.needsYou} 个等你处理`}>
                      {p.needsYou}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          <div className="bosun-task-filter">
            <span className="tabular">{filters.find(f => f.id === statusFilter)!.count} 个线程</span>
            <StatusSelect desktop={desktop} value={statusFilter} filters={filters} onChange={setStatusFilter} />
          </div>

          {visibleStatuses.length === 0 && (
            <EmptyState compact icon={<ListTodo size={24} strokeWidth={1.8} />} message="没有这个状态的线程。" />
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
                  showProject={Boolean(homes) && !activeProject}
                  source={source}
                  onOpenTarget={onOpenTarget}
                  onOpenThread={onOpenThread}
                  {...(onOpenSubtask ? { onOpenSubtask } : {})}
                  {...(onCreatedUnsent ? { onCreatedUnsent } : {})}
                />
              )}
            </StatusGroup>
          ))}
        </>
      )}
    </>
  );
}
