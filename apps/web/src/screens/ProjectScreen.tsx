import React, { useState } from "react";
import { ArrowLeft, ChevronDown, ListPlus, Network, Plus, Split } from "lucide-react";
import {
  projectSource,
  type BosunDataSource,
  type ProjectHome,
  type ProjectHomes,
  type SubtaskItem,
  type ThreadId,
  type WorkTaskTarget,
} from "@bosun/client-core";
import { OrchestrationMapView } from "../components/OrchestrationMapView.tsx";
import { ProjectContextPanel } from "../components/ProjectContextPanel.tsx";
import { SearchInput } from "../components/FormControls.tsx";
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

/** The sections of a project. A phone or a split pane has no room for all of them, so the tools share one tab there. */
export function ProjectTabs({
  view,
  narrow,
  touch,
  onViewChange,
}: {
  view: ProjectView;
  narrow: boolean;
  touch: boolean;
  onViewChange: (view: ProjectView) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const tool = view === "chat" || view === "tasks" || view === "context" ? null : view;
  const main = [
    { id: "chat", label: "对话", testId: "project-tab:chat" },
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
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState(false);
  // Another section replaces the page that starts a Thread.
  if (starting && view !== "tasks") setStarting(false);
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);

  const tabs = tabsInPage && (
    <div className="bosun-project-tabs">
      <ProjectTabs view={view} narrow touch={!desktop} onViewChange={onViewChange} />
    </div>
  );
  if (view === "chat") return <>{renderChat(tabs)}</>;
  if (starting) return <>{renderNewThread(tabs, () => setStarting(false))}</>;

  const scoped = projectSource(source, homes, home.key);
  const { ready, reason } = orchestrationReadiness(source);
  const hasDependencies = scoped.subtasks().some(s => (s.dependsOn?.length ?? 0) > 0);
  const openTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") onOpenThread(target.threadId, target.itemId);
    else onViewChange(target.type);
  };

  return (
    <div className={`bosun-project-page${desktop ? "" : " bosun-overview-mobile"}`} data-testid="project-screen">
      {!desktop && (
        <header className="top-header" style={{ paddingLeft: 6 }}>
          {onBack && (
            <button type="button" className="btn--icon" data-testid="project-back-btn" aria-label="返回对话列表" onClick={onBack}>
              <ArrowLeft size={20} strokeWidth={1.8} />
            </button>
          )}
          <h1 className="top-header__title truncate">{home.name}</h1>
        </header>
      )}
      {tabs}
      {view === "tasks" && desktop && mapOpen ? (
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
      ) : (
        <div className="scroll-body bosun-project-page__scroll">
          <div className="bosun-task-board__inner">
            {view === "tasks" ? (
              <>
                <div className="bosun-overview-tools">
                  <button type="button" data-testid="project-new-thread" className="btn btn--primary btn--sm" onClick={() => setStarting(true)}>
                    <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
                    <span>新线程</span>
                  </button>
                  {source.saveTicket && (
                    <button type="button" data-testid="project-new-ticket" className="btn btn--secondary btn--sm" aria-haspopup="dialog" onClick={() => setTicketOpen(true)}>
                      <ListPlus size={16} strokeWidth={1.8} aria-hidden="true" />
                      <span>记到待做</span>
                    </button>
                  )}
                  {desktop && (
                    <button
                      type="button"
                      data-testid="task-board-orchestrate"
                      className="bosun-pill-btn"
                      disabled={!ready}
                      title={reason}
                      onClick={() => setOrchestratorOpen(true)}
                    >
                      <Split size={13} strokeWidth={1.8} />
                      <span>指定机器派发</span>
                    </button>
                  )}
                  {desktop && hasDependencies && (
                    <button type="button" data-testid="project-map-btn" className="bosun-pill-btn" onClick={() => setMapOpen(true)}>
                      <Network size={13} strokeWidth={1.8} />
                      <span>编排图</span>
                    </button>
                  )}
                  <SearchInput
                    variant={desktop ? "compact" : "mobile"}
                    className="bosun-project-search"
                    testId="project-search"
                    clearTestId="project-search-clear"
                    clearLabel="清空搜索"
                    ariaLabel="在项目里搜索"
                    placeholder="搜索标题、消息、结论和决定"
                    value={query}
                    onChange={setQuery}
                  />
                </div>
                {query.trim() ? (
                  <ProjectSearch
                    key={query.trim()}
                    source={scoped}
                    query={query}
                    onOpenThread={onOpenThread}
                    onOpenContext={() => onViewChange("context")}
                  />
                ) : (
                  <TaskList
                    source={scoped}
                    desktop={desktop}
                    onOpenTarget={openTarget}
                    onOpenThread={onOpenThread}
                    onCreatedUnsent={onCreatedUnsent}
                    {...(onOpenSubtask ? { onOpenSubtask } : {})}
                    {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
                    {...(onOpenConnectMachine ? { onOpenConnectMachine } : {})}
                  />
                )}
              </>
            ) : view === "context" ? (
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
              <ProjectToolPanel tool={view} source={scoped} onOpenThread={onOpenThread} />
            )}
          </div>
        </div>
      )}
      {ticketOpen && <TicketDialog source={source} home={home} onClose={() => setTicketOpen(false)} />}
      {orchestratorOpen && (
        <TaskOrchestratorModal source={source} home={home} onClose={() => setOrchestratorOpen(false)} onCreated={onOpenThread} onCreatedUnsent={onCreatedUnsent} />
      )}
    </div>
  );
}
