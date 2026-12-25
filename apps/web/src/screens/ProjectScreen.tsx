import React, { useState } from "react";
import { ChevronDown, ListPlus, Network, PanelRightClose, Plus, Split } from "lucide-react";
import {
  projectSource,
  type BosunDataSource,
  type ProjectHome,
  type ProjectHomes,
  type SubtaskItem,
  type ThreadId,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { MobileHeader } from "../components/MobileHeader.tsx";
import { OrchestrationMapView } from "../components/OrchestrationMapView.tsx";
import { ProjectContextPanel } from "../components/ProjectContextPanel.tsx";
import { ProjectMachines } from "../components/ProjectMachines.tsx";
import { ProjectSearch } from "../components/ProjectSearch.tsx";
import { SegmentedControl } from "../components/Primitives.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { orchestrationReadiness, TaskList } from "../components/TaskList.tsx";
import { TaskOrchestratorModal } from "../components/TaskOrchestratorModal.tsx";
import { TicketDialog } from "../components/Tickets.tsx";
import type { UnsentStart } from "./NewThreadScreen.tsx";
import { PROJECT_TOOL_TITLE, ProjectToolPanel, type ProjectTool } from "./TasksTab.tsx";

export type ProjectView = "chat" | "tasks" | "context" | ProjectTool;

const TOOLS = Object.keys(PROJECT_TOOL_TITLE) as ProjectTool[];

/** Whether a stored value names a project and the section of it that was open. */
export function isOpenProject(value: unknown): value is { key: string; view: ProjectView } {
  const { key, view } = (value ?? {}) as { key?: unknown; view?: unknown };
  return typeof key === "string" && ["chat", "tasks", "context", ...TOOLS].includes(view as ProjectView);
}

/** The sections of a project. A phone or a split pane has no room for all of them, so the tools share one tab there. */
export function ProjectTabs({
  view,
  narrow,
  beside = false,
  touch,
  onViewChange,
}: {
  view: ProjectView;
  narrow: boolean;
  /** The chat is always in view, so it needs no tab. */
  beside?: boolean;
  touch: boolean;
  onViewChange: (view: ProjectView) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const tool = view === "chat" || view === "tasks" || view === "context" ? null : view;
  const main = [
    ...(beside ? [] : [{ id: "chat", label: "对话", testId: "project-tab:chat" } as const]),
    { id: "tasks", label: "线程", testId: "project-tab:tasks" },
    { id: "context", label: "上下文", testId: "project-tab:context" },
  ] as const;

  if (!narrow) {
    return (
      <SegmentedControl<ProjectView>
        size="sm"
        label="项目内容"
        testId="project-tabs"
        value={view}
        onChange={onViewChange}
        items={[...main, ...TOOLS.map(id => ({ id, label: PROJECT_TOOL_TITLE[id], testId: `project-tab:${id}` }))]}
      />
    );
  }
  return (
    <>
      <SegmentedControl<"chat" | "tasks" | "context" | "more">
        label="项目内容"
        equal={touch}
        size={touch ? "md" : "sm"}
        touch={touch}
        testId="project-tabs"
        value={tool ? "more" : (view as "chat" | "tasks" | "context")}
        onChange={next => (next === "more" ? setMoreOpen(true) : onViewChange(next))}
        items={[
          ...main,
          {
            id: "more",
            label: tool ? PROJECT_TOOL_TITLE[tool] : "更多",
            trailing: <ChevronDown size={14} strokeWidth={1.8} />,
            testId: "project-tab:more",
          },
        ]}
      />
      <ChoiceSheet<ProjectView>
        open={moreOpen}
        title="更多"
        testId="project-more"
        choices={TOOLS.map(id => ({ id, label: PROJECT_TOOL_TITLE[id] }))}
        selected={view}
        onSelect={onViewChange}
        onClose={() => setMoreOpen(false)}
      />
    </>
  );
}

/** The home page of a project: its main chat, and everything that belongs to its sessions. */
export function ProjectScreen({
  source,
  homes,
  home,
  view,
  desktop = false,
  tabsInPage,
  beside = false,
  onHideBeside,
  onViewChange,
  renderChat,
  renderNewThread,
  onBack,
  onOpenThread,
  onCreatedUnsent,
  onOpenSubtask,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  home: ProjectHome;
  view: ProjectView;
  desktop?: boolean;
  /** False when the window's top bar shows the tabs. */
  tabsInPage: boolean;
  /** Shows the other sections beside the main chat instead of in its place. */
  beside?: boolean;
  onHideBeside?: () => void;
  onViewChange: (view: ProjectView) => void;
  /** Draws the main chat, with the page's tabs under its header. */
  renderChat: (tabs: React.ReactNode) => React.ReactNode;
  /** Draws the page that starts a Thread in this project. */
  renderNewThread: (tabs: React.ReactNode, onClose: () => void) => React.ReactNode;
  onBack?: () => void;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  onCreatedUnsent: (unsent: UnsentStart) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const [mapOpen, setMapOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  // Another section replaces the page that starts a Thread, unless there is room for both.
  if (starting && !beside && view !== "tasks") setStarting(false);
  const start = () => {
    setStarting(true);
    if (view !== "tasks") onViewChange("tasks");
  };
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);

  const tabs = tabsInPage && (
    <div className="bosun-project-tabs">
      <ProjectTabs view={view} narrow touch={!desktop} onViewChange={onViewChange} />
    </div>
  );
  const scoped = projectSource(source, homes, home.key);
  const { ready, reason } = orchestrationReadiness(source);
  const hasDependencies = scoped.subtasks().some(s => (s.dependsOn?.length ?? 0) > 0);
  const openTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") onOpenThread(target.threadId, target.itemId);
    else onViewChange(target.type);
  };

  const dialogs = (
    <>
      {ticketOpen && <TicketDialog source={source} home={home} onClose={() => setTicketOpen(false)} />}
      {orchestratorOpen && (
        <TaskOrchestratorModal source={source} home={home} onClose={() => setOrchestratorOpen(false)} onCreated={onOpenThread} onCreatedUnsent={onCreatedUnsent} />
      )}
    </>
  );
  const newThread = starting && renderNewThread(beside ? null : tabs, () => setStarting(false));
  const showsMap = mapOpen && desktop && (view === "tasks" || beside);
  const map = showsMap && (
    <OrchestrationMapView
      source={scoped}
      view="map"
      onViewChange={next => setMapOpen(next === "map")}
      canOrchestrate={ready}
      {...(reason ? { orchestrateDisabledReason: reason } : {})}
      onOrchestrate={() => setOrchestratorOpen(true)}
      onOpenThread={onOpenThread}
      {...(onOpenSubtask ? { onOpenSubtask } : {})}
      {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
      {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
    />
  );

  const newThreadButton = (
    <button type="button" data-testid="project-new-thread" className="btn btn--primary btn--sm" onClick={start}>
      <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
      <span>新线程</span>
    </button>
  );

  const iconOnly = beside || !desktop;
  const newTicketButton = source.saveTicket && (
    <button
      type="button"
      data-testid="project-new-ticket"
      className={iconOnly ? "bosun-icon-btn" : "btn btn--secondary btn--sm"}
      aria-haspopup="dialog"
      {...(iconOnly ? { "aria-label": "记到待做", title: "记到待做" } : {})}
      onClick={() => setTicketOpen(true)}
    >
      <ListPlus size={16} strokeWidth={1.8} aria-hidden="true" />
      {!iconOnly && <span>记到待做</span>}
    </button>
  );

  /** A section other than the chat. */
  const section = (shown: Exclude<ProjectView, "chat">) => (
    <div className="scroll-body bosun-project-page__scroll">
      <div className="bosun-task-board__inner">
        {shown === "tasks" ? (
          <TaskList
            source={scoped}
            desktop={desktop}
            compact={beside}
            actions={
              <>
                {desktop && hasDependencies && (
                  <button type="button" data-testid="project-map-btn" className="bosun-icon-btn" aria-label="编排图" title="编排图" onClick={() => setMapOpen(true)}>
                    <Network size={16} strokeWidth={1.8} />
                  </button>
                )}
                {desktop && (
                  <button
                    type="button"
                    data-testid="task-board-orchestrate"
                    className="bosun-icon-btn"
                    disabled={!ready}
                    aria-label="指定机器派发"
                    title={reason ?? "指定机器派发"}
                    onClick={() => setOrchestratorOpen(true)}
                  >
                    <Split size={16} strokeWidth={1.8} />
                  </button>
                )}
                {!beside && newTicketButton}
                {!beside && newThreadButton}
              </>
            }
            onOpenTarget={openTarget}
            onOpenThread={onOpenThread}
            onCreatedUnsent={onCreatedUnsent}
            renderHits={(query, only, listed) => (
              <ProjectSearch
                key={query}
                source={scoped}
                query={query}
                only={only}
                listed={listed}
                onOpenThread={onOpenThread}
                onOpenContext={() => onViewChange("context")}
              />
            )}
            {...(onOpenSubtask ? { onOpenSubtask } : {})}
            {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
            {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
          />
        ) : shown === "context" ? (
          <>
            <ProjectContextPanel
              source={source}
              home={home}
              onOpenThread={onOpenThread}
              onOpenChat={() => onViewChange("chat")}
            />
            <ProjectMachines source={source} home={home} />
          </>
        ) : (
          <ProjectToolPanel tool={shown} source={scoped} onOpenThread={onOpenThread} />
        )}
      </div>
    </div>
  );

  // The chat keeps its place in the tree, so that it does not start over when the list beside it comes or goes.
  if (desktop && (beside || view === "chat")) {
    const shown = view === "chat" ? "tasks" : view;
    return (
      <div className="bosun-project-beside" data-testid="project-beside">
        <div className="bosun-project-beside__main">{newThread || map || renderChat(tabs)}</div>
        {beside && (
          <aside className="bosun-project-beside__list" data-testid="project-screen" aria-label="项目内容">
            <div className="bosun-project-beside__head">
              <ProjectTabs view={shown} narrow beside touch={false} onViewChange={onViewChange} />
              <span className="bosun-project-beside__actions">
              {newTicketButton}
              {newThreadButton}
              {onHideBeside && (
                <button type="button" className="bosun-icon-btn" data-testid="project-beside-hide" aria-label="收起右侧列表" title="收起右侧列表" onClick={onHideBeside}>
                  <PanelRightClose size={16} strokeWidth={1.8} />
                </button>
              )}
              </span>
            </div>
            {section(shown)}
          </aside>
        )}
        {dialogs}
      </div>
    );
  }
  if (view === "chat") return <>{renderChat(tabs)}</>;
  if (newThread) return <>{newThread}</>;

  return (
    <div className={`bosun-project-page${desktop ? "" : " bosun-overview-mobile"}`} data-testid="project-screen">
      {!desktop && (
        <MobileHeader onBack={onBack} backTestId="project-back-btn">
          <h1 className="bosun-float bosun-mobile-header__title">
            <span className="truncate">{home.name}</span>
          </h1>
        </MobileHeader>
      )}
      {tabs}
      {map || section(view)}
      {dialogs}
    </div>
  );
}
