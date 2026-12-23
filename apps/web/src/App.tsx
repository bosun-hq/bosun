import React, { useEffect, useMemo, useState } from "react";
import { BarChart3, ListTodo, MessageSquare, Settings } from "lucide-react";
import {
  DemoDataSource,
  DesktopBridgeDataSource,
  getDesktopBridgeConfig,
  IndexedDbLocalStore,
  WebDeviceKeys,
  WebLiveSession,
  type BosunDataSource,
  type ThreadId,
  type WebPushEnvironment,
} from "@bosun/client-core";
import {
  CommandPalette,
  DesktopSidebar,
  DesktopSplitPane,
  DesktopStatusBar,
  DesktopTopBar,
  DetailsPopover,
  TerminalDock,
  type DesktopRoute,
} from "./components/DesktopChrome.tsx";
import { NewThreadScreen } from "./screens/NewThreadScreen.tsx";
import { SettingsTab, type SettingsSubpage } from "./screens/SettingsTab.tsx";
import { SignInScreen } from "./screens/SignInScreen.tsx";
import { TasksTab } from "./screens/TasksTab.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { ThreadsTab } from "./screens/ThreadsTab.tsx";
import { UsageTab } from "./screens/UsageTab.tsx";
import { PreferencesProvider, usePreferences } from "./state/preferences.tsx";

type MainTab = "threads" | "tasks" | "usage" | "settings";

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 900 : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setDesktop(window.innerWidth >= 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return desktop;
}

function parseThreadRoute(pathname: string, search: string): { threadId: string; itemId?: string } | null {
  const match = /^\/thread\/([^/]+)$/.exec(pathname);
  if (!match?.[1]) return null;
  const params = new URLSearchParams(search);
  const item = params.get("item") ?? undefined;
  return { threadId: decodeURIComponent(match[1]), ...(item ? { itemId: item } : {}) };
}

export interface BosunAppProps {
  initialSource?: BosunDataSource;
  initialSignedIn?: boolean;
  pushEnvOverride?: WebPushEnvironment;
}

