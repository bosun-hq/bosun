import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FolderPlus, MessageSquare, Pin, Plus } from "lucide-react";
import {
  buildWorkTasks,
  workTaskInput,
  formatRelativeTime,
  type AttentionItem,
  type BosunDataSource,
  type ProjectHome,
  type ProjectHomes,
  type RuntimeLabel,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";
import { ReplacementQuestion } from "../components/ReplacementQuestion.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";
import { MoreThreadsLoading, ThreadListState, useLoadPhase } from "../components/Loading.tsx";
import { isPutAside, threadTaskStatus, waitingByProject, waitingOf } from "../components/sidebar-model.ts";
import { projectActivity, ProjectRow } from "../components/ProjectNav.tsx";
import { SearchInput } from "../components/FormControls.tsx";
import { useContextMenu } from "../components/Menu.tsx";
import { MenuSheet } from "../components/MenuSheet.tsx";
import { useThreadMenu } from "../components/ThreadMenu.tsx";
import { EmptyState, StatusDot } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { TaskStatusIcon } from "../components/TaskStatusIcon.tsx";
import { ThreadLimitMark } from "../components/UsageLimits.tsx";

/** What the user chose on the list. It outlives the list, which is gone while a session is open. */
export interface ThreadListView {
  /** The project whose sessions show. Null shows all. */
  project: string | null;
  /** Only the archived sessions show. */
  archived?: boolean;
  collapsed: readonly string[];
}

export const DEFAULT_THREAD_LIST_VIEW: ThreadListView = { project: null, collapsed: [] };

const REQUEST_LABEL: Readonly<Record<AttentionItem["kind"], string>> = {
  approval: "待审批",
  question: "待回答",
  plan: "待确认计划",
  secret: "待填密钥",
  task_request: "待接受任务",
  stage: "待确认阶段",
};

/** One row of the list. A session that waits for the user brings the requests it waits with. */
interface Row {
  key: string;
  testId: string;
  threadId: ThreadId;
  title: string;
  preview: string;
  project: string;
  runtime: RuntimeLabel;
  thread?: ThreadSummary;
  requests: readonly AttentionItem[];
}

function threadRow(thread: ThreadSummary, requests: readonly AttentionItem[] = []): Row {
  return {
    key: thread.id,
    testId: `thread-row:${thread.id}`,
    threadId: thread.id,
    title: thread.title,
    preview: requests[0]?.title ?? thread.lastPreview ?? "",
    project: thread.location.project,
    runtime: thread.location.runtime,
    thread,
    requests,
  };
}

/** A row of a thread. A long press opens the thread's menu. */
function ThreadListRow({ thread, ...props }: { thread: ThreadSummary; row: Row; active: boolean; onOpen: () => void }) {
  const { on, menu } = useContextMenu({
    label: `${thread.title} 的更多操作`,
    items: useThreadMenu({ thread }),
    render: menu => <MenuSheet title={thread.title} testId="thread-actions-sheet" {...menu} />,
  });
  return <><ListRow {...props} on={on} />{menu}</>;
}

function ListRow({ row, active, onOpen, on }: { row: Row; active: boolean; onOpen: () => void; on?: ReturnType<typeof useContextMenu>["on"] }) {
  const { thread, requests } = row;
  const waiting = Math.max(requests.length, thread?.waiting.length ?? 0);
  const kind = requests[0]?.kind ?? thread?.waiting[0];
  const pr = thread?.pullRequest;
  return (
    <button
      type="button"
      data-testid={row.testId}
      className={`bosun-home-row${active ? " bosun-home-row--active" : ""}`}
      onClick={onOpen}
      {...on}
    >
      <span className="bosun-home-row__main">
        <span className="bosun-home-row__top">
          <span className="bosun-home-row__title">
            <span className="truncate">{row.title}</span>
            {thread?.pinned && (
              <span data-testid={`thread-pinned:${thread.id}`} role="img" aria-label="已置顶">
                <Pin size={12} strokeWidth={1.8} />
              </span>
            )}
            {pr && (
              <span className={`bosun-home-row__pr tabular${pr.state === "checks_failed" ? " bosun-home-row__pr--failed" : ""}`}>
                #{pr.number}
              </span>
            )}
          </span>
          <span className="bosun-home-row__state">
            {waiting > 0 && kind ? (
              <>
                <StatusDot tone="warning" />
                <span>{waiting > 1 ? `${waiting} 项请求` : REQUEST_LABEL[kind]}</span>
              </>
            ) : thread?.running ? (
              <TaskStatusIcon status="running" size={14} />
            ) : thread?.usagePause ? (
              <ThreadLimitMark thread={thread} subtasks={[]} />
            ) : (
              thread && <span className="tabular">{formatRelativeTime(thread.updatedAt)}</span>
            )}
            {thread && thread.unread > 0 && (
              <span data-testid={`thread-unread:${thread.id}`} className="bosun-home-row__unread">
                <StatusDot tone="info" />
                <span className="sr-only">{thread.unread} 未读</span>
              </span>
            )}
          </span>
        </span>
        {/* The project always shows. The preview takes the width that is left. */}
        <span className="bosun-home-row__sub">
          <RuntimeLogo runtime={row.runtime} size={12} />
          <span className="bosun-home-row__project truncate">{row.project}</span>
          {row.preview && <span className="bosun-home-row__preview truncate">{row.preview}</span>}
        </span>
      </span>
      <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}

export function ThreadsTab({
  source,
  homes,
  view,
  onViewChange,
  onOpenProject,
  onNewProject,
  activeThreadId,
  onSelectThread,
  onNewThread,
  onOpenSearch,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  view: ThreadListView;
  onViewChange: (view: ThreadListView) => void;
  onOpenProject: (key: string) => void;
  onNewProject: () => void;
  activeThreadId: ThreadId | null;
  onSelectThread: (threadId: ThreadId, focusItemId?: string) => void;
  onNewThread: () => void;
  onOpenSearch?: () => void;
}) {
  const [query, setQuery] = useState("");

  const showArchived = view.archived === true;
  const connection = source.connection();
  const connecting = connection === "connecting" || connection === "reconnecting";
  const lost = useLoadPhase(connecting) === "slow" || connection === "offline";
  const threads = source.threads().filter(t => !t.parentThreadId && !homes.ofChat(t.id));
  const { replaced } = useMachineRoster(source);
  const archivedCount = threads.filter(t => t.archived).length;
  useEffect(() => {
    if (showArchived && archivedCount === 0) onViewChange({ ...view, archived: false });
  }, [showArchived, archivedCount]);
  const activity = projectActivity(buildWorkTasks(workTaskInput(source)), homes, waitingByProject(waitingOf(source), homes, source.incomingTasks?.()));

  const needle = query.trim().toLowerCase();
  const project = showArchived || !view.project ? undefined : homes.byKey.get(view.project);
  const inProject = (home: ProjectHome | undefined) => !project || home?.key === project.key;
  const matches = (...texts: (string | undefined)[]) => !needle || texts.some(t => t?.toLowerCase().includes(needle));

  const shown = threads
    .filter(t => Boolean(t.archived) === showArchived && inProject(homes.ofThread(t.id)))
    .filter(t => matches(t.title, t.location.project, t.location.machineName, t.location.branch, t.lastPreview))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  // Everything one session waits with is one row. A task from another machine has no session yet, so it has its own.
  const requests = new Map<string, AttentionItem[]>();
  for (const item of showArchived ? [] : source.attentionItems()) {
    const key = item.kind === "task_request" ? item.id : item.threadId;
    requests.set(key, [...(requests.get(key) ?? []), item]);
  }
  const listed = new Map(shown.map(t => [t.id, t]));
  const known = new Set(threads.map(t => t.id));
  const incoming = new Map((source.incomingTasks?.() ?? []).map(t => [t.requestId, t]));
  const needsYou: Row[] = [];
  for (const [key, items] of requests) {
    const first = items[0]!;
    const thread = listed.get(key);
    if (thread) {
      needsYou.push(threadRow(thread, items));
      continue;
    }
    if (known.has(key)) continue;
    // The main chat of a project, a subtask, or a task to accept: none of them is a row of its own elsewhere.
    const task = first.kind === "task_request" ? incoming.get(first.itemId) : undefined;
    const home = task ? homes.ofLocation(task.location) : homes.ofThread(first.threadId);
    const name = home?.name ?? first.machineName;
    if (!inProject(home) || !matches(first.threadTitle, name, ...items.map(i => i.title))) continue;
    needsYou.push({
      key,
      testId: `attention-item:${first.itemId}`,
      threadId: first.threadId,
      title: first.threadTitle,
      preview: first.title,
      project: name,
      runtime: first.runtime,
      requests: items,
    });
  }
  const waits = (t: ThreadSummary) => requests.has(t.id);

  const later = (t: ThreadSummary) => isPutAside(t, threadTaskStatus(t));
  const rest = shown.filter(t => !waits(t) && !later(t));
  /** From before its machine was set up again, and not in a project, as in the sidebar. */
  const past = (t: ThreadSummary) => t.location.workspaceMode === "scratch" && replaced.has(t.location.machineId);
  const projects = showArchived ? [] : homes.list.filter(h => inProject(h) && matches(h.name));
  const rows = (list: readonly ThreadSummary[]) => list.map(t => threadRow(t));
  const groups: { key: string; name: string; projects: readonly ProjectHome[]; rows: readonly Row[] }[] = showArchived
    ? [{ key: "archived", name: "已归档", projects: [], rows: rows(shown) }]
    : [
        { key: "needs_you", name: "等你处理", projects: [], rows: needsYou },
        { key: "pinned", name: "置顶", projects: projects.filter(h => h.pinned), rows: rows(rest.filter(t => t.pinned)) },
        { key: "running", name: "进行中", projects: [], rows: rows(rest.filter(t => !t.pinned && t.running)) },
        { key: "projects", name: "项目", projects: projects.filter(h => !h.pinned), rows: [] },
        { key: "sessions", name: "最近", projects: [], rows: rows(rest.filter(t => !t.pinned && !t.running && !past(t))) },
        { key: "history", name: "历史会话", projects: [], rows: rows(rest.filter(t => !t.pinned && !t.running && past(t))) },
        { key: "todo", name: "待做", projects: [], rows: rows(shown.filter(t => !waits(t) && later(t))) },
      ];
  const filled = groups.filter(g => g.projects.length + g.rows.length > 0);

  const pick = (key: string | null) => onViewChange({ ...view, project: key, archived: false });
  const toggle = (key: string) =>
    onViewChange({
      ...view,
      collapsed: view.collapsed.includes(key) ? view.collapsed.filter(k => k !== key) : [...view.collapsed, key],
    });

  return (
    <div className="bosun-home" data-testid="threads-tab">
      <header className="bosun-home__header">
        <h1>
          对话
          <StatusDot
            tone={connection === "connected" ? "success" : connecting ? "warning" : "neutral"}
            pulse={connecting}
            label={connection === "connected" ? "已连接" : connecting ? "连接中" : "离线"}
          />
        </h1>
        <div className="bosun-float bosun-home__actions">
          <button type="button" data-testid="new-project-btn" aria-label="新建项目" onClick={onNewProject}>
            <FolderPlus size={20} strokeWidth={1.8} />
          </button>
          <button type="button" data-testid="new-thread-btn" aria-label="新建对话" onClick={onNewThread}>
            <Plus size={22} strokeWidth={1.8} />
          </button>
        </div>
      </header>
      {lost && <p className="bosun-home__lost" role="status" data-testid="server-lost">{connecting ? "连不上服务器，正在重试…" : "连不上服务器"}</p>}

      {(homes.list.length > 0 || archivedCount > 0 || showArchived) && (
        <div className="bosun-home__chips" role="group" aria-label="筛选对话">
          <button type="button" aria-pressed={!project && !showArchived} data-testid="home-filter:all" onClick={() => pick(null)}>
            全部
          </button>
          {homes.list.map(home => (
            <button
              key={home.key}
              type="button"
              aria-pressed={project?.key === home.key}
              data-testid={`home-filter:${home.key}`}
              onClick={() => pick(home.key)}
            >
              {(activity.get(home.key)?.needsYou ?? 0) > 0 && <StatusDot tone="warning" />}
              <span className="truncate">{home.name}</span>
            </button>
          ))}
          {(archivedCount > 0 || showArchived) && (
            <button
              type="button"
              aria-pressed={showArchived}
              data-testid="toggle-archived-threads"
              onClick={() => onViewChange({ ...view, archived: !showArchived })}
            >
              已归档 ({archivedCount})
            </button>
          )}
        </div>
      )}

      <div className="scroll-body bosun-home__scroll">
        <ReplacementQuestion source={source} />
        {filled.length > 0 && <MoreThreadsLoading source={source} />}
        {filled.length === 0 ? (
          <ThreadListState
            source={source}
            empty={
              <EmptyState
                icon={<MessageSquare size={24} strokeWidth={1.8} />}
                message={needle ? "没有匹配的对话记录。" : showArchived ? "没有已归档的对话。" : "还没有进行中的对话。"}
                {...(showArchived
                  ? { actionLabel: "返回活跃对话", onAction: () => onViewChange({ ...view, archived: false }) }
                  : { actionLabel: "新建对话", onAction: onNewThread })}
              />
            }
          />
        ) : (
          filled.map(group => {
            // A search shows what it finds, also in a group that is closed.
            const open = Boolean(needle) || !view.collapsed.includes(group.key);
            return (
              <section key={group.key} data-testid={group.key === "needs_you" ? "attention-section" : `thread-section:${group.key}`}>
                <h2>
                  <button type="button" className="bosun-home__group" aria-expanded={open} onClick={() => toggle(group.key)}>
                    <span>{group.name}</span>
                    {!open && <span className="tabular">{group.projects.length + group.rows.length}</span>}
                    <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </h2>
                {open && (
                  <div className="bosun-home__rows">
                    {group.projects.map(home => (
                      <ProjectRow
                        key={home.key}
                        home={home}
                        activity={activity.get(home.key)}
                        source={source}
                        onOpen={() => onOpenProject(home.key)}
                      />
                    ))}
                    {group.rows.map(row => {
                      const props = { row, active: row.threadId === activeThreadId, onOpen: () => onSelectThread(row.threadId, row.requests[0]?.itemId) };
                      return row.thread ? <ThreadListRow key={row.key} thread={row.thread} {...props} /> : <ListRow key={row.key} {...props} />;
                    })}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>

      <div className="bosun-home__search">
        <SearchInput
          variant="mobile"
          testId="thread-search"
          clearTestId="thread-search-clear"
          clearLabel="清空搜索"
          ariaLabel={showArchived ? "筛选已归档对话" : "筛选当前对话"}
          placeholder="搜索"
          value={query}
          onChange={setQuery}
          {...(onOpenSearch
            ? {
                trailing: (
                  <button
                    type="button"
                    className="bosun-home__global"
                    data-testid="mobile-search-btn"
                    aria-label="打开全局搜索与命令"
                    onClick={onOpenSearch}
                  >
                    全局
                  </button>
                ),
              }
            : {})}
        />
      </div>
    </div>
  );
}
