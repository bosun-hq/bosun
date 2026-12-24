import React, { useEffect, useState } from "react";
import { ArrowLeft, Clock, GitPullRequest, Globe } from "lucide-react";
import {
  buildProjectHomes,
  projectSource,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type WorkTaskTarget,
} from "@bosun/client-core";
import {
  BrowserSharePanel,
  PlanAndDeliveryPanel,
  useWakeListReconciler,
  WakeAndWebhookPanel,
} from "../components/AutomationPanels.tsx";
import { TaskList } from "../components/TaskList.tsx";

/** What a project page also shows. The overview offers these only for sessions that belong to no project. */
export type ProjectTool = "plans" | "schedules" | "browser";

export const PROJECT_TOOL_TITLE: Readonly<Record<ProjectTool, string>> = {
  plans: "计划与交付",
  schedules: "定时与钩子",
  browser: "浏览器共享",
};

const TOOL_ICON: Readonly<Record<ProjectTool, React.ReactNode>> = {
  plans: <GitPullRequest size={13} strokeWidth={1.8} />,
  schedules: <Clock size={13} strokeWidth={1.8} />,
  browser: <Globe size={13} strokeWidth={1.8} />,
};

export function ProjectToolPanel({
  tool,
  source,
  onOpenThread,
}: {
  tool: ProjectTool;
  source: BosunDataSource;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
}) {
  switch (tool) {
    case "plans":
      return <PlanAndDeliveryPanel source={source} onOpenThread={onOpenThread} />;
    case "schedules":
      return <WakeAndWebhookPanel source={source} onOpenThread={onOpenThread} />;
    case "browser":
      return <BrowserSharePanel source={source} onOpenThread={onOpenThread} />;
  }
}

function toolsInUse(source: BosunDataSource): ProjectTool[] {
  const used: Record<ProjectTool, boolean> = {
    plans: Boolean(
      source.planLifecycles?.().length || source.childDecisions?.().length || source.deliveryWatches?.().length,
    ),
    schedules: Boolean(source.wakeJobs?.().length || source.webhookBindings?.().length),
    browser: Boolean(source.browserShares?.().length),
  };
  return (Object.keys(used) as ProjectTool[]).filter(tool => used[tool]);
}

/** Tasks of every project in one list. */
export function TasksTab({
  source,
  desktop = false,
  requestedTool,
  onOpenThread,
  onOpenSubtask,
  onOpenProjectTool,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  requestedTool?: { tool: ProjectTool; seq: number } | null;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  /** Opens the tool where the session lives: its project, or this page when it has none. */
  onOpenProjectTool: (threadId: ThreadId, tool: ProjectTool) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const [tool, setTool] = useState<ProjectTool | null>(() => requestedTool?.tool ?? null);
  useEffect(() => {
    if (requestedTool) setTool(requestedTool.tool);
  }, [requestedTool?.seq, requestedTool?.tool]);
  useWakeListReconciler(source, source.wakeJobs?.() ?? []);

  const homes = buildProjectHomes(source.machines(), source.threads());
  const loose = projectSource(source, homes, null);
  const looseTools = toolsInUse(loose);

  const openTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") onOpenThread(target.threadId, target.itemId);
    else onOpenProjectTool(target.threadId, target.type);
  };

  const heading = tool ? `${PROJECT_TOOL_TITLE[tool]} · 无项目会话` : "总览";
  const back = tool && (
    <button type="button" data-testid="task-center-back" className="btn btn--ghost btn--sm" onClick={() => setTool(null)}>
      <ArrowLeft size={14} strokeWidth={1.8} />
      <span>返回总览</span>
    </button>
  );
  const body = tool ? (
    <ProjectToolPanel tool={tool} source={loose} onOpenThread={onOpenThread} />
  ) : (
    <>
      <TaskList
        source={source}
        desktop={desktop}
        homes={homes}
        onOpenTarget={openTarget}
        onOpenThread={onOpenThread}
        {...(onOpenSubtask ? { onOpenSubtask } : {})}
        {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
        {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
      />
      {looseTools.length > 0 && (
        <div className="bosun-overview-tools" data-testid="overview-loose-tools">
          <span className="bosun-overview-tools__label">无项目会话</span>
          {looseTools.map(id => (
            <button key={id} type="button" data-testid={`overview-tool:${id}`} className="bosun-pill-btn" onClick={() => setTool(id)}>
              {TOOL_ICON[id]}
              <span>{PROJECT_TOOL_TITLE[id]}</span>
            </button>
          ))}
        </div>
      )}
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
                {back}
              </div>
              {body}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bosun-overview-mobile" data-testid="tasks-tab">
      <header className="top-header" style={{ justifyContent: "space-between" }}>
        <h1 className="top-header__title">{heading}</h1>
        {back}
      </header>
      <div className="scroll-body bosun-overview-mobile__scroll">
        <div className="bosun-task-board__inner">{body}</div>
      </div>
    </div>
  );
}
