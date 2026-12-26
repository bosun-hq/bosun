import React, { useEffect, useState } from "react";
import { ArrowLeft, Clock, GitPullRequest, Globe, Plus } from "lucide-react";
import {
  buildProjectHomes,
  projectSource,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type WorkTaskStatus,
  type WorkTaskTarget,
} from "@bosun/client-core";
import {
  BrowserSharePanel,
  PlanAndDeliveryPanel,
  useWakeListReconciler,
  WakeAndWebhookPanel,
} from "../components/AutomationPanels.tsx";
import { SkeletonRows, useLoadPhase } from "../components/Loading.tsx";
import { Button } from "../components/kit.tsx";
import { OrchestrationMapView, TaskViewSwitch, type MapPlace, type TaskBoardViewMode } from "../components/OrchestrationMapView.tsx";
import { orchestrationReadiness, TaskList } from "../components/TaskList.tsx";
import { TaskOrchestratorModal } from "../components/TaskOrchestratorModal.tsx";
import { useWorkTasks } from "../components/TaskRow.tsx";
import { useStoredState } from "../components/useStoredState.ts";
import type { UnsentStart } from "./NewThreadScreen.tsx";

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
  // Another device may have changed them since this one connected.
  useEffect(() => {
    const refresh = () => void source.refreshAutomation?.().catch(() => {});
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [source, tool]);
  switch (tool) {
    case "plans":
      return <PlanAndDeliveryPanel source={source} onOpenThread={onOpenThread} />;
    case "schedules":
      return <WakeAndWebhookPanel source={source} onOpenThread={onOpenThread} />;
    case "browser":
      return <BrowserSharePanel source={source} onOpenThread={onOpenThread} />;
  }
}

const isTaskView = (value: unknown): value is TaskBoardViewMode => value === "list" || value === "map";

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
  requestedPlace,
  onOpenThread,
  onOpenSubtask,
  onCreatedUnsent,
  onOpenProjectTool,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  requestedTool?: { tool: ProjectTool; seq: number } | null;
  /** Opens the map at this card. */
  requestedPlace?: MapPlace | null;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onCreatedUnsent?: (unsent: UnsentStart) => void;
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

  const [view, setView] = useStoredState<TaskBoardViewMode>("bosun.web.task-view.v1", "list", isTaskView);
  useEffect(() => {
    if (!requestedPlace) return;
    setTool(null);
    setView("map");
  }, [requestedPlace, setView]);
  const [orchestrating, setOrchestrating] = useState(false);
  const { ready, reason } = orchestrationReadiness(source);
  const tasks = useWorkTasks(source);
  const count = (...statuses: WorkTaskStatus[]) => tasks.filter(task => statuses.includes(task.status)).length;
  const connection = source.connection();
  const loading = useLoadPhase(tasks.length === 0 && (connection === "connecting" || connection === "reconnecting" || source.threadsLoading?.() === true));

  const homes = buildProjectHomes(source.machines(), source.threads());
  const loose = projectSource(source, homes, null);
  const looseTools = toolsInUse(loose);

  const openTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") onOpenThread(target.threadId, target.itemId);
    else onOpenProjectTool(target.threadId, target.type);
  };

  const heading = tool ? `${PROJECT_TOOL_TITLE[tool]} · 无项目会话` : "任务";
  const back = tool && (
    <button type="button" data-testid="task-center-back" className="btn btn--ghost btn--sm" onClick={() => setTool(null)}>
      <ArrowLeft size={14} strokeWidth={1.8} />
      <span>返回任务</span>
    </button>
  );
  const body = tool ? (
    <ProjectToolPanel tool={tool} source={loose} onOpenThread={onOpenThread} />
  ) : loading !== "idle" ? (
    <SkeletonRows testId="task-board-loading" label={loading === "slow" ? "仍在读取任务…" : "正在读取任务"} />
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
    const orchestrator = orchestrating && (
      <TaskOrchestratorModal
        source={source}
        onClose={() => setOrchestrating(false)}
        onCreated={onOpenThread}
        {...(onCreatedUnsent ? { onCreatedUnsent } : {})}
      />
    );
    if (view === "map" && !tool) {
      return (
        <div className="bosun-task-shell" data-testid="tasks-desktop-root">
          <OrchestrationMapView
            source={source}
            {...(requestedPlace ? { focus: requestedPlace } : {})}
            view="map"
            onViewChange={setView}
            canOrchestrate={ready}
            {...(reason ? { orchestrateDisabledReason: reason } : {})}
            onOrchestrate={() => setOrchestrating(true)}
            onOpenThread={onOpenThread}
            {...(onOpenSubtask ? { onOpenSubtask } : {})}
            {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
            {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
          />
          {orchestrator}
        </div>
      );
    }
    return (
      <div className="bosun-task-shell" data-testid="tasks-desktop-root">
        <div className="bosun-task-board" data-testid="task-board">
          <div className="scroll-body bosun-task-board__scroll" data-testid="task-board-scroll">
            <div className="bosun-task-board__inner">
              <div className="bosun-task-board__header">
                <div className="bosun-task-page-title-row">
                  <h1 className="bosun-task-page-title">{heading}</h1>
                  {back ?? (
                    <>
                      <span title={reason}><Button testId="task-board-orchestrate" label="编排任务" variant="primary" leading={<Plus size={14} strokeWidth={2} />} disabled={!ready} onClick={() => setOrchestrating(true)} /></span>
                      <TaskViewSwitch view={view} onChange={setView} />
                    </>
                  )}
                </div>
                {!tool && tasks.length > 0 && (
                  <p className="bosun-task-board__lead" data-testid="task-board-lead">
                    {count("needs_you")} 个需要处理，{count("review") > 0 && `${count("review")} 个待验收，`}{count("running")} 个执行中，{count("todo") > 0 && `${count("todo")} 个待做，`}{count("done", "ended")} 个已结束。
                  </p>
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
        {back}
      </header>
      <div className="scroll-body bosun-overview-mobile__scroll">
        <div className="bosun-task-board__inner">{body}</div>
      </div>
    </div>
  );
}
