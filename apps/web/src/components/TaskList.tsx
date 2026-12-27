import React, { useState } from "react";
import { ChevronDown, ChevronRight, ListTodo, Pencil } from "lucide-react";
import {
  buildProjectHomes,
  canMarkTask,
  renameTaskGroup,
  taskGroups,
  WORK_TASK_STATUS_LABEL,
  WORK_TASK_STATUS_ORDER,
  type BosunDataSource,
  type ProjectHomes,
  type ProjectTicket,
  type SubtaskItem,
  type ThreadId,
  type WorkTask,
  type WorkTaskStatus,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { ChoiceSelect, SearchInput } from "./FormControls.tsx";
import { EmptyState } from "./Primitives.tsx";
import { ChoiceSheet } from "./Sheets.tsx";
import { TaskLine } from "./TaskLine.tsx";
import { GroupDialog, TaskMarks } from "./TaskMarks.tsx";
import { TaskRow, useWorkTasks } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { TicketRow, ticketStart } from "./Tickets.tsx";
import { orchestratableMachines } from "./TaskOrchestratorModal.tsx";
import { useStoredState } from "./useStoredState.ts";
import type { UnsentStart } from "../screens/NewThreadScreen.tsx";
import { machinesInUse, useMachineRoster } from "../state/machine-roster.ts";

const DONE_PAGE = 20;

/** These groups only grow, so they show a page at a time and start closed. */
const isOver = (status: WorkTaskStatus) => status === "done" || status === "ended";

type StatusFilter = "all" | WorkTaskStatus;

const isStatusList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(status => typeof status === "string");

/** Whether a task has every word the user typed in its number, title, pull requests or last words. */
function matches(task: WorkTask, words: readonly string[]): boolean {
  const text = [task.code, task.threadId, task.title, task.latest, task.parentTitle, ...task.pullRequests.map(pr => `#${pr.number}`)]
    .join("\n")
    .toLowerCase();
  return words.every(word => text.includes(word));
}

/** Whether tasks can be dispatched now, and if not, why. */
export function orchestrationReadiness(source: BosunDataSource): { ready: boolean; reason?: string } {
  if (source.connection() !== "connected") return { ready: false, reason: "当前已离线，重新连接后可发起编排。" };
  const machines = machinesInUse(source);
  if (machines.length === 0) {
    return { ready: false, reason: "还没有已连接的机器，请先连接至少一台机器后再编排任务。" };
  }
  if (orchestratableMachines(machines).length === 0) {
    return { ready: false, reason: "当前没有在线且已登记项目的机器，请在机器设置中确认。" };
  }
  return { ready: true };
}

function TaskSection({
  id,
  icon,
  title,
  paged,
  actions,
  tasks,
  collapsible,
  open,
  onToggle,
  children,
}: {
  id: string;
  icon?: React.ReactNode;
  title: string;
  /** Shows a part of a long list first. */
  paged: boolean;
  actions?: React.ReactNode;
  tasks: readonly WorkTask[];
  collapsible: boolean;
  open: boolean;
  onToggle: () => void;
  children: (task: WorkTask) => React.ReactNode;
}) {
  const [limit, setLimit] = useState(DONE_PAGE);
  const shown = paged ? tasks.slice(0, limit) : tasks;
  const heading = (
    <>
      {icon}
      <span className="bosun-task-group__title">{title}</span>
      <span data-testid={`task-group-${id}-count`} className="bosun-task-group__count tabular">
        {tasks.length}
      </span>
    </>
  );

  return (
    <section data-testid={`task-group-${id}`} className="bosun-task-group">
      <div className="bosun-task-group__bar">
        {collapsible ? (
          <button
            type="button"
            data-testid={`task-group-${id}-toggle`}
            className="bosun-task-group__head"
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
            {heading}
          </button>
        ) : (
          <h2 className="bosun-task-group__head">{heading}</h2>
        )}
        {actions}
      </div>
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
          data-testid={`task-group-${id}-more`}
          className="btn btn--ghost btn--sm"
          onClick={() => setLimit(n => n + DONE_PAGE)}
        >
          显示更多（还有 {tasks.length - shown.length} 个）
        </button>
      )}
    </section>
  );
}

interface FilterOption<T extends string> {
  id: T;
  label: string;
  count?: number;
}

