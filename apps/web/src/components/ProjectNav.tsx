import React from "react";
import { Folder, Pin, PinOff } from "lucide-react";
import type { BosunDataSource, ProjectHome, ProjectHomes, WorkTask } from "@bosun/client-core";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";

export interface ProjectActivity {
  needsYou: number;
  running: number;
}

/** Counts, for each project, the tasks that wait for the user and the ones that run. */
export function projectActivity(tasks: readonly WorkTask[], homes: ProjectHomes): Map<string, ProjectActivity> {
  const byKey = new Map<string, ProjectActivity>();
  for (const task of tasks) {
    if (task.status !== "needs_you" && task.status !== "running") continue;
    const home = task.incoming ? homes.ofLocation(task.incoming.location) : homes.ofThread(task.subtask?.parentThreadId ?? task.threadId);
    if (!home) continue;
    const entry = byKey.get(home.key) ?? { needsYou: 0, running: 0 };
    if (task.status === "needs_you") entry.needsYou += 1;
    else entry.running += 1;
    byKey.set(home.key, entry);
  }
  return byKey;
}

export function ProjectRow({
  home,
  activity,
  selected = false,
  source,
  onOpen,
}: {
  home: ProjectHome;
  activity: ProjectActivity | undefined;
  selected?: boolean;
  source: BosunDataSource;
  onOpen: () => void;
}) {
  const { chat } = home;
  return (
    <div className={`bosun-project-row${selected ? " bosun-project-row--active" : ""}`}>
      <button
        type="button"
        data-testid={`project-row:${home.key}`}
        className="bosun-project-row__open"
        aria-current={selected ? "page" : undefined}
        onClick={onOpen}
      >
        <Folder size={16} strokeWidth={1.8} />
        <span className="truncate">{home.name}</span>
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
        <button
          type="button"
          data-testid={`project-pin:${home.key}`}
          className="bosun-project-row__pin"
          aria-label={home.pinned ? `取消置顶 ${home.name}` : `置顶 ${home.name}`}
          title={home.pinned ? "取消置顶" : "置顶"}
          onClick={() => void source.setThreadPinned!(chat.id, !home.pinned)}
        >
          {home.pinned ? <PinOff size={14} strokeWidth={1.8} /> : <Pin size={14} strokeWidth={1.8} />}
        </button>
      )}
    </div>
  );
}
