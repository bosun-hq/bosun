import React from "react";
import { Folder, Pin, PinOff } from "lucide-react";
import type { BosunDataSource, ProjectHome, ProjectHomes, WorkTask } from "@bosun/client-core";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { ActionButton } from "./kit.tsx";

export interface ProjectActivity {
  needsYou: number;
  running: number;
}

/** Counts, for each project, what waits for the user and the tasks that run. */
export function projectActivity(tasks: readonly WorkTask[], homes: ProjectHomes, waiting: ReadonlyMap<string, number>): Map<string, ProjectActivity> {
  const byKey = new Map<string, ProjectActivity>([...waiting].map(([key, needsYou]) => [key, { needsYou, running: 0 }]));
  for (const task of tasks) {
    if (task.status !== "running") continue;
    const home = task.incoming ? homes.ofLocation(task.incoming.location) : homes.ofThread(task.subtask?.parentThreadId ?? task.threadId);
    if (!home) continue;
    const entry = byKey.get(home.key) ?? { needsYou: 0, running: 0 };
    entry.running += 1;
    byKey.set(home.key, entry);
  }
  return byKey;
}

export function ProjectRow({
  home,
  activity,
  selected = false,
  source,
  nested = false,
  onOpen,
}: {
  home: ProjectHome;
  activity: ProjectActivity | undefined;
  selected?: boolean;
  source: BosunDataSource;
  /** Under its own heading, which already shows the name. */
  nested?: boolean;
  onOpen: () => void;
}) {
  const { chat } = home;
  return (
    <div className={`bosun-project-row${nested ? " bosun-project-row--nested" : ""}${selected ? " bosun-project-row--active" : ""}`}>
      <button
        type="button"
        data-testid={`project-row:${home.key}`}
        className="bosun-project-row__open"
        aria-label={nested ? `打开项目 ${home.name}` : undefined}
        aria-current={selected ? "page" : undefined}
        onClick={onOpen}
      >
        <Folder size={nested ? 14 : 16} strokeWidth={1.8} />
        <span className="truncate">{nested ? "项目主页" : home.name}</span>
        {activity && activity.needsYou > 0 ? (
          <span className="bosun-attention-count tabular" aria-label={`${activity.needsYou} 个等你处理`}>
            {activity.needsYou}
          </span>
        ) : activity && activity.running > 0 ? (
          <TaskStatusIcon status="running" size={14} />
        ) : chat && chat.unread > 0 ? (
          <span className="status-dot" style={{ background: "var(--info-fg)" }} aria-label="有新消息" />
        ) : null}
      </button>
      {chat && source.setThreadPinned && (
        <ActionButton
          type="button"
          data-testid={`project-pin:${home.key}`}
          className="bosun-project-row__pin"
          aria-label={home.pinned ? `取消置顶 ${home.name}` : `置顶 ${home.name}`}
          title={home.pinned ? "取消置顶" : "置顶"}
          onClick={() => source.setThreadPinned!(chat.id, !home.pinned)}
        >
          {home.pinned ? <PinOff size={14} strokeWidth={1.8} /> : <Pin size={14} strokeWidth={1.8} />}
        </ActionButton>
      )}
    </div>
  );
}

/** The first line under a project in the sidebar: its page, with the main chat, tasks and context. */
export function ProjectGroupEntry(props: Parameters<typeof ProjectRow>[0]) {
  return <ProjectRow {...props} nested />;
}