function BosunShell({ initialSource, initialSignedIn = true, pushEnvOverride }: BosunAppProps) {
  const isDesktop = useIsDesktop();
  const { theme, setTheme } = usePreferences();

  const [source, setSource] = useState<BosunDataSource>(() => {
    if (initialSource) return initialSource;
    const bridgeCfg = getDesktopBridgeConfig();
    if (bridgeCfg) return new DesktopBridgeDataSource(bridgeCfg);
    return new DemoDataSource();
  });
  const [signedIn, setSignedIn] = useState<boolean>(initialSignedIn);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<MainTab>("threads");
  const [activeThreadId, setActiveThreadId] = useState<ThreadId | null>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseThreadRoute(window.location.pathname, window.location.search);
      if (parsed) return parsed.threadId;
    }
    return null;
  });
  const [focusItemId, setFocusItemId] = useState<string | null>(() => {
    if (typeof window !== "undefined") {
      return parseThreadRoute(window.location.pathname, window.location.search)?.itemId ?? null;
    }
    return null;
  });
  const [creatingThread, setCreatingThread] = useState(false);
  const [settingsSubpage, setSettingsSubpage] = useState<SettingsSubpage>({ kind: "root" });

  // Desktop-specific workspace chrome states (exact `apps/client/src/AppShell.tsx` structure)
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [history, setHistory] = useState<ThreadId[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  useEffect(() => {
    return source.subscribe(() => setTick(t => t + 1));
  }, [source]);

  // Listen to Service Worker push notification deep-link messages (`/thread/:id?item=:item`)
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type === "bosun:navigate" && typeof data.url === "string") {
        const parsedUrl = new URL(data.url, window.location.origin);
        const route = parseThreadRoute(parsedUrl.pathname, parsedUrl.search);
        if (route) {
          setTab("threads");
          setCreatingThread(false);
          setActiveThreadId(route.threadId);
          setFocusItemId(route.itemId ?? null);
        }
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  // Desktop global shortcuts: ⌘K search, ⌘N new thread, ⌘, settings, ⌘F find in thread, ⌘⇧A next attention
  useEffect(() => {
    if (!isDesktop || !signedIn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setPaletteOpen(v => !v);
      } else if (key === "n") {
        e.preventDefault();
        setPaletteOpen(false);
        setTab("threads");
        setCreatingThread(true);
      } else if (key === ",") {
        e.preventDefault();
        setPaletteOpen(false);
        setCreatingThread(false);
        setTab("settings");
        setSettingsSubpage({ kind: "root" });
      } else if (key === "f" && tab === "threads" && !creatingThread) {
        e.preventDefault();
        setFindOpen(true);
      } else if (key === "a" && e.shiftKey) {
        const next = source.attentionItems()[0];
        if (next) {
          e.preventDefault();
          setTab("threads");
          setCreatingThread(false);
          setActiveThreadId(next.threadId);
          setFocusItemId(next.itemId);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDesktop, signedIn, tab, creatingThread, source]);

  const attentionCount = useMemo(() => {
    void tick;
    return source.attentionItems().length;
  }, [source, tick]);

  const activeTasksCount = useMemo(() => {
    void tick;
    return source
      .subtasks()
      .filter(s => s.state === "running" || s.state === "waiting_approval" || s.state === "waiting_input").length;
  }, [source, tick]);

  if (!signedIn) {
    return (
      <SignInScreen
        onEnterDemo={() => {
          source.close?.();
          setSource(new DemoDataSource());
          setSignedIn(true);
          setTab("threads");
          setActiveThreadId(null);
          setCreatingThread(false);
        }}
        onConnectLive={({ relayUrl, accountId }) => {
          source.close?.();
          const live = new WebLiveSession({
            relayUrl,
            accountId,
            keyStore: new WebDeviceKeys(),
            localStore: new IndexedDbLocalStore(),
            allowInsecureLoopback: true,
          });
          void live.start();
          setSource(live);
          setSignedIn(true);
          setTab("threads");
          setActiveThreadId(null);
        }}
      />
    );
  }

  const openThread = (threadId: ThreadId, itemId?: string, pushHistory = true) => {
    setTab("threads");
    setCreatingThread(false);
    setActiveThreadId(threadId);
    setFocusItemId(itemId ?? null);
    setFindOpen(false);
    if (pushHistory) {
      setHistory(prev => {
        const sliced = historyIdx >= 0 ? prev.slice(0, historyIdx + 1) : prev;
        if (sliced[sliced.length - 1] === threadId) return sliced;
        const next = [...sliced, threadId].slice(-30);
        setHistoryIdx(next.length - 1);
        return next;
      });
    }
    void source.markThreadRead?.(threadId);
  };

  const goBack = () => {
    if (historyIdx > 0) {
      const nextIdx = historyIdx - 1;
      setHistoryIdx(nextIdx);
      openThread(history[nextIdx]!, undefined, false);
    }
  };

  const goForward = () => {
    if (historyIdx >= 0 && historyIdx < history.length - 1) {
      const nextIdx = historyIdx + 1;
      setHistoryIdx(nextIdx);
      openThread(history[nextIdx]!, undefined, false);
    }
  };

  const openMachineSettings = (machineId: string) => {
    setTab("settings");
    setCreatingThread(false);
    setSettingsSubpage({ kind: "machine", machineId });
  };

  const navigateDesktop = (route: DesktopRoute) => {
    if (route === "new") {
      setTab("threads");
      setCreatingThread(true);
      return;
    }
    setCreatingThread(false);
    setTab(route);
    if (route === "settings") setSettingsSubpage({ kind: "root" });
  };

  // ---- DESKTOP SHELL (`>= 900px`): exact port of original `apps/client/src/AppShell.tsx` ----
  if (isDesktop) {
    const threads = source.threads();
    const effectiveThreadId =
      tab === "threads" && !creatingThread
        ? activeThreadId ?? threads.find(t => !t.archived)?.id ?? threads[0]?.id ?? null
        : activeThreadId;
    const activeSnapshot = effectiveThreadId ? source.thread(effectiveThreadId) ?? null : null;
    const activeThreadSummary = activeSnapshot?.summary ?? null;
    const activeMachine = activeThreadSummary
      ? source.machines().find(m => m.id === activeThreadSummary.location.machineId) ?? null
      : null;
    const activeThreadSubtasks = effectiveThreadId
      ? source.subtasks().filter(s => s.parentThreadId === effectiveThreadId)
      : [];
    const desktopRoute: DesktopRoute = creatingThread ? "new" : tab;

    return (
      <div className="bosun-desktop-app" data-testid="bosun-app-shell">
        {sidebarOpen && (
          <DesktopSidebar
            source={source}
            activeRoute={desktopRoute}
            activeThreadId={effectiveThreadId}
            canGoBack={historyIdx > 0}
            canGoForward={historyIdx >= 0 && historyIdx < history.length - 1}
            onGoBack={goBack}
            onGoForward={goForward}
            onCollapse={() => setSidebarOpen(false)}
            onNewThread={() => navigateDesktop("new")}
            onOpenSearch={() => setPaletteOpen(true)}
            onSelectThread={(id, itemId) => openThread(id, itemId)}
            onNavigate={navigateDesktop}
            onOpenMachineSettings={openMachineSettings}
          />
        )}

        <div className="bosun-desktop-main">
          <DesktopTopBar
            sidebarOpen={sidebarOpen}
            activeRoute={desktopRoute}
            thread={activeThreadSummary}
            detailsOpen={detailsOpen}
            terminalOpen={terminalOpen}
            splitOpen={splitOpen}
            canGoBack={historyIdx > 0}
            canGoForward={historyIdx >= 0 && historyIdx < history.length - 1}
            onExpandSidebar={() => setSidebarOpen(true)}
            onGoBack={goBack}
            onGoForward={goForward}
            onOpenSearch={() => setPaletteOpen(true)}
            onFindInThread={() => setFindOpen(true)}
            {...(activeThreadSummary && source.setThreadPinned
              ? { onTogglePin: () => void source.setThreadPinned!(activeThreadSummary.id, !activeThreadSummary.pinned) }
              : {})}
            {...(activeThreadSummary && source.markThreadRead
              ? { onMarkRead: () => void source.markThreadRead!(activeThreadSummary.id) }
              : {})}
            {...(activeThreadSummary && source.setThreadArchived
              ? { onToggleArchive: () => void source.setThreadArchived!(activeThreadSummary.id, !activeThreadSummary.archived) }
              : {})}
            onToggleDetails={() => setDetailsOpen(v => !v)}
            onToggleTerminal={() => setTerminalOpen(v => !v)}
            onToggleSplit={() => setSplitOpen(v => !v)}
          />

          <div className="bosun-desktop-workspace-row">
            {/* Floating rounded-[24px] surface card (`apps/client/src/AppShell.tsx`) */}
            <main className="bosun-workspace-card" data-testid="desktop-workspace-card">
              {desktopRoute === "new" && (
                <NewThreadScreen
                  source={source}
                  desktop
                  onBack={() => setCreatingThread(false)}
                  onCreated={id => openThread(id)}
                  onOpenMachineSettings={openMachineSettings}
                />
              )}

              {desktopRoute === "threads" && effectiveThreadId && (
                <ThreadScreen
                  key={effectiveThreadId}
                  source={source}
                  threadId={effectiveThreadId}
                  focusItemId={focusItemId}
                  showBackButton={false}
                  desktop
                  findOpen={findOpen}
                  onCloseFind={() => setFindOpen(false)}
                  onBack={() => setActiveThreadId(null)}
                  onOpenThread={id => openThread(id)}
                  onNewThread={() => navigateDesktop("new")}
                  onToggleTerminal={() => setTerminalOpen(v => !v)}
                  onOpenMachineSettings={openMachineSettings}
                />
              )}

              {desktopRoute === "threads" && !effectiveThreadId && (
                <NewThreadScreen
                  source={source}
                  desktop
                  onBack={() => {}}
                  onCreated={id => openThread(id)}
                  onOpenMachineSettings={openMachineSettings}
                />
              )}

              {desktopRoute === "tasks" && (
                <TasksTab source={source} onOpenThread={id => openThread(id)} />
              )}

              {desktopRoute === "usage" && <UsageTab source={source} />}

              {desktopRoute === "settings" && (
                <SettingsTab
                  source={source}
                  subpage={settingsSubpage}
                  onNavigate={setSettingsSubpage}
                  onSwitchToSignIn={() => setSignedIn(false)}
                  {...(pushEnvOverride ? { pushEnvOverride } : {})}
                />
              )}

              {/* Floating DetailsPopover over top-right of workspace card */}
              {desktopRoute === "threads" && detailsOpen && activeSnapshot && (
                <DetailsPopover
                  snapshot={activeSnapshot}
                  machine={activeMachine}
                  subtasks={activeThreadSubtasks}
                  onClose={() => setDetailsOpen(false)}
                  onOpenMachineSettings={openMachineSettings}
                />
              )}

              {/* Collapsible bottom TerminalDock */}
              {desktopRoute === "threads" && terminalOpen && activeSnapshot && (
                <TerminalDock snapshot={activeSnapshot} onClose={() => setTerminalOpen(false)} />
              )}
            </main>

            {/* Collapsible docked right SplitPane */}
            {desktopRoute === "threads" && splitOpen && activeSnapshot && (
              <DesktopSplitPane
                snapshot={activeSnapshot}
                subtasks={activeThreadSubtasks}
                onClose={() => setSplitOpen(false)}
                {...(source.openArtifactExternal
                  ? {
                      onOpenArtifactExternal: (artifactId: string) =>
                        void source.openArtifactExternal!(activeSnapshot.summary.id, artifactId),
                    }
                  : {})}
              />
            )}
          </div>

          {/* Bottom 32px StatusBar under the main right column ONLY */}
          <DesktopStatusBar
            source={source}
            onJumpToAttention={item => openThread(item.threadId, item.itemId)}
            onOpenUsage={() => navigateDesktop("usage")}
            onOpenTasks={() => navigateDesktop("tasks")}
            onOpenMachineSettings={openMachineSettings}
          />
        </div>

        <CommandPalette
          open={paletteOpen}
          source={source}
          theme={theme}
          onClose={() => setPaletteOpen(false)}
          onSelectThread={id => openThread(id)}
          onNewThread={() => navigateDesktop("new")}
          onToggleSidebar={() => setSidebarOpen(v => !v)}
          onToggleDetails={() => setDetailsOpen(v => !v)}
          onToggleTerminal={() => setTerminalOpen(v => !v)}
          onToggleSplit={() => setSplitOpen(v => !v)}
          onSetTheme={setTheme}
          onNavigate={navigateDesktop}
        />
      </div>
    );
  }

  // ---- MOBILE SHELL (`< 900px`): responsive 4-tab layout matching `apps/client/src/ui/mobile/` ----
  const navItems: readonly { id: MainTab; label: string; icon: React.ReactNode; count?: number }[] = [
    { id: "threads", label: "对话", icon: <MessageSquare size={20} strokeWidth={1.8} />, ...(attentionCount > 0 ? { count: attentionCount } : {}) },
    { id: "tasks", label: "任务", icon: <ListTodo size={20} strokeWidth={1.8} />, ...(activeTasksCount > 0 ? { count: activeTasksCount } : {}) },
    { id: "usage", label: "用量", icon: <BarChart3 size={20} strokeWidth={1.8} /> },
    { id: "settings", label: "设置", icon: <Settings size={20} strokeWidth={1.8} /> },
  ];

  const mobileInDetail =
    (tab === "threads" && (activeThreadId !== null || creatingThread)) ||
    (tab === "settings" && settingsSubpage.kind !== "root");

  return (
    <div className="app-shell" data-testid="bosun-app-shell">
      <main className="shell-main">
        {tab === "threads" && (
          <>
            {!activeThreadId && !creatingThread && (
              <div className="shell-list-pane">
                <ThreadsTab
                  source={source}
                  activeThreadId={activeThreadId}
                  onSelectThread={openThread}
                  onNewThread={() => {
                    setCreatingThread(true);
                    setActiveThreadId(null);
                  }}
                />
              </div>
            )}

            {creatingThread && (
              <div className="shell-detail-pane">
                <NewThreadScreen
                  source={source}
                  onBack={() => setCreatingThread(false)}
                  onCreated={id => openThread(id)}
                  onOpenMachineSettings={openMachineSettings}
                />
              </div>
            )}

            {!creatingThread && activeThreadId && (
              <div className="shell-detail-pane">
                <ThreadScreen
                  key={activeThreadId}
                  source={source}
                  threadId={activeThreadId}
                  focusItemId={focusItemId}
                  showBackButton
                  onBack={() => {
                    setActiveThreadId(null);
                    setFocusItemId(null);
                  }}
                  onOpenThread={id => openThread(id)}
                  onOpenMachineSettings={openMachineSettings}
                />
              </div>
            )}
          </>
        )}

        {tab === "tasks" && (
          <div className="shell-detail-pane">
            <TasksTab source={source} onOpenThread={id => openThread(id)} />
          </div>
        )}

        {tab === "usage" && (
          <div className="shell-detail-pane">
            <UsageTab source={source} />
          </div>
        )}

        {tab === "settings" && (
          <div className="shell-detail-pane">
            <SettingsTab
              source={source}
              subpage={settingsSubpage}
              onNavigate={setSettingsSubpage}
              onSwitchToSignIn={() => setSignedIn(false)}
              {...(pushEnvOverride ? { pushEnvOverride } : {})}
            />
          </div>
        )}
      </main>

      {!mobileInDetail && (
        <nav className="mobile-tabbar" aria-label="底部导航" data-testid="mobile-tabbar">
          {navItems.map(item => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`tab:${item.id}`}
                aria-current={active ? "page" : undefined}
                className={`tabbar-item${active ? " tabbar-item--active" : ""}`}
                onClick={() => {
                  setTab(item.id);
                  if (item.id === "threads") {
                    setCreatingThread(false);
                    setActiveThreadId(null);
                  } else if (item.id === "settings") {
                    setSettingsSubpage({ kind: "root" });
                  }
                }}
              >
                {item.icon}
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <span>{item.label}</span>
                  {item.count !== undefined && (
                    <span className="tabbar-badge">{item.count}</span>
                  )}
                </span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}

export function App(props: BosunAppProps) {
  return (
    <PreferencesProvider>
      <BosunShell {...props} />
    </PreferencesProvider>
  );
}