/** Narrows the list: a menu with a mouse, a sheet on a phone. */
function FilterSelect<T extends string>({
  desktop,
  label,
  testId,
  value,
  filters,
  onChange,
}: {
  desktop: boolean;
  label: string;
  testId: string;
  value: T;
  filters: readonly FilterOption<T>[];
  onChange: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = (
    <>
      <span className="truncate">{filters.find(f => f.id === value)!.label}</span>
      <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
    </>
  );
  if (desktop) {
    return (
      <ChoiceSelect<T>
        ariaLabel={label}
        testId={testId}
        value={value}
        options={filters.map(f => ({ value: f.id, label: f.count === undefined ? f.label : `${f.label} ${f.count}` }))}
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
        data-testid={`${testId}-btn`}
        className="bosun-ghost-select bosun-ghost-select--touch"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {trigger}
      </button>
      <ChoiceSheet<T>
        open={open}
        title={label}
        testId={testId}
        choices={filters.map(f => ({ id: f.id, label: f.label, ...(f.count === undefined ? {} : { subtitle: `${f.count} 个` }) }))}
        selected={value}
        onSelect={onChange}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** Tasks grouped by state, With `homes` it covers every project and can be narrowed to one. */
export function TaskList({
  source,
  desktop,
  compact = false,
  homes,
  actions,
  renderHits,
  onOpenTarget,
  onOpenThread,
  onOpenSubtask,
  onCreatedUnsent,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  desktop: boolean;
  /** One line for each task, for the list beside a chat. */
  compact?: boolean;
  homes?: ProjectHomes;
  /** Buttons beside the search field. */
  actions?: React.ReactNode;
  /**
   * Draws what a search finds inside the threads. `only` has the threads that the filters leave, if any is set, and
   * `listed` the ones that the list shows already.
   */
  renderHits?: (query: string, only: ReadonlySet<ThreadId> | null, listed: ReadonlySet<ThreadId>) => React.ReactNode;
  onOpenTarget: (target: WorkTaskTarget) => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onCreatedUnsent?: (unsent: UnsentStart) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [machineFilter, setMachineFilter] = useState("all");
  const [collapsed, setCollapsed] = useStoredState<string[]>("bosun.web.task-groups.v1", ["done", "ended"], isStatusList);
  const toggle = (group: string) =>
    setCollapsed(collapsed.includes(group) ? collapsed.filter(g => g !== group) : [...collapsed, group]);
  const tasks = useWorkTasks(source);
  const groups = taskGroups(tasks);
  const [renaming, setRenaming] = useState<string | null>(null);

  const offline = source.connection() !== "connected";
  const machines = source.machines();
  const hasMachines = machinesInUse(source).length > 0;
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
  const inProject = activeProject ? tasks.filter(t => projectOf(t).key === activeProject.key) : tasks;
  // Work of an old enrollment is found under the machine that took over.
  const { replaced } = useMachineRoster(source);
  const machineOf = (id: string | undefined) => (id && replaced.get(id)?.id) ?? id;
  const machineNames = new Map(inProject.flatMap(t => (t.machineId ? [[machineOf(t.machineId)!, replaced.get(t.machineId)?.name ?? t.machineName] as const] : [])));
  const onMachine = machineNames.has(machineFilter) ? machineFilter : "all";
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scoped = inProject.filter(t => (onMachine === "all" || machineOf(t.machineId) === onMachine) && matches(t, words));
  const narrowed = words.length > 0 || onMachine !== "all" || statusFilter !== "all";
  const byStatus = new Map<WorkTaskStatus, WorkTask[]>(WORK_TASK_STATUS_ORDER.map(s => [s, []]));
  for (const task of scoped) byStatus.get(task.status)!.push(task);
  const count = (status: WorkTaskStatus) => byStatus.get(status)!.length;
  const visibleStatuses = WORK_TASK_STATUS_ORDER.filter(
    s => count(s) > 0 && (statusFilter === "all" || statusFilter === s),
  );

  const filtered = onMachine !== "all" || statusFilter !== "all";
  const only = filtered
    ? new Set(inProject.filter(t =>
        !t.ticket && (onMachine === "all" || machineOf(t.machineId) === onMachine) && (statusFilter === "all" || t.status === statusFilter),
      ).map(t => t.threadId))
    : null;
  const listed = new Set(visibleStatuses.flatMap(s => byStatus.get(s)!).map(t => t.ticket?.id ?? t.threadId));
  const hits = words.length > 0 && renderHits?.(query.trim(), only, listed);

  const filters: FilterOption<StatusFilter>[] = [
    { id: "all", label: "全部状态", count: scoped.length },
    ...WORK_TASK_STATUS_ORDER.map(s => ({ id: s, label: WORK_TASK_STATUS_LABEL[s], count: count(s) })),
  ];

  // Tickets of one project share their start, and working it out reads every thread.
  const chats = tasks.some(t => t.ticket) ? (homes ?? buildProjectHomes(machines, source.threads())) : undefined;
  const starts = new Map<ThreadId, ReturnType<typeof ticketStart>>();
  const ticketRow = (task: WorkTask, ticket: ProjectTicket) => {
    const home = chats?.ofChat(task.threadId);
    if (!home) return null;
    const usual = starts.get(task.threadId) ?? ticketStart(source, home);
    starts.set(task.threadId, usual);
    return (
      <TicketRow
        source={source}
        home={home}
        usual={usual}
        ticket={ticket}
        code={task.code}
        line={compact}
        done={task.status === "done"}
        marks={<TaskMarks task={task} source={source} groups={groups} />}
        {...(homes && !activeProject ? { projectName: task.project.name } : {})}
        onOpenThread={onOpenThread}
        {...(onCreatedUnsent ? { onCreatedUnsent } : {})}
      />
    );
  };

  const row = (task: WorkTask) => {
    if (task.ticket) return ticketRow(task, task.ticket);
    const shared = {
      task, groups, source, onOpenTarget, onOpenThread,
      showProject: Boolean(homes) && !activeProject,
      ...(onOpenSubtask ? { onOpenSubtask } : {}),
    };
    return compact ? <TaskLine {...shared} /> : <TaskRow {...shared} showRoute />;
  };
  // The person's own groups come first, each with its tasks in the order of the states.
  const visible = visibleStatuses.flatMap(s => byStatus.get(s)!);
  const inGroup = (group: string) => visible.filter(t => t.group === group);
  const shownGroups = taskGroups(visible);

  return (
    <div className={compact ? "bosun-task-list bosun-task-list--compact" : "bosun-task-list"}>
      {offline && (
        <div data-testid="task-board-offline" className="bosun-task-board__lead">
          已离线。显示的是上次同步的内容，重新连接后更新。
        </div>
      )}

      {tasks.length === 0 && actions && <div className="bosun-task-toolbar">{actions}</div>}
      {tasks.length === 0 ? (
        <EmptyState
          testId="task-board-empty"
          icon={<ListTodo size={24} strokeWidth={1.8} />}
          message={
            !hasMachines
              ? "还没有已连接的机器，连接机器后即可开始。"
              : !offline && !ready
                ? "当前没有在线且已登记项目的机器。"
                : "还没有任务。"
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
                    <span className="bosun-attention-count tabular" aria-label={`${p.needsYou} 个需要处理`}>
                      {p.needsYou}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          <div className="bosun-task-toolbar">
            <SearchInput
              variant={desktop ? "compact" : "mobile"}
              className="bosun-task-search"
              testId="tasks-search"
              clearTestId="tasks-search-clear"
              clearLabel="清空搜索"
              ariaLabel="搜索线程"
              placeholder={renderHits ? "搜索编号、标题和消息" : "搜索编号或标题"}
              value={query}
              onChange={setQuery}
            />
            <FilterSelect desktop={desktop} label="线程状态" testId="tasks-filter" value={statusFilter} filters={filters} onChange={setStatusFilter} />
            {machineNames.size > 1 && (
              <FilterSelect
                desktop={desktop}
                label="机器"
                testId="tasks-machine-filter"
                value={onMachine}
                filters={[{ id: "all", label: "全部机器" }, ...[...machineNames].map(([id, label]) => ({ id, label }))]}
                onChange={setMachineFilter}
              />
            )}
            {actions}
          </div>

          {visibleStatuses.length === 0 && !hits && (
            <EmptyState compact icon={<ListTodo size={24} strokeWidth={1.8} />} message="没有符合条件的线程。" />
          )}
          {shownGroups.map(group => (
            <TaskSection
              key={`own:${group}`}
              id={`own:${group}`}
              title={group}
              paged
              tasks={inGroup(group)}
              collapsible={!narrowed}
              open={narrowed || !collapsed.includes(`own:${group}`)}
              onToggle={() => toggle(`own:${group}`)}
              actions={tasks.some(t => t.group === group && canMarkTask(source, t)) && (
                <button type="button" data-testid={`task-group-rename:${group}`} className="bosun-icon-btn" aria-label={`重命名分组 ${group}`} title="重命名分组" aria-haspopup="dialog" onClick={() => setRenaming(group)}>
                  <Pencil size={14} strokeWidth={1.8} />
                </button>
              )}
            >
              {row}
            </TaskSection>
          ))}
          {visibleStatuses.map(status => {
            const own = byStatus.get(status)!.filter(t => !t.group);
            return own.length > 0 && (
              <TaskSection
                key={status}
                id={status}
                icon={<TaskStatusIcon status={status} size={16} still />}
                title={WORK_TASK_STATUS_LABEL[status]}
                paged={isOver(status)}
                tasks={own}
                collapsible={!narrowed && (compact || isOver(status))}
                open={narrowed || !collapsed.includes(status) || (!compact && !isOver(status))}
                onToggle={() => toggle(status)}
              >
                {row}
              </TaskSection>
            );
          })}
          {hits}
        </>
      )}
      {renaming !== null && (
        <GroupDialog
          title="重命名分组"
          name={renaming}
          groups={[]}
          onSave={name => renameTaskGroup(source, tasks, renaming, name!)}
          onClose={() => setRenaming(null)}
        />
      )}
    </div>
  );
}
